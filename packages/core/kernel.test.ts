import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Clock, Deferred, Effect, type Exit, Fiber, Logger, Option, type Schema } from "effect";
import type { Digest } from "effect/crypto";
import { AccountPaused, CallRefused, CommittedUnreadable, type Cooldown, type ExecutorFailure, ReplyLost, Rejected, SessionExecutor, type SessionReply, SessionUnavailable, TargetMismatch, Throttled } from "./executor.ts";
import { Admitted, type Journal } from "./journal.ts";
import { ceilings, layerDispatch, type SendFailure } from "./kernel.ts";
import type { Zones } from "./schedule.ts";
import { fencedBy, fixture, granted, requestOf, session } from "./test/dispatch.ts";
import { advance, budgetOf, runAt, start, withJournal } from "./test/journal-store.ts";
import { ok } from "./test/origin.ts";
import { account, type Answers, created, creating, failures, invented, makeSite, operationOf, provider, reading, type Send, sessionOf, type Shape, steps, type Write } from "./test/provider.ts";

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-kernel-test-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

interface Stage {
  readonly site: ReturnType<typeof makeSite>;
  readonly journal: Journal;
  readonly pause: Effect.Effect<void>;
  readonly resume: Effect.Effect<void>;
  readonly reached: Deferred.Deferred<void>;
  readonly over: Deferred.Deferred<void>;
}

interface Attempt {
  readonly write: (stage: Stage) => Write;
  readonly answers?: (stage: Stage) => Answers;
  readonly shape?: Shape;
  readonly meanwhile?: (stage: Stage) => Effect.Effect<void>;
}

const repeats = ["without an intent id", "with the same intent id", "after a recovery"] as const;
type Repeat = (typeof repeats)[number];

const attemptOf = (journal: Journal) =>
  Effect.gen(function* () {
    const [claim] = yield* Effect.orDie(journal.claims);
    return Option.getOrUndefined(yield* Effect.orDie(journal.attemptOf(claim?.id ?? "")));
  });

const run = <A, E>(program: Effect.Effect<A, E, Digest.Digest | Zones>) => runAt(Effect.provide(program, layerDispatch));
const quietly = <A, E>(program: Effect.Effect<A, E, Digest.Digest | Zones>) => run(Effect.provide(program, Logger.layer([])));

const tried = ({ write, answers = () => ({}), shape, meanwhile = () => Effect.void }: Attempt, repeat: Repeat) =>
  scratch((file) => {
    const input: Schema.JsonObject = repeat === "with the same intent id" ? { text: "hello", intentId: "intent-1" } : { text: "hello" };
    const site = makeSite();
    const again = (journal: Journal) =>
      Effect.gen(function* () {
        site.answer({});
        yield* advance(60_000);
        const call = yield* sessionOf(journal, site.executor, () => operationOf(provider()));
        const answer = yield* call(input);
        return { answer: "value" in answer && answer.value !== null && typeof answer.value === "object" && "duplicateOf" in answer.value ? "receipt" : answer, creates: site.count(steps.create), changes: site.changes() };
      });
    const first = (journal: Journal) =>
      Effect.gen(function* () {
        let paused = false;
        const stage: Stage = { site, journal, pause: Effect.sync(() => void (paused = true)), resume: Effect.sync(() => void (paused = false)), reached: yield* Deferred.make<void>(), over: yield* Deferred.make<void>() };
        site.answer(answers(stage));
        const answer = yield* Effect.scoped(
          Effect.gen(function* () {
            const call = yield* sessionOf(journal, site.executor, () => operationOf(write(stage), shape), {
              ...session,
              whileOpen: (work) => Effect.andThen(Effect.suspend(() => (paused ? Effect.fail(new AccountPaused({ account })) : Effect.void)), work),
            });
            const running = yield* Effect.forkChild(call(input));
            yield* meanwhile(stage);
            const ended = yield* Fiber.join(running);
            yield* Deferred.succeed(stage.over, undefined);
            yield* Effect.repeat(Effect.yieldNow, { times: 50 });
            return ended;
          }),
        );
        return { answer, attempt: yield* attemptOf(journal), creates: site.count(steps.create), changes: site.changes() };
      });
    return quietly(
      repeat === "after a recovery"
        ? Effect.gen(function* () {
            const before = yield* withJournal(file, first, { generation: "fresh" });
            return { ...before, again: yield* withJournal(file, (journal) => Effect.andThen(Effect.orDie(journal.recover), Effect.scoped(again(journal)))) };
          })
        : withJournal(file, (journal) => Effect.gen(function* () {
            const before = yield* first(journal);
            return { ...before, again: yield* Effect.scoped(again(journal)) };
          }), { generation: "fresh" }),
    );
  });

