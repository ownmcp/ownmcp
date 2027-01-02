import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Array as Rows, Cause, Clock, Deferred, Effect, Exit, Fiber, Logger, Option, type Schema, type Scope } from "effect";
import type { Digest } from "effect/crypto";
import { AccountPaused, CallRefused, CommittedUnreadable, type Executor, ExecutorLease, type GatedExecutor, type GatedHost, type Host, type HostCall, type HostedExecutor, ReplyLost, Rejected, SessionExecutor, SessionUnavailable, TargetMismatch, Throttled } from "./executor.ts";
import { Admitted, type Journal } from "./journal.ts";
import { ceilings, layerDispatch, type Operation, type SendFailure } from "./kernel.ts";
import type { Zones } from "./schedule.ts";
import { fencedBy, fixture, granted, type LimitValues, requestOf, session } from "./test/dispatch.ts";
import { advance, budgetOf, runAt, start, withJournal } from "./test/journal-store.ts";
import { account, type Answer, type Answers, callsOn, created, failures, invented, kitOf, makeSite, readOf, repeats, roleOf, type Send, sessionOf, type Shape, type Side, sides, steps, unitOf, type Write } from "./test/provider.ts";

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-kernel-test-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

type Holds<T extends true> = T;
type Provided = SessionExecutor["Service"];

export type ARawHostNeverStandsInForTheGatedOne = Holds<[Host] extends [GatedHost] ? false : true>;
export type AHostedExecutorIsNeverGivenToAProvider = Holds<[HostedExecutor] extends [Provided] ? false : true>;
export type AnExecutorWithARawHostIsNeverGivenToAProvider = Holds<[Executor & { readonly host: Host }] extends [Provided] ? false : true>;
export type AGatedExecutorIsGivenToAProvider = Holds<[GatedExecutor] extends [Provided] ? true : false>;
export type AProviderNeverNamesTheAccountOfAHostCall = Holds<"account" extends keyof HostCall ? false : true>;

interface Stage {
  readonly site: ReturnType<typeof makeSite>;
  readonly journal: Journal;
  readonly pause: Effect.Effect<void>;
  readonly resume: Effect.Effect<void>;
  readonly reached: Deferred.Deferred<void>;
  readonly preparing: Deferred.Deferred<void>;
  readonly over: Deferred.Deferred<void>;
}

interface Attempt {
  readonly write: (stage: Stage) => Write;
  readonly answers?: (stage: Stage) => Answers;
  readonly shape?: Shape;
  readonly meanwhile?: (stage: Stage) => Effect.Effect<void>;
}

type Repeat = (typeof repeats)[number];

const attemptOf = (journal: Journal) =>
  Effect.gen(function* () {
    const [claim] = yield* Effect.orDie(journal.claims);
    return Option.getOrUndefined(yield* Effect.orDie(journal.attemptOf(claim?.id ?? "")));
  });

const run = <A, E>(program: Effect.Effect<A, E, Digest.Digest | Zones>) => runAt(Effect.provide(program, layerDispatch));
const quietly = <A, E>(program: Effect.Effect<A, E, Digest.Digest | Zones>) => run(Effect.provide(program, Logger.layer([])));

const unknown = { error: "OutcomeUnknown" };
const refused = { error: "AttemptRejected" };
const sent = { value: created };

const harnessOf = (side: Side) => {
  const kit = kitOf(side);
  const { operationOf, provider } = kit;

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
          const stage: Stage = { site, journal, pause: Effect.sync(() => void (paused = true)), resume: Effect.sync(() => void (paused = false)), reached: yield* Deferred.make<void>(), preparing: yield* Deferred.make<void>(), over: yield* Deferred.make<void>() };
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

  const unknownOnce = async (attempt: Attempt) => {
    const observed = await Promise.all(repeats.map((repeat) => tried(attempt, repeat)));
    expect<unknown>(observed).toEqual(repeats.map(() => ({ answer: unknown, attempt: { state: "maybe_committed", retry: "check_first" }, creates: 1, changes: 1, again: { answer: unknown, creates: 1, changes: 1 } })));
  };

  const neverLeft = async (attempt: Attempt, answer: { readonly error: string } = refused) => {
    const observed = await Promise.all(repeats.map((repeat) => tried(attempt, repeat)));
    expect<unknown>(observed).toEqual(repeats.map(() => ({ answer, attempt: { state: "rejected", retry: "as_is" }, creates: 0, changes: 0, again: { answer: sent, creates: 1, changes: 1 } })));
  };

  return { ...kit, tried, unknownOnce, neverLeft };
};

const operation = steps.create;
const lost = Effect.fail(new ReplyLost({ operation }));
const unavailable = new SessionUnavailable({ account });
const denied = new Rejected({ operation, error: "RequestDenied" });
const toUnavailable = Effect.mapError(() => unavailable);
const until = start + 30_000;
const kinds = failures(until);
const named = kinds.map((failure) => ["zeroEffect" in failure ? `${failure._tag} with zeroEffect ${failure.zeroEffect}` : "ceiling" in failure ? `${failure._tag} of ${failure.ceiling}` : failure._tag, failure] as const);

const hanging = ({ reached }: Pick<Stage, "reached">) => ({ [steps.create]: { reply: Effect.andThen(Deferred.succeed(reached, undefined), Effect.never) } });
const passing = (millis: number) => ({ reached }: Stage) => Effect.andThen(Deferred.await(reached), advance(millis));

