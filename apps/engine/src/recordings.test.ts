import { describe, expect, test } from "bun:test";
import { Deferred, Duration, Effect, Exit, Fiber, Result, Scope } from "effect";
import { TestClock } from "effect/testing";
import { type Ended, makeRecordings, type Place, type RecordingRows, type Step } from "./recordings.ts";

type Row = Place & { readonly id: string; readonly begunAt: number; ended?: Ended };

const store = () => {
  const held: Array<Row> = [];
  const rows: RecordingRows<string, never> = {
    begin: (place) => Effect.clockWith((clock) => Effect.sync(() => held.push({ ...place, id: `r-${held.length + 1}`, begunAt: clock.currentTimeMillisUnsafe() })).pipe(Effect.map((count) => `r-${count}`))),
    end: ({ account, scope }, id, ended) =>
      Effect.sync(() => {
        const row = held.find((each) => each.id === id && each.account === account && each.scope === scope && each.ended === undefined);
        if (row !== undefined) row.ended = ended;
      }),
  };
  return { held, rows };
};

const at = (account: string, scope = "claude"): Place => ({ account, isSite: false, profile: account, scope, website: "https://example.com", tasks: ["Read the inbox"] });

const step: Step = { id: "s-1", action: "navigate", at: 7, answer: "navigated" };

const minute = (minutes: number) => TestClock.adjust(Duration.minutes(minutes));

const setUp = Effect.gen(function* () {
  const { held, rows } = store();
  const closed: Array<string> = [];
  const recordings = yield* makeRecordings<string, never>(rows);
  const start = (account: string, scope?: string) => recordings.start(at(account, scope), Effect.as(Effect.addFinalizer(() => Effect.sync(() => closed.push(account))), account));
  const endOf = (id: string) => held.find((row) => row.id === id)?.ended;
  return { held, rows, closed, recordings, start, endOf };
});

const played = <A, E>(work: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(work).pipe(Effect.provide(TestClock.layer())));

const tagOf = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => (Result.isFailure(result) ? result.failure._tag : "answered");

describe("the clock of a recording", () => {
  test("ends it after 5 minutes without a step, with its last step, and answers the next call with the reason", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, start, endOf, closed } = yield* setUp;
        const id = yield* start("a");
        yield* minute(4);
        yield* recordings.within("claude", id, (_, notes) => Effect.sync(() => notes.step(step)));
        yield* minute(4.9);
        const before = endOf(id);
        yield* minute(0.1);
        const next = yield* Effect.flip(recordings.within("claude", id, () => Effect.void));
        return { before, ended: endOf(id), closed, next: next._tag === "RecordingOver" ? next.ended.reason : next._tag };
      }),
    );
    const reason = "The assistant took no step for 5 minutes.";
    expect(seen).toEqual({ before: undefined, ended: { state: "interrupted", cause: "noStep", reason, at: 9 * 60_000, last: step }, closed: ["a"], next: reason });
  });

  test("stands still while a step runs and while the person has the window, and starts anew after both", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, start, endOf } = yield* setUp;
        const id = yield* start("a");
        const running = yield* Effect.forkChild(recordings.within("claude", id, () => Effect.sleep(Duration.minutes(20))));
        yield* minute(20);
        yield* Fiber.join(running);
        const afterStep = endOf(id);
        const person = yield* Deferred.make<void>();
        yield* recordings.waitsFor("claude", id, Deferred.await(person));
        yield* minute(60);
        const beside = endOf(id);
        yield* Deferred.succeed(person, undefined);
        yield* minute(4.9);
        const before = endOf(id);
        yield* minute(0.2);
        return { afterStep, beside, before, state: endOf(id)?.state };
      }),
    );
    expect(seen).toEqual({ afterStep: undefined, beside: undefined, before: undefined, state: "interrupted" });
  });
});