const unknown = { error: "OutcomeUnknown" };
const refused = { error: "AttemptRejected" };
const sent = { value: created };

const unknownOnce = async (attempt: Attempt) => {
  const observed = await Promise.all(repeats.map((repeat) => tried(attempt, repeat)));
  expect<unknown>(observed).toEqual(repeats.map(() => ({ answer: unknown, attempt: { state: "maybe_committed", retry: "check_first" }, creates: 1, changes: 1, again: { answer: unknown, creates: 1, changes: 1 } })));
};

const neverLeft = async (attempt: Attempt, answer: { readonly error: string } = refused) => {
  const observed = await Promise.all(repeats.map((repeat) => tried(attempt, repeat)));
  expect<unknown>(observed).toEqual(repeats.map(() => ({ answer, attempt: { state: "rejected", retry: "as_is" }, creates: 0, changes: 0, again: { answer: sent, creates: 1, changes: 1 } })));
};

const operation = steps.create;
const lost = Effect.fail(new ReplyLost({ operation }));
const unavailable = new SessionUnavailable({ account });
const denied = new Rejected({ operation, error: "RequestDenied" });
const toUnavailable = Effect.mapError(() => unavailable);
const until = start + 30_000;
const kinds = failures(until);
const named = kinds.map((failure) => ["zeroEffect" in failure ? `${failure._tag} with zeroEffect ${failure.zeroEffect}` : "ceiling" in failure ? `${failure._tag} of ${failure.ceiling}` : failure._tag, failure] as const);

const hanging = ({ reached }: Stage) => ({ [steps.create]: { reply: Effect.andThen(Deferred.succeed(reached, undefined), Effect.never) } });
const passing = (millis: number) => ({ reached }: Stage) => Effect.andThen(Deferred.await(reached), advance(millis));