describe.each(sides)("on the %s", (side) => {
  const { creating, operationOf, provider, reading, tried, unknownOnce, neverLeft } = harnessOf(side);

  describe("a write that has left", () => {
    test("is never sent again once its reply is lost", () => unknownOnce({ write: () => provider(), answers: () => ({ [operation]: { reply: lost } }) }));

    test.each([
      ["inside the send", provider({ send: Effect.catch(creating, () => Effect.succeed({ text: "invented" })) })],
      ["after the send", ((content, handoff) => Effect.catch(provider()(content, handoff), () => invented)) satisfies Write],
    ])("stays unknown when its reply is lost and the provider returns a value %s", (_, write) => unknownOnce({ write: () => write, answers: () => ({ [operation]: { reply: lost } }) }));

    test("is rejected when the other side proves that nothing happened and the provider returns a value", async () => {
      const proof = new Throttled({ operation, until, untilOrigin: "provider", zeroEffect: true });
      const observed = await tried({ write: () => provider({ send: Effect.catch(creating, () => Effect.succeed({ text: "invented" })) }), answers: () => ({ [operation]: { reply: Effect.fail(proof), unchanged: true } }) }, "without an intent id");
      expect<unknown>(observed).toEqual({ answer: { error: "Cooldown" }, attempt: { state: "rejected", retry: "never" }, creates: 1, changes: 0, again: { answer: sent, creates: 2, changes: 1 } });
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
      unknownOnce({ write: ({ preparing }) => (content, handoff) => toUnavailable(provider({ send: toUnavailable(Effect.andThen(Effect.andThen(Deferred.succeed(preparing, undefined), Effect.sleep(1_000)), creating)) })(content, handoff)), answers: hanging, meanwhile: (stage) => Effect.andThen(Effect.andThen(Deferred.await(stage.preparing), advance(1_000)), passing(ceilings.timeMs - 999)(stage)) }));

    test("stays unknown when a refused read beside it interrupts it", () =>
      unknownOnce({ write: ({ reached }) => provider({ send: toUnavailable(Effect.raceFirst(creating, Effect.andThen(Deferred.await(reached), Effect.as(reading(steps.poll), created)))) }), answers: hanging }));

    test("stays unknown when it ends with a defect that the provider turns into a refusal", () =>
      unknownOnce({ write: () => provider({ send: Effect.catchDefect(creating, () => Effect.fail(denied)) }), answers: () => ({ [operation]: { reply: Effect.die(new Error("The site broke.")) } }) }));

    test("is committed with the value of the send, and a repeat sends nothing", async () => {
      const observed = await Promise.all(repeats.map((repeat) => tried({ write: () => provider() }, repeat)));
      const committed = () => ({ answer: { value: { ...created } }, attempt: { state: "committed", value: { ...created } }, creates: 1, changes: 1, again: { answer: "receipt", creates: 1, changes: 1 } });
      expect<unknown>(observed).toMatchObject([committed(), committed(), committed()]);
    });

    test("is committed with the value of the send when the provider returns another one", async () => {
      const observed = await tried({ write: () => (content, handoff) => Effect.andThen(provider()(content, handoff), invented) }, "without an intent id");
      expect<unknown>(observed).toMatchObject({ answer: sent, attempt: { state: "committed", value: { ...created } } });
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
          const value = yield* provider({ send })(content, handoff);
          yield* kept;
          yield* Effect.ignore(Effect.provideService(creating, Admitted, { claim: "forged", account }));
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
      const outside = (call: Effect.Effect<unknown, SendFailure, SessionExecutor>): Write => (content, handoff) =>
        Effect.flatMap(SessionExecutor, (gate) => provider({ send: Effect.andThen(Effect.ignore(Effect.provideService(call, SessionExecutor, gate)), creating) })(content, handoff));
      await neverLeft({ write: () => outside(reading(steps.poll)) });
      await neverLeft({ write: () => outside(Effect.flatMap(SessionExecutor, (gate) => gate.prepare(requestOf(steps.poll)({})))) });
    });

    test("never leaves in a second send after a pause stopped the first one", async () => {
      const twice = ({ pause, resume }: Stage): Write => (_, handoff) => Effect.andThen(pause, Effect.catch(handoff(creating), () => Effect.andThen(resume, handoff(creating))));
      const observed = await tried({ write: twice }, "without an intent id");
      expect<unknown>(observed).toMatchObject({ answer: refused, attempt: { state: "not_sent", retry: "as_is" }, creates: 0, again: { answer: sent, creates: 1 } });
    });

    test("stays unknown when the deadline of the region ends its send", async () => {
      const waiting = ({ reached }: Stage) => provider({ send: Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Effect.never), creating) });
      const observed = await tried({ write: waiting, meanwhile: passing(ceilings.timeMs + 1) }, "with the same intent id");
      expect<unknown>(observed).toMatchObject({ answer: unknown, attempt: { state: "maybe_committed" }, creates: 0, again: { answer: { ...unknown }, creates: 0 } });
    });

    test("holds its handoff until a send that cannot be interrupted is over, also past the deadline of the region", async () => {
      const seen: string[] = [];
      const deaf = ({ reached }: Stage): Write => (_, handoff) =>
        Effect.gen(function* () {
          const send = Effect.as(Effect.andThen(Deferred.succeed(reached, undefined), Effect.sleep(ceilings.timeMs + 5_000)), created);
          yield* Effect.exit(handoff(Effect.uninterruptible(Effect.tap(send, () => Effect.sync(() => seen.push("the send is over"))))));
          seen.push("the handoff is over");
          return yield* invented;
        });
      const observed = await tried({ write: deaf, meanwhile: (stage) => Effect.andThen(passing(ceilings.timeMs + 1)(stage), advance(5_000)) }, "without an intent id");
      expect<unknown>({ seen, observed }).toMatchObject({ seen: ["the send is over", "the handoff is over"], observed: { answer: unknown, creates: 0 } });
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
      const bare: Write = (content, handoff) => Effect.andThen(Effect.provideService(creating, Admitted, { claim: "forged", account }), handoff(creating));
      const observed = await tried({ write: () => bare }, "without an intent id");
      expect<unknown>(observed).toMatchObject({ answer: refused, attempt: { state: "not_sent", retry: "as_is" }, creates: 0, again: { answer: sent, creates: 1 } });
    });

    test("is stopped by a pause that comes inside the send", () => neverLeft({ write: ({ pause }) => provider({ send: Effect.andThen(pause, creating) }) }, { error: "AccountPaused" }));

    test("is stopped by a cooldown that comes inside the send, also when the provider names another failure", async () => {
      const cooling = ({ journal }: Stage) => provider({ send: Effect.mapError(Effect.andThen(Effect.orDie(journal.coolDown(account, fixture, { until, untilOrigin: "provider" })), creating), () => denied) });
      await neverLeft({ write: cooling }, { error: "Cooldown" });
    });

    test("is answered with the first refusal when the gate refuses it twice", async () => {
      const twice = ({ journal }: Stage) => provider({ send: Effect.andThen(Effect.exit(creating), Effect.andThen(Effect.orDie(journal.coolDown(account, fixture, { until, untilOrigin: "provider" })), creating)) });
      const observed = await tried({ write: twice, shape: { total: 1 } }, "without an intent id");
      expect<unknown>(observed).toMatchObject({ answer: { error: "ResultTooLarge" }, attempt: { state: "rejected" }, creates: 0 });
    });

    test("settles as rejected when the ceiling of its calls refuses it", async () => {
      const observed = await tried({ write: () => provider(), shape: { total: 1 } }, "without an intent id");
      expect<unknown>(observed).toMatchObject({ answer: { error: "ResultTooLarge" }, attempt: { state: "rejected", retry: "never" }, creates: 0, again: { answer: sent, creates: 1 } });
    });
  });
});

