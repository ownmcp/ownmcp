import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { Effect, Exit, Fiber } from "effect";
import { confirmed, type EventAuthority, makeAuthority } from "../../src/events/authority.ts";
import { lastPieceBytes, ownBody, pieceBytes, piecesOf, type Source } from "../../src/tailscale-route/owned-body.ts";
import { call, closeRoutes, headersOf, onEnd, openRoute, prefix, raw, readOn, type Route, rpc, toolOf, until } from "./harness.ts";

afterEach(closeRoutes);

const mib = 1024 * 1024;

const early = 0xaa;

const late = 0xab;

const serving = (body: () => ReadableStream<Uint8Array>) => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", development: false, idleTimeout: 0, fetch: () => new Response(body()) });
  onEnd(() => server.stop(true));
  return server.port ?? 0;
};

const silent = async (port: number) => {
  const socket = net.connect({ host: "127.0.0.1", port });
  const seen = { early: 0, late: 0, tail: "", closed: false };
  socket.on("data", (chunk) => {
    for (const byte of chunk) {
      if (byte === early) seen.early += 1;
      if (byte === late) seen.late += 1;
    }
    seen.tail = (seen.tail + chunk.toString("latin1")).slice(-5);
  });
  socket.on("error", () => undefined);
  socket.on("close", () => void (seen.closed = true));
  socket.pause();
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  onEnd(async () => void socket.destroy());
  socket.write("GET / HTTP/1.1\r\nhost: a\r\n\r\n");
  const complete = () => seen.tail.endsWith("0\r\n\r\n");
  return { socket, seen, complete, over: () => until(() => seen.closed || complete(), 20_000) };
};

const still = async (count: () => number) => {
  for (let last = count(), rounds = 0; rounds < 10; await Bun.sleep(10)) {
    const now = count();
    rounds = now === last ? rounds + 1 : 0;
    last = now;
  }
};

describe("a body of Bun whose client does not read", () => {
  const held = async (finish: (controller: ReadableStreamDirectController, breakOff: () => void) => void) => {
    const written = Promise.withResolvers<ReadableStreamDirectController>();
    const ended = Promise.withResolvers<never>();
    const port = serving(
      () =>
        new ReadableStream<Uint8Array>({
          type: "direct",
          pull: async (controller) => {
            void controller.write(new Uint8Array(16 * mib).fill(early));
            for (let piece = 0; piece < 30; piece += 1) void controller.write(new Uint8Array(300).fill(late));
            written.resolve(controller);
            await ended.promise;
          },
        }),
    );
    const client = await silent(port);
    finish(await written.promise, ended.reject);
    for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    readOn(client.socket);
    await client.over();
    return { late: client.seen.late, whole: client.seen.early === 16 * mib, complete: client.complete() };
  };

  test("loses every byte that Bun still holds once it breaks off", async () => {
    expect(await held((_controller, breakOff) => breakOff())).toEqual({ late: 0, whole: false, complete: false });
  }, 30_000);

  test("confirms no further piece of 16 MiB until its client reads, and then all of them", async () => {
    let confirmed = 0;
    const port = serving(
      () =>
        new ReadableStream<Uint8Array>({
          type: "direct",
          pull: async (controller) => {
            for (; confirmed < 4; confirmed += 1) await controller.write(new Uint8Array(16 * mib).fill(early));
            void controller.end();
          },
        }),
    );
    const client = await silent(port);
    await still(() => confirmed);
    const unread = confirmed;
    await still(() => confirmed);
    const later = confirmed;
    client.socket.resume();
    await client.over();
    expect({ stoodStill: unread === later && unread < 4, confirmed, early: client.seen.early }).toEqual({ stoodStill: true, confirmed: 4, early: 64 * mib });
  }, 60_000);

  test("gets them all after a plain end", async () => {
    expect(await held((controller) => void controller.end())).toEqual({ late: 9_000, whole: true, complete: true });
  }, 30_000);
});