describe("a write that has left", () => {
  test("is never sent again once its reply is lost", () => unknownOnce({ write: () => provider(), answers: () => ({ [operation]: { reply: lost } }) }));

  test.each([
    ["inside the send", provider({ send: Effect.catch(creating, () => Effect.succeed({ text: "invented" })) })],
    ["after the send", ((content, handoff) => Effect.catch(provider()(content, handoff), () => invented)) satisfies Write],
  ])("stays unknown when its reply is lost and the provider returns a value %s", (_, write) => unknownOnce({ write: () => write, answers: () => ({ [operation]: { reply: lost } }) }));

  test("is rejected when the site proves that nothing happened and the provider returns a value", async () => {
    const proof = new Throttled({ operation, until, untilOrigin: "provider", zeroEffect: true });
    const observed = await tried({ write: () => provider({ send: Effect.catch(creating, () => Effect.succeed({ text: "invented" })) }), answers: () => ({ [operation]: { reply: Effect.fail(proof), unchanged: true } }) }, "without an intent id");
    expect<unknown>(observed).toEqual({ answer: { error: "Cooldown" }, attempt: { state: "rejected", retry: "never" }, creates: 1, changes: 0, again: { answer: sent, creates: 2, changes: 1 } });
  });

  test("is judged by the decoding of the site's reply, as the site has the last word", async () => {
    const decoding = Effect.flatMap(creating, () => Effect.fail(denied));
    const observed = await tried({ write: () => provider({ send: decoding }), answers: () => ({ [operation]: { reply: Effect.succeed(ok(JSON.stringify("no"))), unchanged: true } }) }, "without an intent id");
    expect<unknown>(observed).toEqual({ answer: { error: "RequestDenied" }, attempt: { state: "rejected", retry: "never" }, creates: 1, changes: 0, again: { answer: sent, creates: 2, changes: 1 } });
  });

  test("is never sent again when a later step inside the send fails with a kind that means stopped before the site", () => unknownOnce({ write: () => provider({ send: Effect.andThen(creating, Effect.fail(unavailable)) }) }));

  test.each(named)("is never sent again when the poll after it ends with %s", (_, failure) => unknownOnce({ write: () => provider({ after: Effect.fail(failure) }) }));

  test("is never sent again when a step after the send fails with a refusal", () => unknownOnce({ write: () => provider({ after: Effect.fail(denied) }) }));

  test("is never sent again when the reply to the poll is lost on the site", () => unknownOnce({ write: () => provider(), answers: () => ({ [steps.poll]: { reply: lost } }) }));

  const pausedRead = (stage: Stage) => Effect.andThen(creating, Effect.andThen(stage.pause, reading(steps.poll)));

  test("is never sent again when a read after it in the same send meets a paused account", async () => {
    await unknownOnce({ write: (stage) => provider({ send: pausedRead(stage) }) });
    await unknownOnce({ write: (stage) => provider({ send: Effect.mapError(pausedRead(stage), () => denied) }) });
  });

  test("keeps the site from a read after it in the same send", async () => {
    const { site, answer } = await scratch((file) =>
      run(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const site = makeSite();
              const call = yield* sessionOf(journal, site.executor, () => operationOf(provider({ send: Effect.andThen(creating, reading(steps.poll)), after: Effect.void })));
              return { answer: yield* call({ text: "hello" }), site };
            }),
          { generation: "fresh" },
        ),
      ),
    );
    expect<unknown>({ answer, reads: site.count(steps.poll), creates: site.count(operation) }).toEqual({ answer: unknown, reads: 0, creates: 1 });
  });

  test("stays unknown when the provider catches the refusal of a later read and returns the value", () => unknownOnce({ write: () => provider({ send: Effect.tap(creating, () => Effect.ignore(reading(steps.poll))) }) }));

  test.each([
    ["a kind that means stopped before the site", toUnavailable(Effect.flatMap(Effect.timeoutOption(creating, 1_000), Effect.fromOption))],
    ["a value", Effect.as(Effect.timeoutOption(creating, 1_000), { text: "invented" })],
  ] satisfies ReadonlyArray<readonly [string, Send]>)("stays unknown when the provider's own time limit cuts it off and ends with %s", (_, send) => unknownOnce({ write: () => provider({ send }), answers: hanging, meanwhile: passing(1_000) }));

  test("stays unknown when the deadline of the region passes and the provider names another failure", () =>
    unknownOnce({ write: () => (content, handoff) => toUnavailable(provider({ send: toUnavailable(creating) })(content, handoff)), answers: hanging, meanwhile: passing(ceilings.timeMs + 1) }));

  test("stays unknown when a refused read beside it interrupts it", () =>
    unknownOnce({ write: ({ reached }) => provider({ send: toUnavailable(Effect.raceFirst(creating, Effect.andThen(Deferred.await(reached), Effect.as(reading(steps.poll), created)))) }), answers: hanging }));

  test("stays unknown when it ends with a defect that the provider turns into a refusal", () =>
    unknownOnce({ write: () => provider({ send: Effect.catchDefect(creating, () => Effect.fail(denied)) }), answers: () => ({ [operation]: { reply: Effect.die(new Error("The site broke.")) } }) }));

  test("stays unknown when its reply is over the ceiling and the provider names a refusal", () =>
    unknownOnce({ write: () => provider({ send: Effect.mapError(creating, () => denied) }), answers: () => ({ [operation]: { reply: Effect.succeed(ok("x".repeat(ceilings.bodyBytes + 1))) } }) }));

  test("is committed with the value of the send, and a repeat sends nothing", async () => {
    const observed = await Promise.all(repeats.map((repeat) => tried({ write: () => provider() }, repeat)));
    const committed = { answer: sent, attempt: { state: "committed", value: created }, creates: 1, changes: 1, again: { answer: "receipt", creates: 1, changes: 1 } };
    expect<unknown>(observed).toMatchObject([committed, committed, committed]);
  });

  test("is committed with the value of the send when the provider returns another one", async () => {
    const observed = await tried({ write: () => (content, handoff) => Effect.andThen(provider()(content, handoff), invented) }, "without an intent id");
    expect<unknown>(observed).toMatchObject({ answer: sent, attempt: { state: "committed", value: created } });
  });

  test("leaves alone when the provider hands over a second send", async () => {
    const twice: Write = (content, handoff) => Effect.andThen(provider({ after: Effect.void })(content, handoff), handoff(creating));
    await unknownOnce({ write: () => twice, shape: { attempts: 2 } });
  });

  test("leaves the wait that a later step was asked for on the account", async () => {
    const answers = await scratch((file) =>
      run(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const asked = new Throttled({ operation: steps.poll, until, untilOrigin: "provider", zeroEffect: false });
              const call = yield* sessionOf(journal, makeSite().executor, () => operationOf(provider({ after: Effect.fail(asked) })));
              return [yield* call({ text: "hello" }), yield* call({ text: "another" })];
            }),
          { generation: "fresh" },
        ),
      ),
    );
    expect<unknown>(answers).toEqual([unknown, { error: "Cooldown" }]);
  });

  test("leaves alone when the provider keeps the handle of the send and writes through it afterwards", async () => {
    const keeping: Write = (content, handoff) => {
      let kept: Effect.Effect<unknown> = Effect.void;
      const send = Effect.gen(function* () {
        const context = yield* Effect.context<Admitted | SessionExecutor>();
        kept = Effect.ignore(Effect.provideContext(creating, context));
        return yield* creating;
      });
      return Effect.gen(function* () {
        const gate = yield* SessionExecutor;
        const value = yield* provider({ send })(content, handoff);
        yield* kept;
        yield* Effect.ignore(Effect.provideService(gate.write(requestOf(operation, "POST")({})), Admitted, { claim: "forged", account }));
        return value;
      });
    };
    const observed = await tried({ write: () => keeping, shape: { attempts: 2 } }, "without an intent id");
    expect<unknown>(observed).toMatchObject({ answer: sent, creates: 1, again: { answer: "receipt", creates: 1 } });
  });

  test("leaves alone when the send writes twice", async () => {
    await unknownOnce({ write: () => provider({ send: Effect.andThen(creating, creating) }), shape: { attempts: 2 } });
    await unknownOnce({ write: () => provider({ send: Effect.tap(creating, () => Effect.ignore(creating)) }), shape: { attempts: 2 } });
  });

  test("carries the deadline of its region, and the reads around it carry none", async () => {
    const deadlines = await scratch((file) =>
      run(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const site = makeSite();
              const call = yield* sessionOf(journal, site.executor, () => operationOf(provider()));
              yield* advance(5_000);
              yield* call({ text: "hello" });
              return site.deadlines();
            }),
          { generation: "fresh" },
        ),
      ),
    );
    expect(deadlines).toEqual([
      [steps.lookup, undefined],
      [operation, start + 5_000 + ceilings.timeMs],
      [steps.poll, undefined],
    ]);
  });

  test("is charged in full when its reply is lost", async () => {
    const spent = await scratch((file) =>
      run(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const site = makeSite();
              site.answer({ [operation]: { reply: lost } });
              const call = yield* sessionOf(journal, site.executor, () => operationOf(provider(), { attempts: 2 }));
              yield* call({ text: "hello" });
              const { route, day } = yield* Effect.orDie(journal.balances(account, budgetOf(), { class: "message", route: "send" }));
              return { route: route.spent, day: day.spent };
            }),
          { generation: "fresh" },
        ),
      ),
    );
    expect(spent).toEqual({ route: 3, day: 3 });
  });
});

