import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { actions, layerRunningWrites } from "@ownmcp/actions/registry";
import { preface } from "@ownmcp/protocol/interface";
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Layer, Logger, Ref, Scope } from "effect";
import { TestClock } from "effect/testing";
import { daemon } from "./daemon.ts";
import { type Endpoint, pipeOf, socketIn } from "./endpoint.ts";
import { connectRpc } from "./rpc.ts";
import { type Duplex, endMarker, SessionTransport } from "./session.ts";
import { makeToolbox } from "./tools.ts";
import { connect, Transport } from "./transport.ts";
import { currentUserSid } from "./windows/pipe.ts";
import { statusTool } from "./actions.ts";
import { version } from "./version.ts";

const encoder = new TextEncoder();
const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
const discover = encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta } })}\n`);

const within = <A>(promise: Promise<A>, ms = 5_000): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No result within ${ms} ms.`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const testEndpoint = async (): Promise<Endpoint> => {
  if (process.platform === "win32") return pipeOf(`ownmcp-test-${crypto.randomUUID()}`, currentUserSid());
  const directory = await mkdtemp("/tmp/ownmcp-test-");
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return socketIn(directory);
};

const engine = Effect.gen(function* () {
  const settings = yield* Ref.make({ autostart: false });
  const writes = yield* Ref.make(0);
  const writing = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const handlers = actions.toLayer({
    schema: () => Effect.succeed({ names: [] }),
    "status show": () => Effect.succeed({ version }),
    "settings show": () => Ref.get(settings),
    "settings set": (input) =>
      Ref.update(writes, (count) => count + 1).pipe(
        Effect.andThen(Deferred.succeed(writing, undefined)),
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(Ref.setAndGet(settings, input)),
      ),
    "client list": () => Effect.succeed({ profiles: [] }),
    "client group": ({ id, desktopControl }) => Effect.succeed({ id, desktopControl }),
  });
  return { handlers: Layer.merge(handlers, layerRunningWrites), writes: Ref.get(writes), settings: Ref.get(settings), writing: Deferred.await(writing), release: Deferred.succeed(release, undefined) };
});

const listened = async (target: Endpoint) => {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; await Bun.sleep(20)) {
    const probe = await Effect.runPromise(connect(target));
    if (probe === "absent") continue;
    probe.destroy();
    return;
  }
  throw new Error(`No engine answered on ${target.path}.`);
};

const running = async () => {
  const target = await testEndpoint();
  const held = await Effect.runPromise(engine);
  const dialled: Duplex[] = [];
  const recording = Layer.succeed(Transport)({
    attempt: (endpoint) => Effect.tap(Transport.use((native) => native.attempt(endpoint)).pipe(Effect.provide(Transport.layer)), (duplex) => Effect.sync(() => void (duplex === "absent" || dialled.push(duplex)))),
    listen: (endpoint, accept, report) => Transport.use((native) => native.listen(endpoint, accept, report)).pipe(Effect.provide(Transport.layer)),
  });
  const services = Layer.mergeAll(recording, SessionTransport.native(60_000), held.handlers);
  const fiber = Effect.runFork(daemon(makeToolbox({ tools: [statusTool], resources: [] }), target).pipe(Effect.provide(services)));
  cleanups.push(() => Effect.runPromise(Fiber.interrupt(fiber)));
  await listened(target);
  const scope = await Effect.runPromise(Scope.make());
  cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Transport>) => Effect.runPromise(effect.pipe(Scope.provide(scope), Effect.provide(recording)));
  return { target, held, dialled, run };
};

const opened = async (target: Endpoint) => {
  const duplex = await Effect.runPromise(connect(target));
  if (duplex === "absent") throw new Error(`No engine answered on ${target.path}.`);
  cleanups.push(async () => duplex.destroy());
  return duplex;
};

const everything = async (duplex: Duplex) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of duplex.readable) chunks.push(chunk);
  return new TextDecoder().decode(Buffer.concat(chunks));
};

