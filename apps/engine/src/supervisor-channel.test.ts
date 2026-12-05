import { describe, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { supervisorChannelOver } from "./supervised.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const effectPing = '{"jsonrpc":"2.0","method":"@effect/rpc/Ping"}';
const effectPong = '{"jsonrpc":"2.0","method":"@effect/rpc/Pong"}';

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

const settle = Effect.promise(async () => {
  for (let step = 0; step < 20; step += 1) await turn();
});

const shellSide = Effect.gen(function* () {
  const feed = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const input = new ReadableStream<Uint8Array>({ start: (controller) => feed.resolve(controller) });
  const written: string[] = [];
  const { shell } = yield* supervisorChannelOver({ input: () => input, output: async (bytes) => void written.push(typeof bytes === "string" ? bytes : decoder.decode(bytes)) });
  const controller = yield* Effect.promise(() => feed.promise);
  const lines = () => written.join("").split("\n").filter((line) => line !== "");
  const request = () => lines().map((line) => (line.startsWith("{") ? (JSON.parse(line) as { readonly id?: unknown }) : {})).find((frame) => frame.id !== undefined);
  return {
    shell,
    lines,
    request,
    send: (text: string) => Effect.andThen(Effect.sync(() => controller.enqueue(encoder.encode(text))), settle),
    end: Effect.andThen(Effect.sync(() => controller.close()), settle),
  };
});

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
    expect(lines).toEqual(["pong", effectPing]);
  });

  test.each([
    ["keeps a later call when the shell answers each Effect ping with Effect's pong", true, true],
    ["loses a later call with OutcomeUnknown when the shell leaves Effect's pings unanswered", false, { _tag: "OutcomeUnknown" }],
  ])("%s", async (_, answering, expected) => {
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
    expect(result).toEqual({ answer: expected, pings: answering ? 3 : 1, plainPongs: 0 });
  });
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