describe("a write that has not left", () => {
  test("may be sent by a repeat when the send reads first", async () => {
    await neverLeft({ write: () => provider({ send: Effect.andThen(reading(steps.poll), creating) }) });
    await neverLeft({ write: () => provider({ send: Effect.andThen(Effect.ignore(reading(steps.poll)), creating) }) });
    await neverLeft({ write: () => provider({ send: Effect.catch(Effect.andThen(Effect.ignore(reading(steps.poll)), creating), () => Effect.succeed({ text: "invented" })) }) });
  });

  test("may be sent by a repeat when the send makes no call, and the log names the operation", async () => {
    const logged: string[] = [];
    await scratch((file) =>
      run(
        withJournal(file, (journal) => Effect.flatMap(sessionOf(journal, makeSite().executor, () => operationOf(provider({ send: Effect.succeed(created) }))), (call) => call({ text: "hello" })), { generation: "fresh" }).pipe(
          Effect.provide(Logger.layer([Logger.make(({ logLevel, message }) => void logged.push(`${logLevel} ${JSON.stringify(message)}`))])),
        ),
      ),
    );
    expect(logged).toEqual([expect.stringMatching(/^Warn .*message\.create/)]);
    await neverLeft({ write: () => provider({ send: Effect.succeed(created) }) });
    await neverLeft({ write: () => provider({ send: Effect.fail(denied) }) });
  });

  test("may be sent by a repeat when the send reads or prepares through the handle of the preparation", async () => {
    const outside = (use: (gate: SessionExecutor["Service"]) => Effect.Effect<unknown, SendFailure>): Write => (content, handoff) =>
      Effect.flatMap(SessionExecutor, (gate) => provider({ send: Effect.andThen(Effect.ignore(use(gate)), creating) })(content, handoff));
    await neverLeft({ write: () => outside((gate) => gate.read(requestOf(steps.poll)({}))) });
    await neverLeft({ write: () => outside((gate) => gate.prepare(requestOf(steps.poll)({}))) });
  });

  test("never leaves in a second send after a pause stopped the first one", async () => {
    const twice = ({ pause, resume }: Stage): Write => (_, handoff) => Effect.andThen(pause, Effect.catch(handoff(creating), () => Effect.andThen(resume, handoff(creating))));
    const observed = await tried({ write: twice }, "without an intent id");
    expect<unknown>(observed).toMatchObject({ answer: refused, attempt: { state: "not_sent", retry: "as_is" }, creates: 0, again: { answer: sent, creates: 1 } });
  });

  test("stays unknown when the deadline of the region ends its send", async () => {
    const waiting = ({ reached }: Stage) => provider({ send: Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Effect.never), creating) });
    const observed = await tried({ write: waiting, meanwhile: passing(ceilings.timeMs + 1) }, "with the same intent id");
    expect<unknown>(observed).toMatchObject({ answer: unknown, attempt: { state: "maybe_committed" }, creates: 0, again: { answer: unknown, creates: 0 } });
  });

  test("never leaves from a fork that outlives the send", async () => {
    const late = (stage: Stage): Write => (content, handoff) => {
      const closed = Deferred.makeUnsafe<void>();
      let forked: Fiber.Fiber<unknown, SendFailure> | undefined;
      const send = Effect.gen(function* () {
        forked = yield* Effect.forkDetach(Effect.andThen(Deferred.await(closed), creating));
        return created;
      });
      return Effect.tap(provider({ send, after: Effect.void })(content, handoff), () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(closed, undefined);
          if (forked !== undefined) yield* Fiber.await(forked);
          yield* Deferred.succeed(stage.reached, undefined);
        }),
      );
    };
    await neverLeft({ write: late });
  });

  test("never leaves from a handoff that outlives the provider", async () => {
    const forking = ({ reached, over }: Stage): Write => (_, handoff) =>
      Effect.andThen(Effect.forkDetach(Effect.ensuring(handoff(Effect.andThen(Deferred.succeed(reached, undefined), Effect.andThen(Deferred.await(over), creating))), Deferred.succeed(over, undefined))), Effect.andThen(Deferred.await(reached), invented));
    await neverLeft({ write: forking });
  });

  test("never leaves outside a handoff, and the preparation gives its places back", async () => {
    const bare: Write = (content, handoff) => Effect.andThen(Effect.flatMap(SessionExecutor, (gate) => Effect.provideService(gate.write(requestOf(operation, "POST")({})), Admitted, { claim: "forged", account })), handoff(creating));
    const observed = await tried({ write: () => bare }, "without an intent id");
    expect<unknown>(observed).toMatchObject({ answer: refused, attempt: { state: "not_sent", retry: "as_is" }, creates: 0, again: { answer: sent, creates: 1 } });
  });

  test("is stopped by a pause that comes inside the send", () => neverLeft({ write: ({ pause }) => provider({ send: Effect.andThen(pause, creating) }) }, { error: "AccountPaused" }));

  test("is stopped by a cooldown that comes inside the send, also when the provider names another failure", async () => {
    const cooling = ({ journal }: Stage) => provider({ send: Effect.mapError(Effect.andThen(Effect.orDie(journal.coolDown(account, fixture, { until, untilOrigin: "provider" })), creating), () => denied) });
    await neverLeft({ write: cooling }, { error: "Cooldown" });
  });

  test("settles as rejected when the ceiling of requests refuses it", async () => {
    const observed = await tried({ write: () => provider(), shape: { requests: 1 } }, "without an intent id");
    expect<unknown>(observed).toMatchObject({ answer: { error: "ResultTooLarge" }, attempt: { state: "rejected", retry: "never" }, creates: 0, again: { answer: sent, creates: 1 } });
  });
});

