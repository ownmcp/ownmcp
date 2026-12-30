import { describe, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { ShellControl, supervisorChannelOver } from "./supervised.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const effectPing = '{"jsonrpc":"2.0","method":"@effect/rpc/Ping"}';
const effectPong = '{"jsonrpc":"2.0","method":"@effect/rpc/Pong"}';

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

const settle = Effect.promise(async () => {
  for (let step = 0; step < 20; step += 1) await turn();
});

const announcement = "ready /run/engine.sock";

const silentSide = Effect.gen(function* () {
  const feed = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const input = new ReadableStream<Uint8Array>({ start: (controller) => feed.resolve(controller) });
  const written: string[] = [];
  const { channel, shell } = yield* supervisorChannelOver({ input: () => input, output: async (bytes) => void written.push(typeof bytes === "string" ? bytes : decoder.decode(bytes)) });
  const controller = yield* Effect.promise(() => feed.promise);
  const lines = () => written.join("").split("\n").filter((line) => line !== "");
  const request = () => lines().map((line) => (line.startsWith("{") ? (JSON.parse(line) as { readonly id?: unknown }) : {})).find((frame) => frame.id !== undefined);
  return {
    channel,
    shell,
    lines,
    request,
    send: (text: string) => Effect.andThen(Effect.sync(() => controller.enqueue(encoder.encode(text))), settle),
    end: Effect.andThen(Effect.sync(() => controller.close()), settle),
  };
});

const shellSide = Effect.tap(silentSide, ({ channel }) => channel.announce("/run/engine.sock"));

const outcome = <A, E>(effect: Effect.Effect<A, E>) => Effect.match(effect, { onFailure: (error): unknown => error, onSuccess: (value): unknown => value });

describe("the control frames of the supervisor channel", () => {
  test("answer the shell's plain ping with a plain pong and ping the shell with Effect's JSON-RPC ping", async () => {
    const lines = await Effect.gen(function* () {
      const side = yield* shellSide;
      yield* side.send("ping\n");
      yield* TestClock.adjust("5 seconds");
      yield* settle;
      return side.lines();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(lines).toEqual([announcement, "pong", effectPing]);
  });

  test.each([
    ["keeps a later call when the shell answers each Effect ping with Effect's pong", true],
    ["keeps a later call when the shell leaves Effect's pings unanswered", false],
  ])("%s", async (_, answering) => {
    const result = await Effect.gen(function* () {
      const side = yield* shellSide;
      for (const _ of [1, 2, 3]) {
        yield* TestClock.adjust("5 seconds");
        yield* settle;
        if (answering) yield* side.send(`${effectPong}\n`);
      }
      const call = yield* Effect.forkChild(outcome(side.shell.autostart));
      yield* settle;
      const request = side.request();
      if (request !== undefined) yield* side.send(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { enabled: true } })}\n`);
      return { answer: yield* Fiber.join(call), pings: side.lines().filter((line) => line === effectPing).length, plainPongs: side.lines().filter((line) => line === "pong").length };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(result).toEqual({ answer: true, pings: 3, plainPongs: 0 });
  });

  test.each([
    ["6 s", 6],
    ["2 minutes", 120],
  ])("a pong %s late leaves the running write its result and the engine running", async (_, late) => {
    const seen = await Effect.gen(function* () {
      const side = yield* shellSide;
      let ended = false;
      yield* Effect.forkChild(Effect.andThen(side.channel.ended, Effect.sync(() => void (ended = true))));
      yield* TestClock.adjust("5 seconds");
      yield* settle;
      const write = yield* Effect.forkChild(outcome(side.shell.setAutostart(true)));
      yield* settle;
      for (let second = 0; second < late; second += 1) {
        yield* TestClock.adjust("1 second");
        yield* settle;
      }
      yield* side.send(`${effectPong}\n${JSON.stringify({ jsonrpc: "2.0", id: side.request()?.id, result: { enabled: true } })}\n`);
      return { written: yield* Fiber.join(write), ended };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(seen).toEqual({ written: true, ended: false });
  });
});

test.each(["autostart", "registry", "refreshRegistry"] as const)("the shell reads the endpoint of the engine before a request for %s that came first", async (method) => {
  const seen = await Effect.gen(function* () {
    const side = yield* silentSide;
    const request: Effect.Effect<unknown, unknown> = side.shell[method];
    yield* Effect.forkChild(outcome(request));
    yield* settle;
    const early = side.lines();
    yield* side.channel.announce("/run/engine.sock");
    yield* settle;
    return { early, first: side.lines()[0], asks: side.request() !== undefined };
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
  expect(seen).toEqual({ early: [], first: announcement, asks: true });
});

test("a shell that leaves the message of a busy engine unanswered loses it after 5 seconds", async () => {
  const seen = await Effect.gen(function* () {
    const side = yield* shellSide;
    let answer: unknown;
    yield* Effect.forkChild(Effect.tap(outcome(side.shell.busy(true)), (given) => Effect.sync(() => void (answer = given))));
    yield* settle;
    const request = side.request();
    yield* TestClock.adjust("4900 millis");
    yield* settle;
    const early = answer;
    yield* TestClock.adjust("100 millis");
    yield* settle;
    return { request, early, answer };
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
  expect(seen).toEqual({ request: expect.objectContaining({ method: "engine.busy", params: { busy: true } }), early: undefined, answer: { _tag: "OutcomeUnknown" } });
});

describe("a reply of the shell that the end of its output cuts", () => {
  test.each([
    ["before its line feed", "", { _tag: "OutcomeUnknown" }],
    ["after its line feed", "\n", true],
  ])("settles the write %s with the outcome the engine can know", async (_, lineFeed, expected) => {
    const answer = await Effect.gen(function* () {
      const side = yield* shellSide;
      const call = yield* Effect.forkChild(outcome(side.shell.setAutostart(true)));
      yield* settle;
      yield* side.send(`${JSON.stringify({ jsonrpc: "2.0", id: side.request()?.id, result: { enabled: true } })}${lineFeed}`);
      yield* side.end;
      return yield* Fiber.join(call);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(answer).toEqual(expected);
  });
});

describe("the first sign-in of an assistant", () => {
  const arrival = { assistant: "abcdefghijklmnopqrstuv", link: "ownmcp://assistants/abcdefghijklmnopqrstuv", title: "A new assistant signed in", text: "“Claude” can use all your accounts. Not you? Open this to remove it." };

  test.each([
    ["an answer", { taken: true }, undefined],
    ["an answer that the engine cannot read", { taken: "yes" }, { _tag: "OutcomeUnknown" }],
  ])("goes to the shell in one request, with %s", async (_, result, expected) => {
    const seen = await Effect.gen(function* () {
      const side = yield* shellSide;
      const answers: unknown[] = [];
      yield* Effect.forkChild(Effect.map(outcome(side.shell.arrived(arrival)), (answer) => void answers.push(answer)));
      yield* settle;
      yield* side.send(`${JSON.stringify({ jsonrpc: "2.0", id: side.request()?.id, result })}\n`);
      yield* TestClock.adjust("1 minute");
      yield* settle;
      return { answers, asked: side.lines().filter((line) => line.includes('"assistant.arrived"')).map((line) => (JSON.parse(line) as { readonly params: unknown }).params) };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(seen).toEqual({ asked: [arrival], answers: [expected] });
  });
});

describe("a folder for the file manager", () => {
  const folder = "/Users/a/Files, 100% “new”";

  const settled = (reply: (side: Effect.Success<typeof shellSide>, id: unknown) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      const side = yield* shellSide;
      const call = yield* Effect.forkChild(outcome(side.shell.openFolder(folder)));
      yield* settle;
      const request = side.request();
      yield* reply(side, request?.id);
      return { request, answer: yield* Fiber.join(call) };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);

  test.each([
    [{ result: "opened" }, { result: "opened" }],
    [{ result: "unreachable" }, { result: "unreachable" }],
    [{ result: "failed" }, { result: "failed" }],
    [{ result: "missing" }, { _tag: "OutcomeUnknown" }],
  ])("goes to the shell by its path, which answers %j, and the engine gets %j", async (result, expected) => {
    const { request, answer } = await settled((side, id) => side.send(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`));
    expect(request).toMatchObject({ method: "folder.open", params: { folder } });
    expect(answer).toEqual(expected);
  });

  test("leaves the answer to a later request alone while it does not open", async () => {
    const seen = await Effect.gen(function* () {
      const side = yield* shellSide;
      yield* Effect.forkChild(outcome(side.shell.openFolder(folder)));
      yield* settle;
      const setting = yield* Effect.forkChild(outcome(side.shell.autostart));
      yield* settle;
      const asked = side.lines().map((line) => (line.startsWith("{") ? (JSON.parse(line) as { readonly id?: unknown; readonly method?: string }) : {}));
      yield* side.send(`${JSON.stringify({ jsonrpc: "2.0", id: asked.find(({ method }) => method === "autostart.show")?.id, result: { enabled: true } })}\n`);
      return yield* Fiber.join(setting);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(seen).toBe(true);
  });

  test("is DesktopAppNotRunning without an app", async () => {
    expect(await Effect.runPromise(Effect.flatMap(ShellControl, ({ openFolder }) => outcome(openFolder(folder))))).toEqual({ _tag: "DesktopAppNotRunning" });
  });
});

describe("the registry of the shell", () => {
  const state = { line: 1, running: true, checkedAt: 1_798_070_400_000, failure: "offline", file: { path: "/data/registry/1/1da3.json", sha256: "1da3", length: 41 } };

  const asked = (method: "registry" | "refreshRegistry", reply: (side: Effect.Success<typeof shellSide>) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      const side = yield* shellSide;
      const call = yield* Effect.forkChild(outcome(side.shell[method]));
      yield* settle;
      const request = side.request();
      yield* reply(side);
      return { request, answer: yield* Fiber.join(call) };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);

  test.each([
    ["registry", "registry.show"],
    ["refreshRegistry", "registry.refresh"],
  ] as const)("%s asks %s without parameters and returns the answer", async (method, wire) => {
    const { request, answer } = await asked(method, (side) => side.send(`${JSON.stringify({ jsonrpc: "2.0", id: side.request()?.id, result: state })}\n`));
    expect(request).toMatchObject({ method: wire, params: {} });
    expect(answer).toEqual(state);
  });

  test.each(["registry", "refreshRegistry"] as const)("%s is OutcomeUnknown when the app leaves without an answer", async (method) => {
    expect((await asked(method, (side) => side.end)).answer).toEqual({ _tag: "OutcomeUnknown" });
  });

  test("is DesktopAppNotRunning without an app", async () => {
    const answers = Effect.flatMap(ShellControl, ({ registry, refreshRegistry }) => Effect.all([outcome(registry), outcome(refreshRegistry)]));
    expect(await Effect.runPromise(answers)).toEqual([{ _tag: "DesktopAppNotRunning" }, { _tag: "DesktopAppNotRunning" }]);
  });
});
