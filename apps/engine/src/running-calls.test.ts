import { describe, expect, test } from "bun:test";
import { type ExecutorFailure, type PageExecutor, SessionUnavailable, type SessionRequest } from "@ownmcp.dev/core/executor";
import { Admitted } from "@ownmcp.dev/core/journal";
import type { NotSent, Presses, PressVisit } from "@ownmcp.dev/core/page-press";
import { Clock, Duration, Effect, Exit, Fiber, Latch, Option, Scope } from "effect";
import { TestClock } from "effect/testing";
import { departures, runningCalls } from "./running-calls.ts";

const request: SessionRequest = { account: "a", operation: "sendMessage", method: "POST", url: "/send" };

const reply = { status: 200, headers: {}, body: "" };

const visit: PressVisit = { account: "a", operation: "archive", url: "/jobs", press: { origin: "", path: "/jobs", language: "en", effect: "write", class: "changes", weight: 1, route: "page", input: {}, open: [{ select: "button" }] }, startBy: 0, notAfter: 0 };

const executor: PageExecutor = {
  name: "desktop",
  prepare: () => Effect.void,
  read: () => Effect.succeed(reply),
  write: () => Effect.succeed(reply),
  visits: () => Effect.die(new Error("These calls open no page.")),
  presses: () => Effect.die(new Error("These calls press nothing.")),
};

const settled = Effect.replicateEffect(Effect.yieldNow, 20, { discard: true });

const timed = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(Effect.provide(work, TestClock.layer()));

const tagOf = <A>(work: Effect.Effect<A, ExecutorFailure | NotSent>) => Effect.match(work, { onFailure: ({ _tag }) => _tag, onSuccess: () => "answered" });

const world = Effect.gen(function* () {
  const calls = runningCalls();
  const enter = Effect.gen(function* () {
    const scope = yield* Scope.make();
    const call = yield* Scope.provide(calls.entered(() => true), scope);
    if (call === undefined) return yield* Effect.die(new Error("The call was not admitted."));
    const lent = calls.lent(call, executor, new SessionUnavailable({ account: "a" }));
    return {
      prepares: tagOf(lent.prepare(request)),
      reads: tagOf(lent.read(request)),
      writes: tagOf(Effect.provideService(lent.write(request), Admitted, { claim: "claim", account: "a" })),
      ends: Scope.close(scope, Exit.void),
    };
  });
  const leaving = (within: Duration.Duration) =>
    Effect.map(Effect.forkChild(calls.left(within)), (fiber) => Effect.andThen(settled, Effect.sync(() => fiber.pollUnsafe() !== undefined)));
  return { calls, enter, leaving };
});

test("an executor keeps its name while a call borrows it", () => {
  const lent = runningCalls().lent({ sends: false }, executor, new SessionUnavailable({ account: "a" }));
  expect(lent.name).toBe("desktop");
});

describe("the calls of a Chrome that has to go", () => {
  test("hold it until the last one ends, also between two of its requests", async () => {
    const observed = await timed(
      Effect.gen(function* () {
        const { enter, leaving } = yield* world;
        const [first, second] = [yield* enter, yield* enter];
        const gone = yield* leaving(Duration.minutes(1));
        const seen = [yield* gone];
        yield* first.reads;
        yield* first.ends;
        seen.push(yield* gone);
        yield* second.reads;
        seen.push(yield* gone);
        yield* second.ends;
        return [...seen, yield* gone];
      }),
    );
    expect(observed).toEqual([false, false, false, true]);
  });

  test("hold it past the limit while a prepared write waits for its send, and a write without a preparation is refused from the limit on", async () => {
    const observed = await timed(
      Effect.gen(function* () {
        const { enter, leaving } = yield* world;
        const [prepared, late] = [yield* enter, yield* enter];
        yield* prepared.prepares;
        const gone = yield* leaving(Duration.minutes(1));
        yield* settled;
        yield* TestClock.adjust("59 seconds");
        const before = yield* gone;
        yield* TestClock.adjust("2 seconds");
        const seen = { before, after: yield* gone, late: yield* late.prepares, sent: yield* prepared.writes };
        return { ...seen, gone: yield* gone };
      }),
    );
    expect(observed).toEqual({ before: false, after: false, late: "SessionUnavailable", sent: "answered", gone: true });
  });

  test("hold it past the limit for a prepared write that ends without a send", async () => {
    const observed = await timed(
      Effect.gen(function* () {
        const { enter, leaving } = yield* world;
        const prepared = yield* enter;
        yield* prepared.prepares;
        const gone = yield* leaving(Duration.minutes(1));
        yield* settled;
        yield* TestClock.adjust("2 minutes");
        const during = yield* gone;
        yield* prepared.ends;
        return [during, yield* gone];
      }),
    );
    expect(observed).toEqual([false, true]);
  });

  test("hold it no longer once it has ended for another reason, a prepared write included", async () => {
    const observed = await timed(
      Effect.gen(function* () {
        const { calls, enter, leaving } = yield* world;
        yield* (yield* enter).prepares;
        const gone = yield* leaving(Duration.minutes(1));
        const before = yield* gone;
        yield* calls.over;
        return [before, yield* gone];
      }),
    );
    expect(observed).toEqual([false, true]);
  });
});