interface Run {
  readonly journal: Journal;
  readonly reached: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
  readonly cooldown: Cooldown;
  late: Fiber.Fiber<unknown, SendFailure> | undefined;
}

interface Written {
  readonly leaves: boolean;
  readonly send: (run: Run) => Send;
  readonly reply?: (run: Run) => Effect.Effect<SessionReply, ExecutorFailure>;
  readonly unchanged?: boolean;
}

const nameOf = (failure: SendFailure | TargetMismatch) => `${failure._tag}${"zeroEffect" in failure ? ` ${failure.zeroEffect}` : "ceiling" in failure ? ` ${failure.ceiling}` : ""}`;
const failuresNamed = <F extends SendFailure | TargetMismatch>(failures: ReadonlyArray<F>) => failures.map((failure) => [nameOf(failure), failure] as const);

const taken = new Set(["ReplyLost", "Throttled false", "CeilingReached body", "Redirected", "UpstreamChanged"]);
const proofs = new Set(["Rejected", "Throttled true"]);

const onItsWay = ({ reached }: Run) => Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
const cooledDown = ({ journal, cooldown }: Run) => Effect.flatMap(Admitted, (admitted) => Effect.orDie(journal.coolDown(admitted.account, fixture, cooldown)));

const writesAt = (until: number): ReadonlyArray<readonly [string, Written]> => [
  ["is never called", { leaves: false, send: () => Effect.succeed(created) }],
  ["is called after a read", { leaves: false, send: () => Effect.andThen(Effect.ignore(reading(steps.poll)), creating) }],
  ["is called in a cooldown", { leaves: false, send: (run) => Effect.andThen(cooledDown(run), creating) }],
  ["is called after the send", { leaves: false, send: (run) => Effect.as(Effect.tap(Effect.forkDetach(Effect.andThen(Deferred.await(run.closed), creating)), (fiber) => Effect.sync(() => void (run.late = fiber))), created) }],
  ["is interrupted", { leaves: true, send: ({ reached }) => Effect.raceFirst(creating, Effect.as(Deferred.await(reached), created)), reply: onItsWay }],
  ["is still on its way", { leaves: true, send: ({ reached }) => Effect.as(Effect.andThen(Effect.forkChild(creating), Deferred.await(reached)), created), reply: onItsWay }],
  ["ends with a defect", { leaves: true, send: () => Effect.catchDefect(creating, () => Effect.fail(denied)), reply: () => Effect.die(new Error("The site broke.")) }],
  ["is answered over the ceiling", { leaves: true, send: () => creating, reply: () => Effect.succeed(ok("x".repeat(ceilings.bodyBytes + 1))) }],
  ["is answered", { leaves: true, send: () => creating }],
  ...failuresNamed(failures(until)).map(([name, failure]) => [`fails with ${name}`, { leaves: true, send: () => creating, reply: () => Effect.fail(failure), unchanged: !taken.has(name) }] as const),
];

