import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { action, actions, group, layerRunningWrites } from "@ownmcp.dev/actions/registry";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { preface } from "@ownmcp.dev/protocol/interface";
import { Cause, Clock, DateTime, Deferred, Effect, Exit, Fiber, Layer, Logger, Ref, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { layerNoMirror, layerNoPlatform } from "../test/admission-seams.ts";
import { installation, own } from "../test/own-installation.ts";
import { daemon } from "./daemon.ts";
import { type Endpoint, pipeOf, socketIn } from "./endpoint.ts";
import { callerOver, connectRpc, RpcSurface, serveGroup } from "./rpc.ts";
import { type Duplex, endMarker, SessionTransport } from "./session.ts";
import { layerSteps } from "./step-actions.ts";
import { makeToolbox } from "./tools.ts";
import { connect, Transport } from "./transport.ts";
import { currentUserSid } from "./windows/pipe.ts";
import { statusTool } from "./actions.ts";
import { version } from "./version.ts";

const noPlatform = Layer.merge(layerNoMirror, layerNoPlatform);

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
  const settings = yield* Ref.make({ autostart: false, updates: true });
  const writes = yield* Ref.make(0);
  const writing = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const asked: string[] = [];
  const handlers = actions.toLayer({
    schema: ({ action }) =>
      Effect.sync(() => {
        if (action !== undefined) asked.push(action);
        return { names: action === undefined ? [] : [action] };
      }),
    "status show": () => Effect.succeed({ version }),
    "settings show": () => Ref.get(settings),
    "settings set": (input) =>
      Ref.update(writes, (count) => count + 1).pipe(
        Effect.andThen(Deferred.succeed(writing, undefined)),
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(Ref.updateAndGet(settings, (held) => ({ ...held, ...input }))),
      ),
    "client list": () => Effect.succeed({ profiles: [], registrations: [] }),
    "client group": ({ id = "default", desktopControl }) => Effect.succeed({ id, desktopControl, recording: true }),
    "client recording": ({ id = "default", recording }) => Effect.succeed({ id, desktopControl: false, recording }),
    "client access": () => Effect.die(new Error("client access is not served here.")),
    "client grant": ({ grant, expectedRevision }) => Effect.succeed({ grant, revision: expectedRevision }),
    "client remove": () => Effect.die(new Error("client remove is not served here.")),
    "client detect": () => Effect.succeed({ clients: [] }),
    "client setup": () => Effect.succeed({ clients: [], relay: "not_configured" as const }),
    "client connect": () => Effect.succeed({ state: "already_configured" as const, destination: "" }),
    "client undo": () => Effect.succeed({ state: "already_absent" as const, destination: "" }),
    "account list": () => Effect.succeed({ accounts: [] }),
    "account pause": ({ account }) => Effect.succeed({ account, state: "paused" as const }),
    "account resume": ({ account }) => Effect.succeed({ account, state: "active" as const }),
    "account label": ({ account, label }) => Effect.succeed({ account, state: "active" as const, label }),
    "account connect": () => Effect.fail({ _tag: "ReceiptUnavailable" as const }),
    "account disconnect": ({ account }) => Effect.succeed({ account, state: "disconnected" as const }),
    "account delete-data": ({ account }) => Effect.succeed({ account, state: "erased" as const, classes: [] }),
    "account files": ({ account }) => Effect.succeed({ account, folder: "", files: 0, bytes: 0, others: "none" as const, choice: null, deletion: null }),
    "account open-folder": () => Effect.succeed({ result: "opened" as const }),
    "account delete": ({ account }) => Effect.succeed({ account, state: "erased" as const, classes: [], files: null, kept: false }),
    "capture delete": () => Effect.succeed({ deletion: null, owners: [] }),
    "integration list": () => Effect.succeed({ integrations: [] }),
    "integration refresh": () => Effect.succeed({ integrations: [] }),
    "integration actions": ({ integration }) => Effect.succeed({ integration, label: integration, logo: "", actions: [] }),
    "attempt show": () => Effect.succeed({ state: "absent" as const }),
    "attempt list": () => Effect.succeed({ attempts: [] }),
    "attempt check": () => Effect.succeed({ state: "absent" as const }),
    "tool call": ({ input }) => Effect.succeed({ result: input }),
    "catalog list": () => Effect.succeed({ tools: [] }),
    "catalog call": ({ input }) => Effect.succeed({ result: input }),
    "schedule show": ({ account }) => Effect.flatMap(DateTime.now, (now) => Effect.succeed({ account, on: false, closedDates: [], rules: [], revision: "r", from: now, until: now })),
    "schedule set": ({ expectedRevision }) => Effect.succeed({ status: "unchanged" as const, revision: expectedRevision }),
    "schedule off": ({ expectedRevision }) => Effect.succeed({ status: "unchanged" as const, revision: expectedRevision }),
    "limit show": ({ account }) => Effect.succeed({ account, limits: [] }),
    "limit set": ({ expectedRevision }) => Effect.succeed({ status: "unchanged" as const, revision: expectedRevision }),
    "settings export": () => Effect.succeed({ format: "ownmcp-settings" as const, version: 1 as const, accounts: [] }),
    "settings import": () => Effect.succeed({ accounts: [] }),
    "activity list": () => Effect.succeed({ changes: [], cursor: null }),
    "activity device": () => Effect.succeed({ attempts: [], registrations: [] }),
    "activity writes": () => Effect.succeed({ writes: [], cursor: null, registrations: [] }),
    "storage show": () => Effect.succeed({ destinations: [], selections: [], accounts: [], other: { apparent: 0, allocated: 0 } }),
    "storage check": () => Effect.succeed({ stores: [] }),
    "storage reclaim": ({ selections }) => Effect.succeed({ completed: selections, remaining: [], skipped: [], capacity: { destination: null, available: 0 } }),
    "storage renew": () => Effect.succeed({ renewed: null, missing: [], usedLimits: [] }),
    "tailscale show": () => Effect.succeed({ on: false, state: "off", captive: "unchecked" }),
    "tailscale route": ({ on }) => Effect.succeed({ on, state: "off", captive: "unchecked" }),
    "event read": () => Effect.fail({ _tag: "GrantDenied" as const }),
    "feed snapshot": () => Effect.fail({ _tag: "GrantDenied" as const }),
  });
  return { handlers: Layer.mergeAll(handlers, layerSteps, layerRunningWrites), asked: () => asked, writes: Ref.get(writes), settings: Ref.get(settings), writing: Deferred.await(writing), release: Deferred.succeed(release, undefined) };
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

const running = async (wrap: (duplex: Duplex) => Duplex = (duplex) => duplex) => {
  const target = await testEndpoint();
  const held = await Effect.runPromise(engine);
  const dialled: Duplex[] = [];
  const recording = Layer.succeed(Transport)({
    attempt: (endpoint) =>
      Effect.map(Transport.use((native) => native.attempt(endpoint)).pipe(Effect.provide(Transport.layer)), (duplex) => {
        if (duplex === "absent") return duplex;
        dialled.push(duplex);
        return wrap(duplex);
      }),
    listen: (endpoint, accept, report) => Transport.use((native) => native.listen(endpoint, accept, report)).pipe(Effect.provide(Transport.layer)),
  });
  const services = Layer.mergeAll(recording, SessionTransport.native(60_000), held.handlers, noPlatform);
  const fiber = Effect.runFork(daemon(makeToolbox({ tools: [statusTool] }), own, target).pipe(Effect.provide(services)));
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

const exitLines = async (duplex: Duplex, count: number) => {
  const decoder = new TextDecoder();
  let seen = "";
  for await (const chunk of duplex.readable) {
    seen += decoder.decode(chunk, { stream: true });
    const exits = seen
      .split("\n")
      .slice(0, -1)
      .filter((line) => line.includes('"_tag":"Exit"'))
      .map((line) => JSON.parse(line));
    if (exits.length === count) return exits;
  }
  throw new Error(`The connection ended before ${count} replies: ${seen}`);
};

const ends = ["defect", "misfit", "expected", "left"] as const;

const probes = group(action("probe end", { description: "Ends in the way it is asked to.", effect: "read", audience: "owner", mcp: "none", payload: Schema.Struct({ end: Schema.Literals(ends) }), success: Schema.Struct({ count: Schema.Int }), error: CatalogError }));

type End = Effect.Effect<{ readonly count: number }, CatalogError>;

describe("the log of a call of the app", () => {
  const probing = async () => {
    const target = await testEndpoint();
    const lines: string[] = [];
    const [started, cleaned] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const failing = Effect.andThen(Effect.sync(cleaned.resolve), Effect.die(new Error("The clean-up failed.")));
    const left: End = Effect.andThen(Effect.sync(started.resolve), Effect.onInterrupt(Effect.never, () => failing));
    const handled: { readonly [end in (typeof ends)[number]]: End } = { defect: Effect.die(new Error("broken")), misfit: Effect.succeed({ count: 0.5 }), expected: Effect.fail({ _tag: "StoreLocked" }), left };
    const surface = Layer.succeed(RpcSurface)((duplex) => serveGroup(probes)(duplex).pipe(Effect.provide(probes.toLayer({ "probe end": ({ end }) => handled[end] }))));
    const held = await Effect.runPromise(engine);
    const logger = Logger.layer([Logger.make(({ logLevel, message, cause }) => void (logLevel === "Error" && lines.push([message].flat().map(String).concat(cause.reasons.map(({ _tag }) => _tag)).join(" "))))]);
    const fiber = Effect.runFork(daemon(makeToolbox({ tools: [statusTool] }), own, target).pipe(Effect.provide(Layer.mergeAll(Transport.layer, SessionTransport.native(60_000), held.handlers, noPlatform, surface, logger))));
    cleanups.push(() => Effect.runPromise(Fiber.interrupt(fiber)));
    await listened(target);
    const call = async (end: (typeof ends)[number]) => {
      const duplex = await opened(target);
      const answer = Effect.runPromise(Effect.scoped(Effect.flatMap(callerOver(duplex, probes), (caller) => Effect.exit(caller("probe end", { end })))));
      return { answer: within(answer), leave: duplex.destroy };
    };
    return { lines, call, started: () => within(started.promise), cleaned: () => within(cleaned.promise) };
  };

  test.each<readonly [string, (typeof ends)[number], string[]]>([
    ["a defect leaves one line", "defect", ["Die"]],
    ["an answer outside its schema leaves one line in the words of the engine", "misfit", ["Error: An answer does not fit the schema of its action."]],
    ["an expected answer leaves no line", "expected", []],
  ])("%s", async (_, end, lines) => {
    const probe = await probing();
    await (await probe.call(end)).answer;
    expect(probe.lines).toEqual(lines);
  });

  test("a call that ends because the app goes away leaves no line, even when its clean-up fails", async () => {
    const probe = await probing();
    const { leave } = await probe.call("left");
    await probe.started();
    leave();
    await probe.cleaned();
    await (await probe.call("defect")).answer;
    expect(probe.lines).toEqual(["Die"]);
  });
});

describe("the engine endpoint", () => {
  test("serves an MCP session and an RPC session on one endpoint at once", async () => {
    const { target, run } = await running();
    const mcp = await opened(target);
    await mcp.write(Buffer.concat([preface("mcp", undefined, installation), discover]));
    const discovered = await within(lineWith(mcp, '"id":1'));
    const client = await within(run(connectRpc(target)));
    const status = await within(run(client["status show"]({})));
    expect({ discovered: discovered.result.supportedVersions, status }).toEqual({ discovered: ["2026-07-28"], status: { version } });
  });

  test("serves a command of a later version that adds a word to its first line, on both routes", async () => {
    const { target } = await running();
    const mcp = await opened(target);
    await mcp.write(Buffer.concat([encoder.encode(`ownmcp mcp installation=${installation} later=1\n`), discover]));
    const discovered = await within(lineWith(mcp, '"id":1'));
    const rpc = await opened(target);
    const request = { _tag: "Request", id: "1", tag: "status show", payload: {}, headers: [] };
    await rpc.write(encoder.encode(`ownmcp rpc later=1\n${JSON.stringify(request)}\n`));
    const reply = await within(lineWith(rpc, '"_tag":"Exit"'));
    expect({ versions: discovered.result.supportedVersions, exit: reply.exit._tag }).toEqual({ versions: ["2026-07-28"], exit: "Success" });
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
      settings: { autostart: false, updates: true },
    });
  });

  test.each([
    ["without a payload", undefined],
    ["with the payload 42", 42],
  ])("answers a request %s with InputInvalid on every action", async (_, payload) => {
    const { target } = await running();
    const raw = await opened(target);
    const tags = [...actions.requests.keys()];
    const requests = tags.map((tag, id) => `${JSON.stringify({ _tag: "Request", id: String(id), tag, payload, headers: [] })}\n`);
    await raw.write(Buffer.concat([preface("rpc"), encoder.encode(requests.join(""))]));
    const replies = await within(exitLines(raw, tags.length));
    const causes = Object.fromEntries(replies.map((reply) => [tags[Number(reply.requestId)], reply.exit.cause?.map((cause: { _tag: string; error?: { _tag: string } }) => cause.error?._tag ?? cause._tag) ?? reply.exit._tag]));
    expect(causes).toEqual(Object.fromEntries(tags.map((tag) => [tag, ["InputInvalid"]])));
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
    expect({ lost, writes: await Effect.runPromise(held.writes), settings }).toEqual({ lost: { _tag: "OutcomeUnknown" }, writes: 1, settings: { autostart: true, updates: true } });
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
    expect(await within(run(reader["settings show"]({})))).toEqual({ autostart: true, updates: true });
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
      settingsWhileHeld: { autostart: false, updates: true },
      writes: 1,
    });
  });
});