test.each([
  ["hold", "once its button is handed over", "after", { during: false, press: "answered" }],
  ["do not hold", "before that, and the press is refused", "before", { during: true, press: "SessionUnavailable" }],
] as const)("the calls of a Chrome that has to go %s it past the limit for a press, %s", async (_holds, _when, waits, expected) => {
  const observed = await timed(
    Effect.gen(function* () {
      const calls = runningCalls();
      const page = yield* Latch.make();
      const scope = yield* Scope.make();
      const call = yield* Scope.provide(calls.entered(() => true), scope);
      if (call === undefined) return yield* Effect.die(new Error("The call was not admitted."));
      const shown = (when: "after" | "before") => (when === waits ? page.await : Effect.void);
      const presses: Presses = (_visit, handOver) => Effect.as(Effect.andThen(shown("before"), Effect.andThen(handOver<never>(() => Effect.succeed({})), shown("after"))), { kind: "did", did: { state: "done" } });
      const lent = calls.lent(call, { ...executor, presses }, new SessionUnavailable({ account: "a" }));
      const pressing = yield* Effect.forkChild(tagOf(lent.presses(visit, (submit) => submit(0))));
      const leaving = yield* Effect.forkChild(calls.left(Duration.minutes(1)));
      yield* settled;
      yield* TestClock.adjust("2 minutes");
      yield* settled;
      const during = leaving.pollUnsafe() !== undefined;
      yield* page.open;
      const press = yield* Fiber.join(pressing);
      yield* Fiber.join(leaving);
      return { during, press };
    }),
  );
  expect(observed).toEqual(expected);
});

test("a call that waits for the next Chrome goes on when the old one has left, and gives up after 75 seconds", async () => {
  const observed = await timed(
    Effect.gen(function* () {
      const leaving = departures();
      const left = leaving.begun("a");
      const early = yield* Effect.forkChild(leaving.over("a", 0));
      yield* settled;
      yield* TestClock.adjust("74 seconds");
      const waits = early.pollUnsafe() === undefined;
      yield* TestClock.adjust("2 seconds");
      const gaveUp = yield* Fiber.join(early);
      const late = yield* Effect.forkChild(leaving.over("a", yield* Clock.currentTimeMillis));
      yield* settled;
      yield* left;
      return { waits, gaveUp, late: yield* Fiber.join(late), other: yield* leaving.over("b", 0), after: Option.isSome(yield* Effect.timeoutOption(leaving.over("a", 0), "1 second")) };
    }),
  );
  expect(observed).toEqual({ waits: true, gaveUp: false, late: true, other: true, after: true });
});

test("a call that waits for one Chrome after the other gives up 75 seconds after it began", async () => {
  const observed = await timed(
    Effect.gen(function* () {
      const leaving = departures();
      const since = yield* Clock.currentTimeMillis;
      const first = leaving.begun("a");
      const waiting = yield* Effect.forkChild(Effect.andThen(leaving.over("a", since), Effect.andThen(Effect.yieldNow, leaving.over("a", since))));
      yield* settled;
      yield* TestClock.adjust("60 seconds");
      yield* first;
      const second = leaving.begun("a");
      yield* settled;
      yield* TestClock.adjust("14 seconds");
      const waits = waiting.pollUnsafe() === undefined;
      yield* TestClock.adjust("2 seconds");
      const over = yield* Fiber.join(waiting);
      yield* second;
      return { waits, over };
    }),
  );
  expect(observed).toEqual({ waits: true, over: false });
});
