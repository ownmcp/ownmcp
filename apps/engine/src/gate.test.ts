import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { type AuthorityGate, makeGate } from "./gate.ts";

const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, { discard: true });

const lane = (gate: AuthorityGate, log: Array<string>) =>
  Effect.fnUntraced(function* (label: string, side: "holding" | "changing") {
    const release = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      gate[side](
        Effect.gen(function* () {
          log.push(`${label} in`);
          yield* Deferred.await(release);
          log.push(`${label} out`);
        }),
      ),
      { startImmediately: true },
    );
    return { fiber, release: Effect.andThen(Deferred.succeed(release, undefined), settle) };
  });

const run = <A>(program: (enter: ReturnType<typeof lane>, log: Array<string>) => Effect.Effect<A>) => {
  const log: Array<string> = [];
  return Effect.runPromise(Effect.scoped(program(lane(makeGate(), log), log)));
};

describe("the authority gate", () => {
  test("GT1: fifty shared requests enter while one shared holder holds", async () => {
    const entered = await run((enter, log) =>
      Effect.gen(function* () {
        yield* enter("first", "holding");
        const rest = yield* Effect.forEach(Array.from({ length: 50 }, (_, index) => `read-${index}`), (label) => enter(label, "holding"));
        yield* settle;
        const inside = log.filter((line) => line.endsWith(" in")).length;
        yield* Effect.forEach(rest, ({ release }) => release, { discard: true });
        return { inside, out: log.includes("first out") };
      }),
    );
    expect(entered).toEqual({ inside: 51, out: false });
  });

  test("GT2: an exclusive request enters after both shared holders released and never while one holds", async () => {
    const log = await run((enter, log) =>
      Effect.gen(function* () {
        const first = yield* enter("shared-1", "holding");
        const second = yield* enter("shared-2", "holding");
        const change = yield* enter("change", "changing");
        yield* settle;
        yield* first.release;
        yield* second.release;
        yield* change.release;
        return log;
      }),
    );
    expect(log).toEqual(["shared-1 in", "shared-2 in", "shared-1 out", "shared-2 out", "change in", "change out"]);
  });

  test("GT3: five shared requests behind a queued exclusive request wait until it entered alone and left", async () => {
    const log = await run((enter, log) =>
      Effect.gen(function* () {
        const holder = yield* enter("holder", "holding");
        const change = yield* enter("change", "changing");
        const late = yield* Effect.forEach(Array.from({ length: 5 }, (_, index) => `late-${index}`), (label) => enter(label, "holding"));
        yield* settle;
        const whileQueued = [...log];
        yield* holder.release;
        const afterHolder = [...log];
        yield* change.release;
        yield* Effect.forEach(late, ({ release }) => release, { discard: true });
        return { whileQueued, afterHolder, entered: log.filter((line) => line.endsWith(" in")) };
      }),
    );
    expect(log).toEqual({
      whileQueued: ["holder in"],
      afterHolder: ["holder in", "holder out", "change in"],
      entered: ["holder in", "change in", "late-0 in", "late-1 in", "late-2 in", "late-3 in", "late-4 in"],
    });
  });

  test("GT4: an interrupted exclusive request leaves the queue, the shared requests behind it enter, and none is left waiting", async () => {
    const seen = await run((enter, log) =>
      Effect.gen(function* () {
        const holder = yield* enter("holder", "holding");
        const change = yield* enter("change", "changing");
        const behind = yield* Effect.forEach(["read-1", "read-2"], (label) => enter(label, "holding"));
        yield* settle;
        yield* Fiber.interrupt(change.fiber);
        yield* settle;
        const afterInterrupt = [...log];
        yield* holder.release;
        yield* Effect.forEach(behind, ({ release }) => release, { discard: true });
        const later = yield* enter("later", "changing");
        yield* settle;
        const laterIn = log.includes("later in");
        yield* later.release;
        return { afterInterrupt, laterIn, done: yield* Effect.forEach([holder, ...behind, later], ({ fiber }) => Effect.map(Fiber.await(fiber), () => true)) };
      }),
    );
    expect(seen).toEqual({ afterInterrupt: ["holder in", "read-1 in", "read-2 in"], laterIn: true, done: [true, true, true, true] });
  });

  test("GT6: two exclusive requests behind a shared holder enter one after the other in arrival order", async () => {
    const log = await run((enter, log) =>
      Effect.gen(function* () {
        const holder = yield* enter("holder", "holding");
        const first = yield* enter("change-1", "changing");
        const second = yield* enter("change-2", "changing");
        yield* settle;
        yield* holder.release;
        const afterHolder = [...log];
        yield* first.release;
        yield* second.release;
        return { afterHolder, all: log };
      }),
    );
    expect(log).toEqual({
      afterHolder: ["holder in", "holder out", "change-1 in"],
      all: ["holder in", "holder out", "change-1 in", "change-1 out", "change-2 in", "change-2 out"],
    });
  });
});