const lineWith = async (duplex: Duplex, text: string) => {
  const decoder = new TextDecoder();
  let seen = "";
  for await (const chunk of duplex.readable) {
    seen += decoder.decode(chunk, { stream: true });
    const line = seen.split("\n").find((candidate) => candidate.includes(text));
    if (line !== undefined) return JSON.parse(line);
  }
  throw new Error(`The connection ended before a line with ${text}: ${seen}`);
};

describe("the engine endpoint", () => {
  test("serves an MCP session and an RPC session on one endpoint at once", async () => {
    const { target, run } = await running();
    const mcp = await opened(target);
    await mcp.write(Buffer.concat([preface("mcp"), discover]));
    const discovered = await within(lineWith(mcp, '"id":1'));
    const client = await within(run(connectRpc(target)));
    const status = await within(run(client["status show"]({})));
    expect({ discovered: discovered.result.supportedVersions, status }).toEqual({ discovered: ["2026-07-28"], status: { version } });
  });

  test.each([
    ["a line that names no route", encoder.encode("ownmcp http\n")],
    ["an MCP frame with no preface", discover],
  ])("closes a connection that sends %s and answers no frame", async (_, bytes) => {
    const { target } = await running();
    const stray = await opened(target);
    await stray.write(bytes);
    expect(await within(everything(stray))).toBe("");
  });

  test("refuses a request with a field outside its method's schema and runs no handler", async () => {
    const { target, held, run } = await running();
    const raw = await opened(target);
    const request = { _tag: "Request", id: "1", tag: "settings set", payload: { autostart: true, theme: "dark" }, headers: [] };
    await raw.write(Buffer.concat([preface("rpc"), encoder.encode(`${JSON.stringify(request)}\n`)]));
    const reply = await within(lineWith(raw, '"_tag":"Exit"'));
    const client = await within(run(connectRpc(target)));
    expect({ exit: reply.exit._tag, writes: await Effect.runPromise(held.writes), settings: await within(run(client["settings show"]({}))) }).toEqual({
      exit: "Failure",
      writes: 0,
      settings: { autostart: false },
    });
  });

  test("counts one request for a write whose connection was cut, and a new connection reads the setting applied", async () => {
    const { target, held, dialled, run } = await running();
    const client = await within(run(connectRpc(target)));
    const write = Effect.runFork(Effect.flip(client["settings set"]({ autostart: true })));
    await within(Effect.runPromise(held.writing));
    for (const duplex of dialled.splice(0)) duplex.destroy();
    const lost = await within(Effect.runPromise(Fiber.join(write)));
    await Effect.runPromise(held.release);
    const next = await within(run(connectRpc(target)));
    const settings = await within(run(next["settings show"]({})));
    expect({ lost, writes: await Effect.runPromise(held.writes), settings }).toEqual({ lost: { _tag: "OutcomeUnknown" }, writes: 1, settings: { autostart: true } });
  });

  test("applies a write whose caller stopped whole, and the next read finds it applied", async () => {
    const { target, held, run } = await running();
    const client = await within(run(connectRpc(target)));
    const write = Effect.runFork(client["settings set"]({ autostart: true }));
    await within(Effect.runPromise(held.writing));
    await Effect.runPromise(Fiber.interrupt(write));
    await within(run(client["status show"]({})));
    await Effect.runPromise(held.release);
    const reader = await within(run(connectRpc(target)));
    expect(await within(run(reader["settings show"]({})))).toEqual({ autostart: true });
  });

  test("returns an interruption to a caller that stops its write while the handler runs, before the handler ends", async () => {
    const { target, held, run } = await running();
    const client = await within(run(connectRpc(target)));
    const write = Effect.runFork(client["settings set"]({ autostart: true }));
    await within(Effect.runPromise(held.writing));
    const stopped = await within(Effect.runPromise(Effect.andThen(Fiber.interrupt(write), Fiber.await(write))));
    const settingsWhileHeld = await within(run(client["settings show"]({})));
    await Effect.runPromise(held.release);
    expect({ interrupted: Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause), settingsWhileHeld, writes: await Effect.runPromise(held.writes) }).toEqual({
      interrupted: true,
      settingsWhileHeld: { autostart: false },
      writes: 1,
    });
  });
});

