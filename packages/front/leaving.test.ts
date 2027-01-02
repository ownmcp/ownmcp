import { afterEach, describe, expect, test } from "bun:test";
import { arrival, cameBefore, hinted } from "@ownmcp.dev/core/call-order";
import { makeCatalog } from "@ownmcp.dev/core/catalog";
import { Effect, Fiber, Schema } from "effect";
import { callsOf, CurrentCall, type Leaving } from "./leaving.ts";
import { type Front, serveConnection } from "./server.ts";

const running: Fiber.Fiber<unknown, unknown>[] = [];

afterEach(() => Effect.runPromise(Fiber.interruptAll(running.splice(0))));

const names = ["plain", "read", "again", "stubborn"];

const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };

const encoder = new TextEncoder();

const frame = (message: object) => encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const request = (id: number, method: string, params: object = {}) => frame({ id, method, params: { ...params, _meta } });

const call = (id: number, name: string) => request(id, "tools/call", { name, arguments: {} });

const cancel = (requestId: number) => frame({ method: "notifications/cancelled", params: { requestId } });

const until = async (reached: () => boolean) => {
  for (const from = Date.now(); !reached(); await Bun.sleep(1)) if (Date.now() - from > 5_000) throw new Error("The state was not reached.");
};

const entryOf = () => {
  const seen = { ended: 0, bytes: Array<number>() };
  let lives = true;
  const leaving: Leaving = {
    lives: () => lives,
    taken: (lastByte) => void seen.bytes.push(lastByte),
    end: () => {
      lives = false;
      seen.ended += 1;
    },
  };
  return { leaving, seen, lose: () => void (lives = false) };
};

const opened = async () => {
  const entries = new Map(names.filter((name) => name !== "plain").map((name) => [name, entryOf()]));
  const gates = new Map(names.map((name) => [name, Promise.withResolvers<void>()]));
  const started: string[] = [];
  const held: string[] = [];
  const catalog = await Effect.runPromise(makeCatalog({ tools: names.map((name) => ({ name, description: `Reads ${name}.`, input: Schema.Struct({}), output: Schema.Struct({ tool: Schema.String }), annotations: { readOnlyHint: true as const } })) }));
  const front: Front = {
    identity: { name: "fixture", version: "1.0.0" },
    catalog,
    dispatcher: {
      dispatch: ({ tool }) => {
        const work = Effect.gen(function* () {
          started.push(tool);
          yield* Effect.promise(() => gates.get(tool)?.promise ?? Promise.resolve());
          const entry = entries.get(tool);
          if (entry !== undefined) (yield* CurrentCall).hold(entry.leaving);
          held.push(tool);
          return { value: { tool } };
        });
        return tool === "stubborn" ? Effect.uninterruptible(work) : work;
      },
    },
  };
  const source = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const readable = new ReadableStream<Uint8Array>({ start: source.resolve });
  let text = "";
  let writes = 0;
  let holding: PromiseWithResolvers<void> | undefined;
  const writable = new WritableStream<Uint8Array>({
    write: async (chunk) => {
      writes += 1;
      await holding?.promise;
      text += new TextDecoder().decode(chunk);
    },
  });
  running.push(Effect.runFork(serveConnection(front, { readable, writable })));
  const input = await source.promise;
  input.enqueue(request(1, "server/discover"));
  await until(() => text.includes('"id":1'));
  const seenOf = (name: string) => entries.get(name)?.seen;
  return {
    send: (...messages: ReadonlyArray<Uint8Array>) => {
      for (const message of messages) input.enqueue(message);
    },
    started: (count: number) => until(() => started.length >= count),
    held: (count: number) => until(() => held.length >= count),
    release: (name: string) => gates.get(name)?.resolve(),
    hold: () => {
      const gate = Promise.withResolvers<void>();
      const before = writes;
      holding = gate;
      return { blocked: () => until(() => writes > before), open: gate.resolve };
    },
    lose: (name: string) => entries.get(name)?.lose(),
    seenOf,
    text: () => text,
    answered: (name: string) => until(() => text.includes(`"structuredContent":{"tool":"${name}"}`)),
    answers: (id: number) => text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line)).filter((message) => message.id === id).map(({ result }) => result.structuredContent),
  };
};