const sendFailuresAt = (until: number) => failuresNamed([...failures(until), denied, new CommittedUnreadable({ operation }), new CallRefused({ operation })]);
const providerFailuresAt = (until: number) => failuresNamed([...failures(until), denied, new CommittedUnreadable({ operation }), new CallRefused({ operation }), new TargetMismatch({ operation })]);

const passed = "as it came";
const value = "with a value";
const cutOff = "cut off by the deadline";
const stopped = "with the whole call";
const sendEnds = [passed, value, cutOff, stopped, ...sendFailuresAt(until).map(([name]) => name)];
const providerEnds = [passed, value, ...providerFailuresAt(until).map(([name]) => name)];

const accountsNamed = (name: string) => ({ ...session, account: name, authorities: fencedBy(Effect.succeed({ ...granted, accounts: [{ kind: "account" as const, account: name, integration: "fixture" }] })) });

const everyTriple = process.env["KERNEL_COMBINATIONS"] === "all";

const combinationsOf = (sendEnd: string) =>
  writesAt(until).flatMap(([write], index) => {
    const paired = providerEnds[(index + sendEnds.indexOf(sendEnd)) % providerEnds.length] ?? passed;
    return (everyTriple ? providerEnds : [paired]).map((providerEnd) => ({ index, providerEnd, name: `${write}, and the provider ends ${providerEnd}` }));
  });