const owned = (source: Source, { admits = () => true, isHeld = () => false }: { readonly admits?: () => boolean; readonly isHeld?: () => boolean } = {}) => {
  let overs = 0;
  const made = ownBody(source, { admits, isHeld, over: () => void (overs += 1) });
  return { ...made, port: serving(() => made.body), overs: () => overs };
};

describe("an owned body", () => {
  test("has a last piece that Bun reports only once the system took all of it", () => {
    const sizes = [1, pieceBytes - 1, pieceBytes, pieceBytes + 1, 3 * pieceBytes, 1_044_480, 5 * mib + 7];
    expect(sizes.map((size) => [...piecesOf(new Uint8Array(size))].map(({ length }) => length)).map((pieces) => ({ total: pieces.reduce((sum, length) => sum + length, 0), full: pieces.slice(1).every((length) => length === pieceBytes) }))).toEqual(sizes.map((total) => ({ total, full: true })));
  });

  test("fills a short answer up with spaces, which JSON allows", async () => {
    const made = owned(new TextEncoder().encode('{"a":1}'));
    const text = await (await fetch(`http://127.0.0.1:${made.port}/`)).text();
    await until(() => made.overs() === 1);
    expect({ length: text.length, value: JSON.parse(text) }).toEqual({ length: lastPieceBytes, value: { a: 1 } });
  });

  test("is over once its client took every byte, and stays open until then", async () => {
    let handed = 0;
    const source = new Uint8Array(32 * mib).fill(early);
    const made = owned(source, { admits: () => (handed += 1) > 0 });
    const client = await silent(made.port);
    await still(() => handed);
    const waiting = made.overs();
    client.socket.resume();
    await client.over();
    expect({ waiting, overs: made.overs(), bytes: client.seen.early, complete: client.complete() }).toEqual({ waiting: 0, overs: 1, bytes: source.length, complete: true });
  }, 30_000);

  test("gives a client nothing more after the cut, and a second cut and a late piece do nothing", async () => {
    let handed = 0;
    let give: ReadableStreamDefaultController<Uint8Array> | undefined;
    const made = owned(new ReadableStream<Uint8Array>({ start: (controller) => void (give = controller) }), { admits: () => (handed += 1) > 0 });
    give?.enqueue(new Uint8Array(32 * mib).fill(early));
    const client = await silent(made.port);
    await still(() => handed);
    made.cut();
    made.cut();
    expect(() => give?.enqueue(new Uint8Array(300).fill(late))).toThrow();
    readOn(client.socket);
    await client.over();
    expect({ overs: made.overs(), late: client.seen.late, whole: client.seen.early === 32 * mib, complete: client.complete() }).toEqual({ overs: 1, late: 0, whole: false, complete: false });
  }, 30_000);

  test("is over once when its client leaves, while a piece waits and while the source is quiet", async () => {
    let handed = 0;
    const waiting = owned(new Uint8Array(32 * mib), { admits: () => (handed += 1) > 0 });
    const quiet = owned(new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new Uint8Array(300).fill(early)) }));
    const clients = [await silent(waiting.port), await silent(quiet.port)];
    await still(() => handed);
    clients[1]?.socket.resume();
    await until(() => clients[1]?.seen.early === 300);
    const before = [waiting.overs(), quiet.overs()];
    for (const { socket } of clients) socket.destroy();
    await until(() => waiting.overs() + quiet.overs() === 2);
    waiting.cut();
    quiet.cut();
    expect({ before, after: [waiting.overs(), quiet.overs()] }).toEqual({ before: [0, 0], after: [1, 1] });
  }, 30_000);

  test("gives nothing when it was cut before it began, or when its first piece is not admitted", async () => {
    const ended = owned(new Uint8Array(300).fill(late));
    ended.cut();
    const refused = owned(new Uint8Array(300).fill(late), { admits: () => false });
    const clients = [await silent(ended.port), await silent(refused.port)];
    for (const { socket } of clients) socket.resume();
    for (const client of clients) await client.over();
    expect({ overs: [ended.overs(), refused.overs()], late: clients.map(({ seen }) => seen.late), complete: clients.map((client) => client.complete()) }).toEqual({ overs: [1, 1], late: [0, 0], complete: [false, false] });
  }, 30_000);

  test("ends with an error before the first piece that it no longer admits", async () => {
    let admitted = true;
    let give: ReadableStreamDefaultController<Uint8Array> | undefined;
    const made = owned(new ReadableStream<Uint8Array>({ start: (controller) => void (give = controller) }), { admits: () => admitted });
    const client = await silent(made.port);
    client.socket.resume();
    give?.enqueue(new Uint8Array(300).fill(early));
    await until(() => client.seen.early === 300);
    admitted = false;
    give?.enqueue(new Uint8Array(300).fill(late));
    await client.over();
    expect({ overs: made.overs(), late: client.seen.late, complete: client.complete() }).toEqual({ overs: 1, late: 0, complete: false });
  });
});