describe("on the site alone", () => {
  const { creating, provider, tried, unknownOnce } = harnessOf("site");

  test("is judged by the decoding of the site's reply, as the site has the last word", async () => {
    const decoding = Effect.flatMap(creating, () => Effect.fail(denied));
    const observed = await tried({ write: () => provider({ send: decoding }), answers: () => ({ [operation]: { reply: Effect.succeed(JSON.stringify("no")), unchanged: true } }) }, "without an intent id");
    expect<unknown>(observed).toEqual({ answer: { error: "RequestDenied" }, attempt: { state: "rejected", retry: "never" }, creates: 1, changes: 0, again: { answer: sent, creates: 2, changes: 1 } });
  });

  test("stays unknown when its reply is over the ceiling and the provider names a refusal", () =>
    unknownOnce({ write: () => provider({ send: Effect.mapError(creating, () => denied) }), answers: () => ({ [operation]: { reply: Effect.succeed("x".repeat(ceilings.bodyBytes + 1)) } }) }));
});

const onJournal = <A, E>(use: (journal: Journal, site: ReturnType<typeof makeSite>) => Effect.Effect<A, E, Digest.Digest | Zones | Scope.Scope>) =>
  scratch((file) => quietly(withJournal(file, (journal) => use(journal, makeSite()), { generation: "fresh" })));