const settle = () => Bun.sleep(50);

describe("an answer that a change can still withhold", () => {
  test("reports the number of its last byte on the connection, and leaves without a trace of that", async () => {
    const connection = await opened();
    connection.send(call(2, "read"));
    connection.release("read");
    await connection.answered("read");
    expect({ seen: connection.seenOf("read"), marked: connection.text().includes("ownmcp/"), answers: connection.answers(2) }).toEqual({ seen: { ended: 0, bytes: [Buffer.byteLength(connection.text())] }, marked: false, answers: [{ tool: "read" }] });
  });

  test("ends when its request is cancelled while it waits behind another message, and a new request with the same id gets its own answer", async () => {
    const connection = await opened();
    connection.send(call(2, "plain"), call(3, "read"));
    await connection.started(2);
    const writer = connection.hold();
    connection.release("plain");
    await writer.blocked();
    connection.release("read");
    await connection.held(2);
    await settle();
    connection.send(cancel(3), call(3, "again"));
    await connection.started(3);
    const ended = connection.seenOf("read");
    connection.release("again");
    writer.open();
    await connection.answered("again");
    expect({ ended, answers: connection.answers(3), again: connection.seenOf("again")?.bytes.length }).toEqual({ ended: { ended: 1, bytes: [] }, answers: [{ tool: "again" }], again: 1 });
  });

  test("ends with a read that runs on after its cancel, and a later request with the same id gets its own answer", async () => {
    const connection = await opened();
    connection.send(call(3, "stubborn"));
    await connection.started(1);
    connection.send(cancel(3), call(4, "again"));
    connection.release("again");
    await connection.answered("again");
    const running = connection.seenOf("stubborn")?.ended;
    connection.release("stubborn");
    await connection.held(2);
    await settle();
    connection.send(call(3, "plain"));
    connection.release("plain");
    await connection.answered("plain");
    expect({ running, stubborn: connection.seenOf("stubborn"), answers: connection.answers(3) }).toEqual({ running: 0, stubborn: { ended: 1, bytes: [] }, answers: [{ tool: "plain" }] });
  });

  test("stays inside once it is withheld, and the next message leaves", async () => {
    const connection = await opened();
    connection.send(call(2, "plain"), call(3, "read"), call(4, "again"));
    await connection.started(3);
    const writer = connection.hold();
    connection.release("plain");
    await writer.blocked();
    connection.release("read");
    await connection.held(2);
    await settle();
    connection.lose("read");
    connection.release("again");
    writer.open();
    await connection.answered("again");
    expect([2, 3, 4].map((id) => connection.answers(id))).toEqual([[{ tool: "plain" }], [], [{ tool: "again" }]]);
  });

  test("counts for the shim once it was taken, also when its request is cancelled after that", async () => {
    const connection = await opened();
    connection.send(call(2, "read"));
    await connection.started(1);
    const writer = connection.hold();
    connection.release("read");
    await writer.blocked();
    connection.send(cancel(2), call(5, "again"));
    await connection.started(2);
    const taken = { ...connection.seenOf("read") };
    writer.open();
    await connection.answered("read");
    expect(taken).toEqual({ ended: 0, bytes: [Buffer.byteLength(connection.text())] });
  });
});

test("a connection that ends with open calls leaves no answer to wait for", () => {
  const other = arrival();
  const calls = callsOf();
  const asked = calls.ask(new TextDecoder().decode(call(1, "read")));
  const label = Object.entries((JSON.parse(asked?.line ?? "{}") as { readonly params: { readonly _meta: Record<string, unknown> } }).params._meta).filter(([name]) => name.startsWith("ownmcp/"));
  const open = calls.callIn(Object.fromEntries(label));
  if (open === undefined) throw new Error("The call is not open.");
  hinted(open.arrived, "dropped", "scope");
  calls.dropped();
  const later = arrival();
  const seen = [open.arrived, later.call].map((each) => cameBefore(each, "dropped", "scope"));
  for (const { answered } of [other, later]) answered();
  expect(seen).toEqual([true, false]);
});