test("the combinations hold every pair of a write, an end of the send and an end of the provider", () => {
  const rows = sendEnds.flatMap((sendEnd) => combinationsOf(sendEnd).map(({ index, providerEnd }) => ({ index, sendEnd, providerEnd })));
  const written = writesAt(until).length;
  expect([new Set(rows.map(({ index, sendEnd }) => `${index} ${sendEnd}`)).size, new Set(rows.map(({ index, providerEnd }) => `${index} ${providerEnd}`)).size, new Set(rows.map(({ sendEnd, providerEnd }) => `${sendEnd} ${providerEnd}`)).size]).toEqual([
    written * sendEnds.length,
    written * providerEnds.length,
    sendEnds.length * providerEnds.length,
  ]);
});

describe.each(sendEnds)("every write whose send ends %s", (sendEnd) => {
  test.each(repeats)("is judged by what the site did, and repeated %s", async (repeat) => {
    const combinations = combinationsOf(sendEnd);
    const input: Schema.JsonObject = repeat === "with the same intent id" ? { text: "hello", intentId: "intent-1" } : { text: "hello" };
    const sites = combinations.map(() => makeSite());

    const first = (journal: Journal, { index, providerEnd, name }: (typeof combinations)[number], site: ReturnType<typeof makeSite>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const run: Run = { journal, reached: yield* Deferred.make<void>(), closed: yield* Deferred.make<void>(), cooldown: { until: now + 500, untilOrigin: "provider" }, late: undefined };
          const waiting = yield* Deferred.make<void>();
          const written = writesAt(run.cooldown.until)[index]?.[1];
          if (written === undefined) return yield* Effect.die(new Error(`No write has the index ${index}.`));
          const { leaves, send, reply = () => Effect.succeed(ok(JSON.stringify(created))), unchanged = proofs.has(sendEnd) } = written;
          site.answer({ [operation]: { reply: reply(run), unchanged } });
          const sendFailure = sendFailuresAt(run.cooldown.until).find(([kind]) => kind === sendEnd)?.[1];
          const ended = (exit: Exit.Exit<Schema.Json, SendFailure>): Effect.Effect<Schema.Json, SendFailure> => {
            if (sendEnd === passed) return exit;
            if (sendEnd === cutOff || sendEnd === stopped) return Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never);
            return sendFailure === undefined ? Effect.succeed({ text: "invented" }) : Effect.fail(sendFailure);
          };
          const providerFailure = providerFailuresAt(run.cooldown.until).find(([kind]) => kind === providerEnd)?.[1];
          const write: Write = (_, handoff) => {
            const handed = handoff(Effect.flatMap(Effect.exit(send(run)), ended));
            if (providerEnd === passed) return handed;
            return Effect.andThen(Effect.exit(handed), providerFailure === undefined ? invented : Effect.fail(providerFailure));
          };
          const call = yield* sessionOf(journal, site.executor, () => operationOf(write), accountsNamed(name));
          const running = yield* Effect.forkChild(call(input));
          if (sendEnd === cutOff) yield* Effect.andThen(Deferred.await(waiting), advance(ceilings.timeMs + 1));
          if (sendEnd === stopped) yield* Effect.andThen(Deferred.await(waiting), Fiber.interrupt(running));
          yield* Fiber.await(running);
          yield* Deferred.succeed(run.closed, undefined);
          if (run.late !== undefined) yield* Fiber.await(run.late);
          const [attempt] = yield* Effect.orDie(journal.attemptsOf(name, session.scope, "message_send", 1));
          return { state: attempt?.state, changes: site.changes(), leaves };
        }),
      );

    const again = (journal: Journal, name: string, site: ReturnType<typeof makeSite>) =>
      Effect.scoped(
        Effect.gen(function* () {
          site.answer({});
          const call = yield* sessionOf(journal, site.executor, () => operationOf(provider()), accountsNamed(name));
          yield* call(input);
          return site.changes();
        }),
      );

    const observed = await scratch((file) => {
      const all = <A, E, R>(step: (combination: (typeof combinations)[number], site: ReturnType<typeof makeSite>) => Effect.Effect<A, E, R>) => Effect.forEach(combinations, (combination, index) => step(combination, sites[index] ?? makeSite()));
      return quietly(
        repeat === "after a recovery"
          ? Effect.gen(function* () {
              const firsts = yield* withJournal(file, (journal) => all((combination, site) => first(journal, combination, site)), { generation: "fresh" });
              yield* advance(1_000);
              const afterwards = yield* withJournal(file, (journal) => Effect.andThen(Effect.orDie(journal.recover), all(({ name }, site) => again(journal, name, site))));
              return firsts.map((run, index) => ({ ...run, afterwards: afterwards[index] }));
            })
          : withJournal(
              file,
              (journal) =>
                all((combination, site) =>
                  Effect.gen(function* () {
                    const run = yield* first(journal, combination, site);
                    yield* advance(1_000);
                    return { ...run, afterwards: yield* again(journal, combination.name, site) };
                  }),
                ),
              { generation: "fresh" },
            ),
      );
    });

    const named = observed.map((run, index) => ({ name: combinations[index]?.name, ...run }));
    const rejectedAfterAChange = named.filter(({ changes, state }) => changes > 0 && state === "rejected");
    const changedTwice = named.filter(({ afterwards }) => afterwards === undefined || afterwards > 1);
    const heldBack = named.filter(({ changes, leaves, afterwards }) => sendEnd !== cutOff && sendEnd !== stopped && !leaves && (changes !== 0 || afterwards !== 1));
    expect({ rejectedAfterAChange, changedTwice, heldBack }).toEqual({ rejectedAfterAChange: [], changedTwice: [], heldBack: [] });
    expect(named.filter(({ changes }) => changes === 1).length).toBeGreaterThan(0);
  });
});