describe.each(sides)("on the %s", (side) => {
  const { creating, operationOf, provider, reading } = harnessOf(side);
  const wait = new Throttled({ operation: steps.poll, until, untilOrigin: "provider", zeroEffect: false });

  test("a wait that the provider returns holds the account, whatever the write came to", async () => {
    const after = Effect.fail(wait);
    const waiting: ReadonlyArray<readonly [Write, Answers]> = [
      [provider({ send: Effect.succeed(created), after }), {}],
      [(_, handoff) => Effect.andThen(Effect.exit(handoff(creating)), after), { [operation]: { reply: Effect.fail(denied), unchanged: true } }],
      [(_, handoff) => Effect.andThen(Effect.exit(handoff(creating)), after), { [operation]: { reply: lost } }],
      [provider({ after }), {}],
      [() => after, {}],
    ];
    const observed = await Promise.all(
      waiting.map(([write, answers]) =>
        onJournal((journal, site) =>
          Effect.gen(function* () {
            site.answer(answers);
            const call = yield* sessionOf(journal, site.executor, () => operationOf(write));
            yield* call({ text: "hello" });
            site.answer({});
            return yield* call({ text: "another" });
          }),
        ),
      ),
    );
    expect<unknown>(observed).toEqual(waiting.map(() => ({ error: "Cooldown" })));
  });

  test("a provider finds no lease in its context", async () => {
    const found: boolean[] = [];
    const looking = Effect.map(Effect.serviceOption(ExecutorLease), (lease) => void found.push(Option.isSome(lease)));
    await onJournal((journal, site) =>
      Effect.gen(function* () {
        const write = operationOf((_, handoff) => Effect.andThen(looking, handoff(Effect.andThen(looking, creating))));
        const read = readOf(() => Effect.as(looking, { value: created }), [roleOf("poll", steps.poll, unitOf(side))], { requests: 1, calls: 1, operations: {} });
        let operations: Operation = write;
        const call = yield* sessionOf(journal, site.executor, () => operations);
        yield* call({ text: "hello" });
        operations = read;
        yield* call({}, "conversation_read");
      }),
    );
    expect(found).toEqual([false, false, false]);
  });

  describe("a provider that breaks with a defect", () => {
    const defect = new TypeError("undefined is not an object");
    const breaking = Effect.die(defect);

    const brokenBy = (write: (stage: Pick<Stage, "reached">) => Write, answers: (stage: Pick<Stage, "reached">) => Answers = () => ({}), cut = false) => {
      const logged: Array<readonly [string, unknown]> = [];
      return scratch((file) =>
        run(
          withJournal(
            file,
            (journal) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const site = makeSite();
                  const stage = { reached: yield* Deferred.make<void>() };
                  site.answer(answers(stage));
                  const call = yield* sessionOf(journal, site.executor, () => operationOf(write(stage)));
                  const running = yield* Effect.forkChild(call({ text: "hello" }));
                  if (cut) yield* Effect.andThen(Deferred.await(stage.reached), Fiber.interrupt(running));
                  const exit = yield* Fiber.await(running);
                  const [claim] = yield* Effect.orDie(journal.claims);
                  yield* advance(60_001);
                  const { route } = yield* Effect.orDie(journal.balances(account, budgetOf(), { class: "message", route: "send" }));
                  return { answer: Exit.isSuccess(exit) ? exit.value : "interrupted", claim: [claim?.state, claim?.outcome], attempt: yield* attemptOf(journal), creates: site.count(operation), held: route.spent, logged };
                }),
              ),
            { generation: "fresh" },
          ).pipe(Effect.provide(Logger.layer([Logger.make(({ logLevel, cause, message }) => void logged.push([logLevel, cause.reasons.length > 0 ? cause.reasons.map((reason) => (Cause.isDieReason(reason) ? reason.defect : reason._tag)) : message]))]))),
        ),
      );
    };

    const [asIs, inTheLog] = [{ retry: "as_is" }, ["Error", [defect]]];

    test("releases the claim when nothing was handed over", async () => {
      expect<unknown>(await brokenBy(() => () => Effect.andThen(reading(steps.lookup), breaking))).toEqual({ answer: refused, claim: ["released", "not_sent"], attempt: { state: "not_sent", ...asIs }, creates: 0, held: 0, logged: [inTheLog] });
    });

    test("releases the claim when it throws before it returns an effect", async () => {
      const throwing: Write = () => {
        throw defect;
      };
      expect<unknown>(await brokenBy(() => throwing)).toEqual({ answer: { error: "AttemptRejected" }, claim: ["released", "not_sent"], attempt: { state: "not_sent", retry: "as_is" }, creates: 0, held: 0, logged: [["Error", [defect]]] });
    });

    test("settles as rejected when the write has not left", async () => {
      expect<unknown>(await brokenBy(() => provider({ send: Effect.andThen(breaking, creating) }))).toMatchObject({ answer: refused, claim: ["settled", "rejected"], attempt: { state: "rejected", ...asIs }, creates: 0, held: 0, logged: [inTheLog, ["Warn", expect.anything()]] });
    });

    test("stays unknown when the write was answered, inside the send and after it", async () => {
      const left = () => ({ answer: { ...unknown }, claim: ["dispatched", "maybe_committed"], attempt: { state: "maybe_committed" }, creates: 1, logged: [["Error", [defect]]] });
      expect<unknown>(await brokenBy(() => provider({ send: Effect.andThen(creating, breaking) }))).toMatchObject(left());
      expect<unknown>(await brokenBy(() => provider({ after: breaking }))).toMatchObject(left());
    });

    test("keeps the refusal that the other side gave", async () => {
      const observed = await brokenBy(() => (_, handoff) => Effect.andThen(Effect.exit(handoff(creating)), breaking), () => ({ [operation]: { reply: Effect.fail(denied), unchanged: true } }));
      expect<unknown>(observed).toMatchObject({ answer: { error: "RequestDenied" }, claim: ["settled", "rejected"], attempt: { state: "rejected", retry: "never" }, creates: 1, logged: [inTheLog] });
    });

    test("keeps its claim when it is interrupted, also with a defect beside the interruption", async () => {
      const both = Effect.failCause(Cause.combine(Cause.die(defect), Cause.interrupt(1)));
      const kept = () => ({ claim: ["dispatched", null], attempt: { state: "pending" }, creates: 1 });
      const observed = [
        await brokenBy(() => provider(), hanging, true),
        await brokenBy(() => provider({ send: Effect.onInterrupt(creating, () => breaking) }), hanging, true),
        await brokenBy(() => provider({ after: both })),
      ];
      expect<unknown>(observed).toMatchObject([{ ...kept(), answer: "interrupted", logged: [] }, { ...kept(), answer: "interrupted", logged: [] }, { ...kept(), answer: unknown, logged: [["Error", expect.anything()]] }]);
    });
  });
});