describe("a stored answer over the private network", () => {
  const large = 32 * mib;

  const opened = async (bytes: number) => {
    const authority = makeAuthority(() => true);
    const route = await openRoute({
      tools: { A: ["event", "quick"].map((name) => toolOf(name)) },
      reads: (tool) => (tool === "event" ? authority.reading({ account: "a", integration: "shop", kinds: new Set(["feed"]) })(Effect.succeed("e".repeat(bytes))) : undefined),
    });
    return { authority, route };
  };

  const pause = (authority: EventAuthority) => Effect.runFork(confirmed(authority.change<void, never>(["a"], () => [{ _tag: "Paused", account: "a" }])(Effect.void)));

  const answered = { _tag: "Success", value: { answer: undefined, unconfirmed: [] } };

  const unread = async (route: Route) => {
    const client = await raw(route, "tools/call", { name: "event", arguments: {} });
    client.socket.pause();
    await route.sides.A.started(1);
    return client;
  };

  test("is cut by a pause when its client does not read, the pause answers after that and names nobody, and the route forgets the request", async () => {
    const { authority, route } = await opened(large);
    const client = await unread(route);
    const pausing = pause(authority);
    const exit = await Effect.runPromise(Fiber.await(pausing));
    readOn(client.socket);
    await client.until(({ closed }) => closed);
    expect({ exit, whole: client.state.text.length >= large, next: (await rpc(call(route, "quick"))).status }).toEqual({ exit: Exit.succeed(answered.value), whole: false, next: 200 });
    await route.end("A", { grace: 0, refusals: 0 });
    expect(route.registryCount("A")).toBe(0);
  }, 30_000);

  test("holds up no pause once its client read it or left", async () => {
    const { authority, route } = await opened(300_000);
    const read = await rpc(call(route, "event"));
    const leaving = await unread(route);
    leaving.socket.destroy();
    const from = performance.now();
    const exit = await Effect.runPromise(Fiber.await(pause(authority)));
    expect({ status: read.status, length: read.body.result.structuredContent.tool.length, exit, atOnce: performance.now() - from < 900 }).toEqual({ status: 200, length: 300_000, exit: Exit.succeed(answered.value), atOnce: true });
  }, 30_000);

  test("keeps its status and headers, and an answer that holds nothing back leaves as before", async () => {
    const { route } = await opened(10);
    const asked = async (name: string) => {
      const response = await fetch(`http://127.0.0.1:${route.port}/${prefix}/mcp`, { method: "POST", headers: headersOf("tools/call", { name }), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "fixture-client", version: "1.0.0" } } } }) });
      const { "content-length": length, "transfer-encoding": _transfer, date: _date, ...headers } = Object.fromEntries(response.headers);
      return { status: response.status, headers, length, text: await response.text() };
    };
    const [event, quick] = [await asked("event"), await asked("quick")];
    expect({ status: event.status, headers: event.headers }).toEqual({ status: quick.status, headers: quick.headers });
    expect({ status: quick.status, type: quick.headers["content-type"], length: quick.length, padded: quick.text.endsWith(" ") }).toEqual({ status: 200, type: "application/json", length: String(quick.text.length), padded: false });
  });
});
