import { describe, expect, test } from "bun:test";
import type { Principal } from "@ownmcp.dev/contracts/grant";
import { Deferred, Effect, Fiber } from "effect";
import { type AuthorityGate, type Line, makeGate } from "./gate.ts";

const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, { discard: true });

const work: Principal = { entry: "stdio", profile: "work" };

const lane = (gate: AuthorityGate, log: Array<string>) =>
  Effect.fnUntraced(function* (label: string, side: "holding" | "changing") {
    const release = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      gate[side](work)(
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

  test("GT7: no line is left once 1,000 principals held it and changed once, some of them interrupted while they held it or waited", async () => {
    const lines = new Map<string, Line>();
    const gate = makeGate(lines);
    const principals = Array.from({ length: 1000 }, (_, index): Principal => ({ entry: "stdio", profile: `p-${index}` }));
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const entered = { change: 0, late: 0 };
        const counted = (label: keyof typeof entered) => Effect.sync(() => void (entered[label] += 1));
        const held = yield* Effect.forEach(principals, (principal) =>
          Effect.forEach([gate.holding(principal)(Deferred.await(release)), gate.changing(principal)(counted("change")), gate.holding(principal)(counted("late"))], (side) => Effect.forkChild(side, { startImmediately: true })),
        );
        const during = lines.size;
        yield* Effect.forEach(held, (fibers, index) => {
          const interrupted = fibers[index % 4];
          return interrupted === undefined ? Effect.void : Fiber.interrupt(interrupted);
        });
        yield* Deferred.succeed(release, undefined);
        yield* Effect.forEach(held.flat(), Fiber.await);
        return { during, entered, left: lines.size };
      }),
    );
    expect(seen).toEqual({ during: 1000, entered: { change: 750, late: 750 }, left: 0 });
  });

  test("GT8: an exclusive request waits for the shared holder also when an earlier exclusive request was interrupted while it waited", async () => {
    const seen = await run((enter, log) =>
      Effect.gen(function* () {
        const holder = yield* enter("holder", "holding");
        const left = yield* enter("change-1", "changing");
        yield* settle;
        yield* Fiber.interrupt(left.fiber);
        const change = yield* enter("change-2", "changing");
        yield* settle;
        const whileHeld = [...log];
        yield* holder.release;
        yield* change.release;
        return { whileHeld, all: log };
      }),
    );
    expect(seen).toEqual({ whileHeld: ["holder in"], all: ["holder in", "holder out", "change-2 in", "change-2 out"] });
  });
});