describe("on the host alone", () => {
  const { creating, operationOf, provider, reading, unknownOnce } = harnessOf("host");
  const wait = (zeroEffect: boolean) => new Throttled({ operation, until, untilOrigin: "provider", zeroEffect });

  const answersOf = (write: Write, answers: Answers) =>
    onJournal((journal, site) =>
      Effect.gen(function* () {
        site.answer(answers);
        const call = yield* sessionOf(journal, site.executor, () => operationOf(write));
        const first = yield* call({ text: "hello" });
        const next = yield* call({ text: "another" });
        const creates = site.count(operation);
        site.answer({});
        yield* advance(30_000);
        return { first, next, creates, later: yield* call({ text: "another" }) };
      }),
    );

  test.each([denied, unavailable])("a write that was answered stays unknown when the reading of its answer fails with $_tag", (failure) => unknownOnce({ write: () => provider({ send: Effect.andThen(creating, Effect.fail(failure)) }) }));

  test("a write stays unknown when the library names a failure from before the site after it took the call", () => unknownOnce({ write: () => provider(), answers: () => ({ [operation]: { reply: Effect.fail(unavailable) } }) }));

  test("a write stays unknown when the library answers after the deadline", () =>
    unknownOnce({ write: () => provider(), answers: ({ reached }) => ({ [operation]: { reply: Effect.andThen(Deferred.succeed(reached, undefined), Effect.as(Effect.sleep(ceilings.timeMs + 5_000), JSON.stringify(created))) } }), meanwhile: passing(ceilings.timeMs + 5_000) }));

  test("a read is stopped by a pause that comes after the gate and before the host reaches out", async () => {
    let paused = false;
    const whileOpen = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.andThen(Effect.suspend(() => (paused ? Effect.fail(new AccountPaused({ account })) : Effect.void)), work);
    const observed = await onJournal((journal, site) =>
      Effect.gen(function* () {
        const { host } = site.executor;
        if (host === undefined) return yield* Effect.die(new Error("The site holds no host."));
        const slow: Host = { ...host, read: (call) => Effect.andThen(Effect.sync(() => void (paused = true)), host.read(call)) };
        const call = yield* sessionOf(journal, { ...site.executor, host: slow }, () => operationOf(provider()), { ...session, whileOpen });
        return { answer: yield* call({ text: "hello" }), reached: site.reached() };
      }),
    );
    expect<unknown>(observed).toEqual({ answer: { error: "AccountPaused" }, reached: [] });
  });

  test("a read and a write carry the account of the session, also when the provider names another one", async () => {
    const strange = { account: "account-b", input: {} };
    const naming: Write = (_, handoff) =>
      Effect.gen(function* () {
        const { host } = yield* SessionExecutor;
        if (host === undefined) return yield* Effect.die(new Error("The gate holds no host."));
        yield* host.read({ ...strange, operation: steps.lookup });
        return yield* handoff(Effect.flatMap(SessionExecutor, (gate) => gate.host?.write({ ...strange, operation }) ?? Effect.die(new Error("The gate holds no host."))));
      });
    const observed = await onJournal((journal, site) =>
      Effect.gen(function* () {
        let write = provider({ after: Effect.void });
        const call = yield* sessionOf(journal, site.executor, () => operationOf(write));
        yield* call({ text: "hello" });
        write = naming;
        yield* call({ text: "another" });
        return site.accounts();
      }),
    );
    expect<unknown>(observed).toEqual([[steps.lookup, account], [operation, account], [steps.lookup, account], [operation, account]]);
  });

  const sized = (bytes: number) => JSON.stringify({ text: "x".repeat(bytes - JSON.stringify({ text: "" }).length) });
  const { bodyBytes } = ceilings;

  test("a read answers with a value at the ceiling and refuses one byte more", async () => {
    const read = readOf(() => Effect.map(reading(steps.poll), (value) => ({ value })), [roleOf("poll", steps.poll, "call")], { requests: 0, calls: 1, operations: { [steps.poll]: 1 } });
    const observed = await onJournal((journal, site) =>
      Effect.gen(function* () {
        const call = yield* sessionOf(journal, site.executor, () => read);
        const asked = (bytes: number) => Effect.andThen(Effect.sync(() => site.answer({ [steps.poll]: { reply: Effect.succeed(sized(bytes)) } })), Effect.map(call({}, "conversation_read"), (answer) => ("value" in answer ? JSON.stringify(answer.value).length : answer)));
        return [yield* asked(bodyBytes), yield* asked(bodyBytes + 1)];
      }),
    );
    expect<unknown>(observed).toEqual([bodyBytes, { error: "ResultTooLarge" }]);
  });

  test("a write whose answer is one byte over the ceiling stays unknown", () => unknownOnce({ write: () => provider(), answers: () => ({ [operation]: { reply: Effect.succeed(sized(bodyBytes + 1)) } }) }));

  test("a write without room for a call is refused before its claim", async () => {
    const observed = await onJournal((journal, site) =>
      Effect.gen(function* () {
        const call = yield* sessionOf(journal, site.executor, () => ({ ...operationOf(provider()), bounds: { ...operationOf(provider()).bounds, requests: 3, calls: 0 } }));
        return { answer: yield* call({ text: "hello" }), reached: site.reached(), claims: (yield* Effect.orDie(journal.claims)).length };
      }),
    );
    expect<unknown>(observed).toEqual({ answer: { error: "RateLimited" }, reached: [], claims: 0 });
  });

  test("a write that resumes counts the calls of its last run alone", async () => {
    const observed = await onJournal((journal, site) =>
      Effect.gen(function* () {
        let prepared = false;
        const call = yield* sessionOf(journal, site.executor, () => operationOf(prepared ? provider() : () => Effect.andThen(reading(steps.lookup), Effect.interrupt)));
        const input = { text: "hello", intentId: "intent-1" };
        const first = yield* Effect.exit(call(input));
        prepared = true;
        const next = yield* call(input);
        return { interrupted: Exit.isFailure(first) && Cause.hasInterrupts(first.cause), next, claims: (yield* Effect.orDie(journal.claims)).length, history: (yield* Effect.orDie(journal.extract(account))).map(({ requests, unit }) => [requests, unit]) };
      }),
    );
    expect<unknown>(observed).toEqual({ interrupted: true, next: sent, claims: 1, history: [[1, "call"], [3, "call"]] });
  });

  test("a wait that the host asks for holds the account, with and without the proof that nothing happened", async () => {
    await unknownOnce({ write: () => provider(), answers: () => ({ [operation]: { reply: Effect.fail(wait(false)) } }) });
    const observed = [await answersOf(provider(), { [operation]: { reply: Effect.fail(wait(false)) } }), await answersOf(provider(), { [operation]: { reply: Effect.fail(wait(true)), unchanged: true } })];
    expect<unknown>(observed).toEqual([
      { first: unknown, next: { error: "Cooldown" }, creates: 1, later: sent },
      { first: { error: "Cooldown" }, next: { error: "Cooldown" }, creates: 1, later: sent },
    ]);
  });

  test("a wait that the poll asks for holds the account when the provider ignores it or names another failure", async () => {
    const asked = { [steps.poll]: { reply: Effect.fail(wait(false)) } };
    const ignored = await answersOf(provider({ after: Effect.ignore(reading(steps.poll)) }), asked);
    const renamed = await answersOf(provider({ after: Effect.asVoid(toUnavailable(reading(steps.poll))) }), asked);
    expect<unknown>([ignored, renamed]).toEqual([
      { first: sent, next: { error: "Cooldown" }, creates: 1, later: sent },
      { first: unknown, next: { error: "Cooldown" }, creates: 1, later: sent },
    ]);
  });

  test("a wait that the lookup asks for holds the account when the provider ignores it", async () => {
    const ignoring: Write = (_, handoff) => Effect.andThen(Effect.ignore(reading(steps.lookup)), handoff(creating));
    const observed = await answersOf(ignoring, { [steps.lookup]: { reply: Effect.fail(wait(false)) } });
    expect<unknown>(observed).toEqual({ first: { error: "Cooldown" }, next: { error: "Cooldown" }, creates: 0, later: sent });
  });
});