describe("the route of a connection", () => {
  test.each([
    ["split across two reads", [preface("mcp").subarray(0, 3), Buffer.concat([preface("mcp").subarray(3), discover])]],
    ["joined with its first frame in one read", [Buffer.concat([preface("mcp"), discover])]],
  ])("reaches the MCP session for a preface %s", async (_, chunks) => {
    const accepted = Promise.withResolvers<(duplex: Duplex) => void>();
    const written: Uint8Array[] = [];
    const answered = Promise.withResolvers<void>();
    const transport = Layer.succeed(Transport)({
      attempt: () => Effect.die(new Error("The daemon dials nothing.")),
      listen: (_, accept) => Effect.sync(() => accepted.resolve(accept)),
    });
    const fiber = Effect.runFork(
      daemon(makeToolbox({ tools: [statusTool], resources: [] }), socketIn("/nonexistent/ownmcp-route-test")).pipe(
        Effect.provide(Layer.mergeAll(transport, SessionTransport.native(60_000), (await Effect.runPromise(engine)).handlers)),
      ),
    );
    cleanups.push(() => Effect.runPromise(Fiber.interrupt(fiber)));
    const accept = await within(accepted.promise);
    accept({
      readable: new ReadableStream<Uint8Array>({ start: (controller) => chunks.forEach((chunk) => controller.enqueue(chunk)) }),
      write: async (chunk) => {
        written.push(chunk.slice());
        if (new TextDecoder().decode(Buffer.concat(written)).includes('"id":1')) answered.resolve();
      },
      destroy: () => undefined,
    });
    await within(answered.promise);
    const text = new TextDecoder().decode(Buffer.concat(written).filter((byte) => byte !== endMarker));
    expect(JSON.parse(text.split("\n")[0] ?? "").result.supportedVersions).toEqual(["2026-07-28"]);
  });
});

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

const settle = Effect.promise(async () => {
  for (let step = 0; step < 20; step += 1) await turn();
});

const settleUntil = (done: () => boolean) =>
  Effect.promise(async () => {
    for (let step = 0; step < 200 && !done(); step += 1) await turn();
  });

const stalled = (): Duplex => ({ readable: new ReadableStream<Uint8Array>(), write: async () => undefined, destroy: () => undefined });

const calling = (request: object) => {
  const written: Uint8Array[] = [];
  const duplex: Duplex = {
    readable: new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(Buffer.concat([preface("rpc"), encoder.encode(`${JSON.stringify(request)}\n`)])) }),
    write: async (chunk) => void written.push(chunk.slice()),
    destroy: () => undefined,
  };
  const replies = () =>
    new TextDecoder()
      .decode(Buffer.concat(written))
      .split("\n")
      .filter((line) => line.includes('"_tag":"Exit"'))
      .map((line) => JSON.parse(line));
  return { duplex, replies };
};

const settingsSet = { _tag: "Request", id: "1", tag: "settings set", payload: { autostart: true }, headers: [] };

const stoppable = Effect.gen(function* () {
  const held = yield* engine;
  const logs: string[] = [];
  const accepted = yield* Deferred.make<(duplex: Duplex) => void>();
  const transport = Layer.succeed(Transport)({
    attempt: () => Effect.die(new Error("The daemon dials nothing.")),
    listen: (_, accept) => Effect.asVoid(Deferred.succeed(accepted, accept)),
  });
  const logger = Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]);
  const fiber = yield* Effect.forkDetach(
    daemon(makeToolbox({ tools: [statusTool], resources: [] }), socketIn("/nonexistent/ownmcp-stop-test")).pipe(Effect.provide(Layer.mergeAll(transport, SessionTransport.native(60_000), held.handlers, logger))),
  );
  return { held, fiber, accept: yield* Deferred.await(accepted), stopLogs: () => logs.filter((line) => line.includes("writes")) };
});