describe("the ends of a recording", () => {
  test("done and not done keep the sentence of the assistant, and say when typed text is gone", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, start, endOf, closed } = yield* setUp;
        const [done, not] = [yield* start("a"), yield* start("b")];
        yield* recordings.within("claude", not, (_, notes) => Effect.sync(() => notes.typed()));
        yield* recordings.end("claude", done);
        yield* recordings.end("claude", not, "The button is missing.");
        return { done: endOf(done), not: endOf(not), closed };
      }),
    );
    expect(seen).toEqual({ done: { state: "done", reason: "Task done.", at: 0 }, not: { state: "notDone", reason: "The button is missing.", at: 0, lost: "Text that was typed and not sent is gone." }, closed: ["a", "b"] });
  });

  test("an end waits for the step that runs, and a step that waits behind it learns of the end", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, start, endOf } = yield* setUp;
        const id = yield* start("a");
        const running = yield* Effect.forkChild(recordings.within("claude", id, (_, notes) => Effect.as(Effect.andThen(Effect.sleep(Duration.seconds(10)), Effect.sync(() => notes.step(step))), "ran")));
        yield* Effect.yieldNow;
        const ending = yield* Effect.forkChild(recordings.end("claude", id));
        yield* Effect.yieldNow;
        const late = yield* Effect.forkChild(Effect.result(recordings.within("claude", id, () => Effect.void)));
        yield* TestClock.adjust(Duration.seconds(9));
        const early = endOf(id);
        yield* TestClock.adjust(Duration.seconds(1));
        return { early, ran: yield* Fiber.join(running), last: (yield* Fiber.join(ending)).last, late: tagOf(yield* Fiber.join(late)) };
      }),
    );
    expect(seen).toEqual({ early: undefined, ran: "ran", last: step, late: "RecordingOver" });
  });

  test("taking it away cuts the step that runs and names who did it, and leaves the recording of another account", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, start, endOf } = yield* setUp;
        const [a, b] = [yield* start("a"), yield* start("b")];
        const running = yield* Effect.forkChild(Effect.result(recordings.within("claude", a, () => Effect.never)));
        yield* Effect.yieldNow;
        yield* recordings.takeAway("accountDeleted", ({ account }) => account === "a");
        return { running: tagOf(yield* Fiber.join(running)), a: endOf(a), b: endOf(b) };
      }),
    );
    expect(seen).toEqual({ running: "RecordingOver", a: { state: "interrupted", cause: "accountDisconnected", reason: "The account was deleted.", at: 0 }, b: undefined });
  });

  test("taking it away while its end waits for the step cuts the step and names who did it", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, start, endOf } = yield* setUp;
        const id = yield* start("a");
        const running = yield* Effect.forkChild(Effect.result(recordings.within("claude", id, () => Effect.never)));
        yield* Effect.yieldNow;
        const ending = yield* Effect.forkChild(recordings.end("claude", id));
        yield* Effect.yieldNow;
        const waits = endOf(id);
        yield* recordings.takeAway("recordingOff", ({ scope }) => scope === "claude");
        return { waits, running: tagOf(yield* Fiber.join(running)), told: (yield* Fiber.join(ending)).reason, stored: endOf(id)?.reason };
      }),
    );
    const reason = "Recording was turned off for this assistant.";
    expect(seen).toEqual({ waits: undefined, running: "RecordingOver", told: reason, stored: reason });
  });

  test("taking it away waits for no other recording that is starting", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, start, endOf } = yield* setUp;
        const id = yield* start("a");
        yield* Effect.forkChild(recordings.start(at("b"), Effect.never));
        yield* Effect.yieldNow;
        yield* Effect.forkChild(recordings.takeAway("accountDeleted", ({ account }) => account === "a"));
        yield* minute(0.1);
        return endOf(id)?.reason;
      }),
    );
    expect(seen).toBe("The account was deleted.");
  });

  test("taking it away reaches a recording that is starting", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, held } = yield* setUp;
        const made = yield* Deferred.make<void>();
        const starting = yield* Effect.forkChild(recordings.start(at("a"), Effect.as(Deferred.await(made), "a")));
        yield* Effect.yieldNow;
        const taking = yield* Effect.forkChild(recordings.takeAway("recordingOff", () => true));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(made, undefined);
        yield* Fiber.join(starting);
        yield* Fiber.join(taking);
        return { open: yield* recordings.open, reason: held[0]?.ended?.reason };
      }),
    );
    expect(seen).toEqual({ open: [], reason: "Recording was turned off for this assistant." });
  });

  test("a stop of the engine closes the tab at once and leaves the end to the next start", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { held, rows } = store();
        const closed: Array<string> = [];
        const engine = yield* Scope.make();
        const recordings = yield* Scope.provide(makeRecordings<string, never>(rows), engine);
        yield* recordings.start(at("a"), Effect.as(Effect.addFinalizer(() => Effect.sync(() => closed.push("a"))), "a"));
        yield* Scope.close(engine, Exit.void);
        return { closed, ended: held[0]?.ended };
      }),
    );
    expect(seen).toEqual({ closed: ["a"], ended: undefined });
  });
});

describe("who may record", () => {
  test("one recording of each account and three on the device, and the refusal names the own open ones with their last step and counts those of other assistants", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, start } = yield* setUp;
        const first = yield* start("a");
        yield* recordings.within("claude", first, (_, notes) => Effect.sync(() => notes.step(step)));
        const same = yield* Effect.flip(start("a"));
        const other = yield* Effect.flip(start("a", "codex"));
        yield* start("b", "codex");
        yield* start("c");
        const fourth = yield* Effect.flip(start("d"));
        yield* recordings.end("claude", first);
        const told = ({ limit, open, others }: typeof same) => ({ limit, open, others });
        return { same: told(same), other: told(other), fourth: { ...told(fourth), open: fourth.open.map(({ account }) => account) }, then: yield* start("d") };
      }),
    );
    expect(seen).toEqual({
      same: { limit: "account", open: [{ account: "a", website: "https://example.com", last: step }], others: 0 },
      other: { limit: "account", open: [], others: 1 },
      fourth: { limit: "device", open: ["a", "c"], others: 1 },
      then: "r-4",
    });
  });

  test("a step that finds its record closed ends the recording after its own answer, and the account is free again", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, start, endOf, closed } = yield* setUp;
        const id = yield* start("a");
        const answer = yield* recordings.within("claude", id, (_, notes) => Effect.sync(() => (notes.closed("closed"), "its own answer")));
        return { answer, ended: endOf(id), closed: [...closed], again: tagOf(yield* Effect.result(start("a"))) };
      }),
    );
    expect(seen).toMatchObject({ answer: "its own answer", ended: { state: "interrupted", cause: "closed", reason: "OwnMCP closed its record of this recording." }, closed: ["a"], again: "answered" });
  });

  test("another assistant and a wrong id reach no recording, neither while it is open nor after its end", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { recordings, start, endOf } = yield* setUp;
        const id = yield* start("a");
        const asked = (scope: string, of: string) => Effect.map(Effect.result(recordings.within(scope, of, () => Effect.void)), tagOf);
        const open = [yield* asked("codex", id), yield* asked("claude", "r-9"), tagOf(yield* Effect.result(recordings.end("codex", id))), yield* asked("claude", id)];
        const untouched = endOf(id);
        yield* recordings.end("claude", id);
        return { open, untouched, after: [yield* asked("codex", id), yield* asked("claude", id)] };
      }),
    );
    expect(seen).toEqual({ open: ["RecordingUnknown", "RecordingUnknown", "RecordingUnknown", "answered"], untouched: undefined, after: ["RecordingUnknown", "RecordingOver"] });
  });
});