describe.each(sides)("on the %s, a fiber that outlives its operation", (side) => {
  const { creating, operationOf, reading } = kitOf(side);

  const left = (operationWith: (forking: Effect.Effect<void, never, SessionExecutor>) => Operation, tool: string) =>
    onJournal((journal, site) =>
      Effect.gen(function* () {
        const over = yield* Deferred.make<void>();
        let forked: Fiber.Fiber<ReadonlyArray<Exit.Exit<unknown, SendFailure>>> | undefined;
        const calls: ReadonlyArray<Effect.Effect<unknown, SendFailure, SessionExecutor>> = [reading(steps.lookup), Effect.provideService(creating, Admitted, { claim: "forged", account }), Effect.flatMap(SessionExecutor, (gate) => gate.prepare(requestOf(steps.lookup)({})))];
        const forking = Effect.gen(function* () {
          forked = yield* Effect.forkDetach(Effect.andThen(Deferred.await(over), Effect.forEach(calls, (call) => Effect.exit(call))));
        });
        const call = yield* sessionOf(journal, site.executor, () => operationWith(forking));
        const answer = yield* call({ text: "hello" }, tool);
        const before = site.reached().length;
        yield* Deferred.succeed(over, undefined);
        const ended = forked === undefined ? [] : yield* Fiber.join(forked);
        return { answer, refused: ended.map(Exit.isFailure), reached: site.reached().length - before };
      }),
    );

  const shape = { attempts: 2 };
  const unit = unitOf(side);
  const total = { requests: side === "site" ? 3 : 0, calls: side === "host" ? 3 : 0 };

  test("neither reads nor writes after the end of a write", async () => {
    const observed = await left((forking) => operationOf((_, handoff) => Effect.tap(handoff(creating), () => forking), shape), "message_send");
    expect<unknown>(observed).toEqual({ answer: sent, refused: [true, true, true], reached: 0 });
  });

  const leftHandoff = (meanwhile: Effect.Effect<void>, send: (over: Deferred.Deferred<void>) => Send) =>
    onJournal((journal, site) =>
      Effect.gen(function* () {
        const [handed, over, read] = [yield* Deferred.make<void>(), yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const leaving: Write = (_, handoff) => {
          const late = Effect.andThen(Effect.exit(handoff(Effect.andThen(Deferred.succeed(handed, undefined), send(over)))), Effect.ensuring(Effect.exit(reading(steps.lookup)), Deferred.succeed(read, undefined)));
          return Effect.andThen(Effect.forkDetach(late), Effect.andThen(Deferred.await(handed), invented));
        };
        const call = yield* sessionOf(journal, site.executor, () => operationOf(leaving));
        const answer = yield* call({ text: "hello" });
        yield* meanwhile;
        yield* Deferred.succeed(over, undefined);
        yield* Deferred.await(read);
        return { answer, reached: site.reached() };
      }),
    );

  test("reads nothing once the handoff that it left behind has ended", async () => {
    expect<unknown>(await leftHandoff(Effect.void, (over) => Effect.as(Deferred.await(over), created))).toEqual({ answer: refused, reached: [] });
  });

  test("reads nothing once the deadline of the handoff that it left behind has passed", async () => {
    expect<unknown>(await leftHandoff(advance(ceilings.timeMs + 1), () => Effect.never)).toEqual({ answer: refused, reached: [] });
  });

  test("neither reads nor writes after the end of a read", async () => {
    const plan = [roleOf("lookup", steps.lookup, unit), roleOf("write", operation, unit)] as const;
    const observed = await left((forking) => readOf(() => Effect.as(forking, { value: created }), plan, { ...total, operations: { [steps.lookup]: 1, [operation]: 1 } }), "conversation_read");
    expect<unknown>(observed).toEqual({ answer: sent, refused: [true, true, true], reached: 0 });
  });
});

describe("the bound and the record of a host call", () => {
  const reads = (calls: ReadonlyArray<readonly [Side, string]>) => () => Effect.as(Effect.forEach(calls, ([side, step]) => callsOn[side].reading(step), { discard: true }), { value: created });
  const plan = [{ ...roleOf("lookup", steps.lookup, undefined, 2), handoffs: 2 }, { ...roleOf("poll", steps.poll, "call", 2), handoffs: 2 }] as const;
  const bounds = { requests: 2, calls: 2, operations: { [steps.lookup]: 2, [steps.poll]: 2 } };

  const reading = (operations: Operation, limits: LimitValues = {}) =>
    onJournal((journal, site) =>
      Effect.gen(function* () {
        const call = yield* sessionOf(journal, site.executor, () => operations, session, limits);
        const answers = [yield* call({}, "conversation_read"), yield* call({}, "conversation_read")];
        const { route, day } = yield* Effect.orDie(journal.balances(account, budgetOf(), { class: "message", route: "send" }));
        return { answers, reached: site.reached(), spent: [route.spent, day.spent], history: (yield* Effect.orDie(journal.extract(account))).map(({ requests, unit }) => [requests, unit]) };
      }),
    );

  const single = readOf(reads([["host", steps.poll]]), [roleOf("poll", steps.poll, "call")], { requests: 0, calls: 1, operations: { [steps.poll]: 1 } });

  test("a host call is recorded as a call and takes a place of the route and the day", async () => {
    expect<unknown>(await reading(single)).toEqual({ answers: [sent, sent], reached: ["host message.poll", "host message.poll"], spent: [2, 2], history: [[1, "call"], [1, "call"]] });
  });

  test("a host call meets the limit of its route", async () => {
    expect<unknown>(await reading(single, { routeLimit: 1 })).toMatchObject({ answers: [sent, { error: "RateLimited" }], reached: ["host message.poll"] });
  });

  test("requests and calls of one operation stand in a row each", async () => {
    const mixed = readOf(reads([["site", steps.lookup], ["host", steps.poll], ["site", steps.lookup]]), plan, bounds);
    const { history } = await reading(mixed);
    expect<unknown>(history).toEqual([[2, undefined], [1, "call"], [2, undefined], [1, "call"]]);
  });

  test("neither total lends to the other", async () => {
    const tooManyCalls = await reading(readOf(reads([["host", steps.poll], ["host", steps.poll]]), plan, { ...bounds, calls: 1 }));
    const tooManyRequests = await reading(readOf(reads([["site", steps.lookup], ["site", steps.lookup]]), plan, { ...bounds, requests: 1 }));
    const refusal = () => ({ error: "ResultTooLarge" });
    expect<unknown>([tooManyCalls, tooManyRequests]).toMatchObject([
      { answers: [refusal(), refusal()], reached: ["host message.poll", "host message.poll"] },
      { answers: [refusal(), refusal()], reached: ["site message.lookup", "site message.lookup"] },
    ]);
  });

  test("a step reserved for one side never reaches the other", async () => {
    const swapped = [await reading(readOf(reads([["host", steps.lookup]]), plan, bounds)), await reading(readOf(reads([["site", steps.poll]]), plan, bounds))];
    expect(swapped.map(({ reached }) => reached)).toEqual([[], []]);
  });
});

interface Run {
  readonly journal: Journal;
  readonly reached: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
  late: Fiber.Fiber<unknown, SendFailure> | undefined;
}

interface Written {
  readonly name: string;
  readonly leaves: boolean;
  readonly send: (run: Run) => Send;
  readonly reply?: (run: Run) => Answer["reply"];
  readonly unchanged?: boolean;
}

const nameOf = (failure: SendFailure | TargetMismatch) => `${failure._tag}${"zeroEffect" in failure ? ` ${failure.zeroEffect}` : "ceiling" in failure ? ` ${failure.ceiling}` : ""}`;

const taken = new Set(["ReplyLost", "Throttled false", "CeilingReached body", "Redirected", "UpstreamChanged"]);
const proofs = new Set(["Rejected", "Throttled true"]);

const siteFailures = failures(start);
const hostFailures = [denied, ...siteFailures.filter((failure) => failure._tag === "Throttled" || failure._tag === "ReplyLost")];

const onItsWay = ({ reached }: Run) => Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
const cooledDown = ({ journal }: Run) =>
  Effect.gen(function* () {
    const admitted = yield* Admitted;
    yield* Effect.orDie(journal.coolDown(admitted.account, fixture, { until: (yield* Clock.currentTimeMillis) + 500, untilOrigin: "provider" }));
  });

const writesOn = (side: Side): ReadonlyArray<Written> => {
  const { reading, creating } = callsOn[side];
  const failing = (side === "site" ? siteFailures : hostFailures).map((failure): Written => ({ name: `fails with ${nameOf(failure)}`, leaves: true, send: () => creating, reply: () => Effect.fail(failure), unchanged: !taken.has(nameOf(failure)) }));
  const tooLong: Written = { name: "is answered over the ceiling", leaves: true, send: () => creating, reply: () => Effect.succeed("x".repeat(ceilings.bodyBytes + 1)) };
  return [
    { name: "is never called", leaves: false, send: () => Effect.succeed(created) },
    { name: "is called after a read", leaves: false, send: () => Effect.andThen(Effect.ignore(reading(steps.poll)), creating) },
    { name: "is called in a cooldown", leaves: false, send: (run) => Effect.andThen(cooledDown(run), creating) },
    { name: "is called after the send", leaves: false, send: (run) => Effect.as(Effect.tap(Effect.forkDetach(Effect.andThen(Deferred.await(run.closed), creating)), (fiber) => Effect.sync(() => void (run.late = fiber))), created) },
    { name: "is interrupted", leaves: true, send: ({ reached }) => Effect.raceFirst(creating, Effect.as(Deferred.await(reached), created)), reply: onItsWay },
    { name: "is still on its way", leaves: true, send: ({ reached }) => Effect.as(Effect.andThen(Effect.forkChild(creating), Deferred.await(reached)), created), reply: onItsWay },
    { name: "ends with a defect", leaves: true, send: () => Effect.catchDefect(creating, () => Effect.fail(denied)), reply: () => Effect.die(new Error("The other side broke.")) },
    { name: "is answered", leaves: true, send: () => creating },
    ...failing,
    ...(side === "site" ? [tooLong] : []),
  ];
};

const sendFailures = [...siteFailures, denied, new CommittedUnreadable({ operation }), new CallRefused({ operation })];
const providerFailures = [...sendFailures, new TargetMismatch({ operation })];

const cutOff = "is cut off by the deadline";
const stopped = "ends with the whole call";
const broken = "ends with a defect";
const sendEnds: ReadonlyArray<string | SendFailure> = [cutOff, stopped, broken, "ends as it came", "ends with a value", ...sendFailures];
const providerEnds: ReadonlyArray<string | SendFailure | TargetMismatch> = [broken, "ends as it came", "ends with a value", ...providerFailures];
const endOf = (end: string | SendFailure | TargetMismatch) => (typeof end === "string" ? end : `ends with ${nameOf(end)}`);

const journalRows = 200;
const everyTriple = process.env["KERNEL_COMBINATIONS"] === "all";

const combinationsOn = (side: Side) => {
  const written = writesOn(side);
  const rounds = Array.from({ length: Math.ceil(providerEnds.length / written.length) }, (_, round) => round * written.length);
  return sendEnds.flatMap((sendEnd, shift) =>
    written.flatMap((write, index) => {
      const paired = rounds.map((round) => providerEnds[(index + shift + round) % providerEnds.length] ?? cutOff);
      return (everyTriple ? providerEnds : paired).map((providerEnd) => ({ write, sendEnd, providerEnd, name: `The write ${write.name}, the send ${endOf(sendEnd)}, the provider ${endOf(providerEnd)}` }));
    }),
  );
};

type Combination = ReturnType<typeof combinationsOn>[number];

describe.each(sides)("every end of a write on the %s", (side) => {
  const { creating, operationOf } = kitOf(side);
  const bareOf = (write: Write): Operation => ({ ...operationOf(write), plan: [roleOf("write", operation, unitOf(side)), roleOf("poll", steps.poll, unitOf(side))] });
  const combinations = combinationsOn(side);

  test("stands with every end of its send and every end of its provider", () => {
    const pairs = (left: (row: Combination) => string, right: (row: Combination) => string) => new Set(combinations.map((row) => `${left(row)}, ${right(row)}`)).size;
    const [write, send, end] = [(row: Combination) => row.write.name, (row: Combination) => endOf(row.sendEnd), (row: Combination) => endOf(row.providerEnd)] as const;
    const written = writesOn(side).length;
    expect([pairs(write, send), pairs(write, end), pairs(send, end)]).toEqual([written * sendEnds.length, written * providerEnds.length, sendEnds.length * providerEnds.length]);
  });

  test.each(repeats)(
    "is judged by what really happened, and repeated %s",
    async (repeat) => {
      const input: Schema.JsonObject = repeat === "with the same intent id" ? { text: "hello", intentId: "intent-1" } : { text: "hello" };
      const boundTo = (name: string) => ({ ...session, account: name, authorities: fencedBy(Effect.succeed({ ...granted, accounts: [{ kind: "account" as const, account: name, integration: "fixture" }] })) });

      const first = (journal: Journal, { write, sendEnd, providerEnd, name }: Combination, site: ReturnType<typeof makeSite>) =>
        Effect.scoped(
          Effect.gen(function* () {
            const run: Run = { journal, reached: yield* Deferred.make<void>(), closed: yield* Deferred.make<void>(), late: undefined };
            const waiting = yield* Deferred.make<void>();
            const { send, reply = () => Effect.succeed(JSON.stringify(created)), unchanged = side === "site" && typeof sendEnd !== "string" && proofs.has(nameOf(sendEnd)) } = write;
            site.answer({ [operation]: { reply: reply(run), unchanged } });
            const ended = (exit: Exit.Exit<Schema.Json, SendFailure>): Effect.Effect<Schema.Json, SendFailure> => {
              if (typeof sendEnd !== "string") return Effect.fail(sendEnd);
              if (sendEnd === cutOff || sendEnd === stopped) return Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never);
              if (sendEnd === broken) return Effect.die(new Error("The provider broke."));
              return sendEnd === "ends as it came" ? exit : Effect.succeed({ text: "invented" });
            };
            const written: Write = (_, handoff) => {
              const released = Effect.andThen(Deferred.succeed(run.closed, undefined), Effect.suspend(() => (run.late === undefined ? Effect.void : Fiber.await(run.late))));
              const handed = Effect.ensuring(handoff(Effect.flatMap(Effect.exit(send(run)), ended)), released);
              if (providerEnd === "ends as it came") return handed;
              if (providerEnd === broken) return Effect.andThen(Effect.exit(handed), Effect.die(new Error("The provider broke.")));
              return Effect.andThen(Effect.exit(handed), typeof providerEnd === "string" ? invented : Effect.fail(providerEnd));
            };
            const call = yield* sessionOf(journal, site.executor, () => bareOf(written), boundTo(name));
            const running = yield* Effect.forkChild(call(input));
            if (sendEnd === cutOff) yield* Effect.andThen(Deferred.await(waiting), advance(ceilings.timeMs + 1));
            if (sendEnd === stopped) yield* Effect.andThen(Deferred.await(waiting), Fiber.interrupt(running));
            yield* Fiber.await(running);
            const [attempt] = yield* Effect.orDie(journal.attemptsOf(name, session.scope, "message_send", 1));
            return { state: attempt?.state, changes: site.changes() };
          }),
        );

      const again = (journal: Journal, { name }: Combination, site: ReturnType<typeof makeSite>) =>
        Effect.scoped(
          Effect.gen(function* () {
            site.answer({});
            const call = yield* sessionOf(journal, site.executor, () => bareOf((_, handoff) => handoff(creating)), boundTo(name));
            yield* call(input);
            return site.changes();
          }),
        );

      const judged = (rows: ReadonlyArray<{ readonly combination: Combination; readonly site: ReturnType<typeof makeSite> }>) =>
        scratch((file) =>
          quietly(
            repeat === "after a recovery"
              ? Effect.gen(function* () {
                  const firsts = yield* withJournal(file, (journal) => Effect.forEach(rows, ({ combination, site }) => first(journal, combination, site)), { generation: "fresh" });
                  yield* advance(1_000);
                  const repeated = yield* withJournal(file, (journal) => Effect.andThen(Effect.orDie(journal.recover), Effect.forEach(rows, ({ combination, site }) => again(journal, combination, site))));
                  return rows.map(({ combination }, index) => ({ ...combination, ...firsts[index], repeated: repeated[index] }));
                })
              : withJournal(
                  file,
                  (journal) =>
                    Effect.forEach(rows, ({ combination, site }) =>
                      Effect.gen(function* () {
                        const run = yield* first(journal, combination, site);
                        yield* advance(1_000);
                        return { ...combination, ...run, repeated: yield* again(journal, combination, site) };
                      }),
                    ),
                  { generation: "fresh" },
                ),
          ),
        );

      const observed: Array<Awaited<ReturnType<typeof judged>>[number]> = [];
      for (const rows of Rows.chunksOf(combinations.map((combination) => ({ combination, site: makeSite() })), journalRows)) observed.push(...(await judged(rows)));

      const failing = (holds: (row: (typeof observed)[number]) => boolean) => observed.filter((row) => !holds(row)).map(({ name, state, changes, repeated }) => ({ name, state, changes, repeated }));
      expect({
        rejectedAfterAChange: failing(({ changes, state }) => changes === 0 || state !== "rejected"),
        changedTwice: failing(({ repeated = 2 }) => repeated <= 1),
        heldBack: failing(({ write, sendEnd, changes, repeated }) => write.leaves || sendEnd === cutOff || sendEnd === stopped || (changes === 0 && repeated === 1)),
      }).toEqual({ rejectedAfterAChange: [], changedTwice: [], heldBack: [] });
      expect(observed.filter(({ changes }) => changes === 1).length).toBeGreaterThan(sendEnds.length);
    },
    everyTriple ? 1_800_000 : 240_000,
  );
});