describe("a daemon that gets a stop signal while a write runs", () => {
  test("ends at the stop bound and not before it, while a write is held forever and a connection sends no preface", async () => {
    const outcome = await Effect.gen(function* () {
      const { held, fiber, accept, stopLogs } = yield* stoppable;
      accept(stalled());
      accept(calling(settingsSet).duplex);
      yield* held.writing;
      process.emit("SIGTERM");
      yield* settle;
      yield* TestClock.adjust("4999 millis");
      yield* settle;
      const before = fiber.pollUnsafe()?._tag ?? "running";
      yield* TestClock.adjust("1 millis");
      yield* settleUntil(() => fiber.pollUnsafe() !== undefined);
      return { before, after: fiber.pollUnsafe()?._tag ?? "running", writes: yield* held.writes, logs: stopLogs() };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(outcome).toEqual({ before: "running", after: "Success", writes: 1, logs: ["writes still running at the stop: 1"] });
  });

  test("ends after a write that its handler finishes inside the stop bound, with the write applied once and its result sent", async () => {
    const outcome = await Effect.gen(function* () {
      const { held, fiber, accept, stopLogs } = yield* stoppable;
      const call = calling(settingsSet);
      accept(call.duplex);
      yield* held.writing;
      const signalled = yield* Clock.currentTimeMillis;
      process.emit("SIGTERM");
      yield* settle;
      yield* TestClock.adjust("1 second");
      yield* settle;
      yield* held.release;
      yield* settleUntil(() => fiber.pollUnsafe() !== undefined);
      return {
        stopped: fiber.pollUnsafe()?._tag ?? "running",
        after: (yield* Clock.currentTimeMillis) - signalled,
        writes: yield* held.writes,
        settings: yield* held.settings,
        replies: call.replies(),
        logs: stopLogs(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(outcome).toEqual({
      stopped: "Success",
      after: 1_000,
      writes: 1,
      settings: { autostart: true },
      replies: [{ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { autostart: true } } }],
      logs: [],
    });
  });

  test("ends at the stop bound on the endpoint while a write of the product client is held, and the caller gets OutcomeUnknown", async () => {
    const target = await testEndpoint();
    const outcome = await Effect.gen(function* () {
      const held = yield* engine;
      const fiber = yield* Effect.forkDetach(daemon(makeToolbox({ tools: [statusTool], resources: [] }), target).pipe(Effect.provide(Layer.mergeAll(Transport.layer, SessionTransport.native(60_000), held.handlers))));
      const client = yield* TestClock.withLive(
        Effect.gen(function* () {
          yield* Effect.promise(() => listened(target));
          return yield* connectRpc(target);
        }),
      ).pipe(Effect.provide(Transport.layer));
      const write = yield* Effect.forkChild(Effect.flip(client["settings set"]({ autostart: true })));
      yield* held.writing;
      process.emit("SIGTERM");
      yield* settle;
      yield* TestClock.adjust("4999 millis");
      yield* settle;
      const before = fiber.pollUnsafe()?._tag ?? "running";
      yield* TestClock.adjust("1 millis");
      yield* settleUntil(() => fiber.pollUnsafe() !== undefined);
      const after = fiber.pollUnsafe()?._tag ?? "running";
      return { before, after, caller: yield* Effect.promise(() => within(Effect.runPromise(Fiber.join(write)))), writes: yield* held.writes };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(outcome).toEqual({ before: "running", after: "Success", caller: { _tag: "OutcomeUnknown" }, writes: 1 });
  });
});