describe("the route of a connection", () => {
  test.each([
    ["split across two reads", [preface("mcp", undefined, installation).subarray(0, 3), Buffer.concat([preface("mcp", undefined, installation).subarray(3), discover])]],
    ["joined with its first frame in one read", [Buffer.concat([preface("mcp", undefined, installation), discover])]],
  ])("reaches the MCP session for a preface %s", async (_, chunks) => {
    const accepted = Promise.withResolvers<(duplex: Duplex) => void>();
    const written: Uint8Array[] = [];
    const answered = Promise.withResolvers<void>();
    const transport = Layer.succeed(Transport)({
      attempt: () => Effect.die(new Error("The daemon dials nothing.")),
      listen: (_, accept) => Effect.sync(() => accepted.resolve(accept)),
    });
    const fiber = Effect.runFork(
      daemon(makeToolbox({ tools: [statusTool] }), own, socketIn("/nonexistent/ownmcp-route-test")).pipe(
        Effect.provide(Layer.mergeAll(transport, SessionTransport.native(60_000), (await Effect.runPromise(engine)).handlers, noPlatform)),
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
    daemon(makeToolbox({ tools: [statusTool] }), own, socketIn("/nonexistent/ownmcp-stop-test")).pipe(Effect.provide(Layer.mergeAll(transport, SessionTransport.native(60_000), held.handlers, logger, noPlatform))),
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
      settings: { autostart: true, updates: true },
      replies: [{ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { autostart: true, updates: true } } }],
      logs: [],
    });
  });

  test("ends at the stop bound on the endpoint while a write of the product client is held, and the caller gets OutcomeUnknown", async () => {
    const target = await testEndpoint();
    const outcome = await Effect.gen(function* () {
      const held = yield* engine;
      const fiber = yield* Effect.forkDetach(daemon(makeToolbox({ tools: [statusTool] }), own, target).pipe(Effect.provide(Layer.mergeAll(Transport.layer, SessionTransport.native(60_000), held.handlers, noPlatform))));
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

const until = async (done: () => boolean, what: string) => {
  for (const deadline = Date.now() + 10_000; !done(); await Bun.sleep(5)) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within 10 s.`);
  }
};

const ask = (id: number, action: string) => JSON.stringify({ _tag: "Request", id: String(id), tag: "schema", payload: { action }, headers: [] });

const localRoute = async () => {
  const { held, fiber, accept } = await Effect.runPromise(stoppable);
  cleanups.push(() => Effect.runPromise(Fiber.interrupt(fiber)));
  const feed = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const written: Uint8Array[] = [];
  let destroyed = false;
  accept({
    readable: new ReadableStream<Uint8Array>({ start: (controller) => feed.resolve(controller) }),
    write: async (chunk) => void written.push(chunk.slice()),
    destroy: () => {
      destroyed = true;
    },
  });
  const controller = await feed.promise;
  controller.enqueue(preface("rpc"));
  const text = () => new TextDecoder().decode(Buffer.concat(written));
  const frames = () =>
    text()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { readonly _tag: string });
  return {
    asked: held.asked,
    send: (...reads: readonly (string | Uint8Array)[]) => reads.forEach((read) => controller.enqueue(typeof read === "string" ? encoder.encode(read) : read)),
    end: () => controller.close(),
    text,
    frames,
    exits: () => frames().filter((frame) => frame._tag === "Exit").length,
    destroyed: () => destroyed,
  };
};

const scalar = encoder.encode(`${ask(1, "界")}\n`);
const scalarAt = scalar.indexOf(0xe7);

const notUtf8 = encoder.encode(`${ask(1, "a#b")}\n`);
notUtf8[notUtf8.indexOf(0x23)] = 0xff;

describe("the lines of the local RPC route", () => {
  test.each([
    ["a scalar split across two reads", [scalar.subarray(0, scalarAt + 1), scalar.subarray(scalarAt + 1)], ["界"]],
    ["a carriage return and its line feed in two reads", [`${ask(1, "a")}\r`, "\n"], ["a"]],
    ["two frames in one read", [`${ask(1, "a")}\n${ask(2, "b")}\n`], ["a", "b"]],
    ["a frame whose successor starts in the same read and ends in the next", [`${ask(1, "a")}\n${ask(2, "b").slice(0, 20)}`, `${ask(2, "b").slice(20)}\n`], ["a", "b"]],
    ["two frames around empty lines", [`${ask(1, "a")}\n\n\r\n${ask(2, "b")}\n`], ["a", "b"]],
    ["a byte that is no UTF-8 as U+FFFD", [notUtf8], ["a\u{FFFD}b"]],
  ])("decodes and dispatches %s", async (_, reads, asked) => {
    const route = await localRoute();
    route.send(...reads);
    await until(() => route.exits() === asked.length, "The replies");
    expect(route.asked()).toEqual(asked);
  });

  test("discards an unfinished request at the end of input and dispatches the complete one before it", async () => {
    const route = await localRoute();
    route.send(`${ask(1, "a")}\n${ask(2, "b")}`);
    await until(() => route.exits() === 1, "The reply to the complete request");
    route.end();
    await until(route.destroyed, "The close after the end of input");
    await within(Effect.runPromise(settle));
    expect({ asked: route.asked(), exits: route.exits() }).toEqual({ asked: ["a"], exits: 1 });
  });

  const opening = '{"_tag":"Request","id":"1","tag":"schema","payload":{"action":"';
  const closing = '"},"headers":[]}';

  test.each([
    ["dispatches a line of 16,777,216 code units", 16_777_216, "", true],
    ["refuses a line of 16,777,217 code units", 16_777_217, "", false],
    ["dispatches a line of 16,777,215 code units and a carriage return", 16_777_215, "\r", true],
    ["refuses a line of 16,777,216 code units and a carriage return", 16_777_216, "\r", false],
  ])("%s in surrogate pairs, and counts the carriage return against the limit", async (_, units, carriageReturn, dispatched) => {
    const room = units - opening.length - closing.length;
    const filler = `${"𝄞".repeat(Math.floor(room / 2))}${"a".repeat(room % 2)}`;
    const bytes = encoder.encode(`${opening}${filler}${closing}${carriageReturn}\n`);
    const route = await localRoute();
    for (let start = 0; start < bytes.length; start += 65_536) route.send(bytes.subarray(start, start + 65_536));
    await until(() => route.exits() === 1 || route.destroyed(), "The reply or the close");
    expect({ asked: route.asked().map((action) => action.length), exits: route.exits(), closed: route.destroyed() }).toEqual({
      asked: dispatched ? [filler.length] : [],
      exits: dispatched ? 1 : 0,
      closed: !dispatched,
    });
  });

  test("answers Effect's ping with Effect's pong and a plain ping with a defect and no pong, and keeps the connection", async () => {
    const route = await localRoute();
    route.send('{"_tag":"Ping"}\n');
    await until(() => route.frames().length === 1, "The pong");
    route.send("ping\n");
    await until(() => route.frames().length === 2, "The answer to the plain ping");
    route.send(`${ask(1, "a")}\n`);
    await until(() => route.exits() === 1, "The reply after the plain ping");
    expect({ frames: route.frames().map((frame) => frame._tag), plainPong: route.text().split("\n").includes("pong"), asked: route.asked() }).toEqual({
      frames: ["Pong", "Defect", "Exit"],
      plainPong: false,
      asked: ["a"],
    });
  });
});

const cutAtReply = (keepLineFeed: boolean) => (duplex: Duplex): Duplex => {
  const reader = duplex.readable.getReader();
  let seen = Buffer.alloc(0);
  return {
    ...duplex,
    readable: new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        for (;;) {
          const next = await reader.read();
          if (next.done) return controller.close();
          seen = Buffer.concat([seen, next.value]);
          const exit = seen.indexOf('"_tag":"Exit"');
          const lineFeed = exit === -1 ? -1 : seen.indexOf(0x0a, exit);
          if (lineFeed === -1) continue;
          controller.enqueue(seen.subarray(0, keepLineFeed ? lineFeed + 1 : lineFeed));
          controller.close();
          duplex.destroy();
          return;
        }
      },
    }),
  };
};

describe("a reply of the local RPC that the connection cuts after the write ran", () => {
  test.each([
    ["before its line feed", false, { _tag: "OutcomeUnknown" }],
    ["after its line feed", true, { autostart: true, updates: true }],
  ])("settles the caller %s with the outcome it can know, and the handler ran once", async (_, keepLineFeed, outcome) => {
    const { target, held, run } = await running(cutAtReply(keepLineFeed));
    await Effect.runPromise(held.release);
    const client = await within(run(connectRpc(target)));
    const settled = await within(run(Effect.match(client["settings set"]({ autostart: true }), { onFailure: (error): unknown => error, onSuccess: (value): unknown => value })));
    expect({ settled, writes: await Effect.runPromise(held.writes) }).toEqual({ settled: outcome, writes: 1 });
  });
});
