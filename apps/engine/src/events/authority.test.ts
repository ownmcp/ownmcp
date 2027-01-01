import { describe, expect, test } from "bun:test";
import type { Grant, Principal } from "@ownmcp.dev/contracts/grant";
import { CurrentCall, type Leaving } from "@ownmcp.dev/front/leaving";
import { Deferred, Duration, Effect, Exit, Fiber, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { stdio } from "../profiles.ts";
import { type Affected, type Carrier, confirmed, confirmWithin, CurrentCarrier, type Entry, type EventAuthority, makeAuthority, type Subject } from "./authority.ts";

const [codex, claude] = [stdio("codex"), stdio("claude")];

const feedOf = (account: string): Subject => ({ account, integration: "shop", kinds: new Set(["feed"]) });

const grantFor = (principal: Principal, ...accounts: ReadonlyArray<string>): Grant => ({
  principal,
  selection: { kind: "namedAccounts" },
  newTools: "level",
  known: [],
  entries: accounts.map((account) => ({ kind: "account", account, integration: "shop", level: "read", exceptions: [] })),
});

const opens = (grant: Grant, { account }: Subject) => grant.entries.some((entry) => entry.kind === "account" && entry.account === account);

const carrierOf = (principal: Principal) => {
  const fenced: Entry[] = [];
  let cuts = 0;
  const carrier: Carrier = {
    principal,
    lost: Deferred.makeUnsafe<void>(),
    taken: () => undefined,
    fence: (entry) => Effect.sync(() => void fenced.push(entry)),
    cut: Effect.sync(() => void (cuts += 1)),
  };
  return { carrier, fenced, cuts: () => cuts };
};

const paused = (account: string) => (): ReadonlyArray<Affected> => [{ _tag: "Paused", account }];

const pause = (authority: EventAuthority, account: string, commit: Effect.Effect<void> = Effect.void) => confirmed(authority.change<void, never>([account], paused(account))(commit));

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(Effect.provide(program, TestClock.layer())));

const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true });

const isDone = <A, E>(fiber: Fiber.Fiber<A, E>) => fiber.pollUnsafe() !== undefined;

const held = () => {
  const [reached, opened] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
  return { reached: Deferred.await(reached), open: () => void Deferred.doneUnsafe(opened, Exit.void), work: Effect.andThen(Deferred.done(reached, Exit.void), Deferred.await(opened)) };
};

const named = (...profiles: ReadonlyArray<string>) => ({ answer: undefined, unconfirmed: profiles.map(stdio) });

describe("a change of a right", () => {
  test("is saved first, then fences what an assistant still gets, and answers after that", async () => {
    const trace: string[] = [];
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const { carrier, fenced } = carrierOf(codex);
        const entry = authority.register(carrier, feedOf("a"));
        const pausing = yield* Effect.forkChild(Effect.tap(pause(authority, "a", Effect.sync(() => void trace.push(`saved with ${fenced.length} fences`))), () => Effect.sync(() => trace.push("answered"))));
        yield* settle;
        trace.push(`fenced ${fenced.length}`);
        entry.end();
        expect(yield* Fiber.join(pausing)).toEqual(named());
      }),
    );
    expect(trace).toEqual(["saved with 0 fences", "fenced 1", "answered"]);
  });

  test("leaves the other accounts, assistants and grants alone", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const [mine, theirs] = [carrierOf(codex), carrierOf(claude)];
        const [a, b] = [authority.register(mine.carrier, feedOf("a")), authority.register(mine.carrier, feedOf("b"))];
        authority.register(theirs.carrier, feedOf("a"));
        authority.register(mine.carrier);
        const narrowing = yield* Effect.forkChild(confirmed(authority.change<void, never>("every", () => [{ _tag: "Narrowed", principal: codex, grant: grantFor(codex, "b") }])(Effect.void)));
        yield* settle;
        expect({ mine: mine.fenced, theirs: theirs.fenced }).toEqual({ mine: [a], theirs: [] });
        a.end();
        expect(yield* Fiber.join(narrowing)).toEqual(named());
        expect(b.lives()).toBe(true);
      }),
    );
  });

  test("waits for a read that saw the old right until the read has ended", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const { carrier } = carrierOf(codex);
        const reading = held();
        const leavings: Leaving[] = [];
        const read = yield* authority.reading(feedOf("a"))(reading.work).pipe(Effect.provideService(CurrentCarrier, carrier), Effect.provideService(CurrentCall, { hold: (leaving) => void leavings.push(leaving) }), Effect.forkChild);
        yield* reading.reached;
        const pausing = yield* Effect.forkChild(pause(authority, "a"));
        yield* settle;
        const seen = [isDone(pausing)];
        reading.open();
        yield* Fiber.join(read);
        yield* settle;
        seen.push(isDone(pausing));
        for (const { end } of leavings) end();
        expect(yield* Fiber.join(pausing)).toEqual(named());
        expect(seen).toEqual([false, false]);
      }),
    );
  });

  test("ends a read of a request that is over with the read itself", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const { carrier } = carrierOf(codex);
        const reading = held();
        const read = yield* Effect.forkChild(Effect.provideService(authority.reading(feedOf("a"))(reading.work), CurrentCarrier, carrier));
        yield* reading.reached;
        const pausing = yield* Effect.forkChild(pause(authority, "a"));
        reading.open();
        yield* Fiber.join(read);
        expect(yield* Fiber.join(pausing)).toEqual(named());
      }),
    );
  });

  test("names after 10 seconds who did not confirm, cuts that connection once, and a later change names the assistant at once until the connection is over", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const { carrier, cuts } = carrierOf(codex);
        authority.register(carrier, feedOf("a"));
        authority.register(carrier, feedOf("b"));
        const first = yield* Effect.forkChild(pause(authority, "a"));
        yield* settle;
        yield* TestClock.adjust(Duration.subtract(confirmWithin, Duration.millis(1)));
        const before = { answered: isDone(first), cuts: cuts() };
        yield* TestClock.adjust("1 millis");
        expect({ before, first: yield* Fiber.join(first), cuts: cuts() }).toEqual({ before: { answered: false, cuts: 0 }, first: named("codex"), cuts: 1 });
        expect(yield* pause(authority, "b")).toEqual(named("codex"));
        authority.over(carrier);
        expect(yield* pause(authority, "a")).toEqual(named());
      }),
    );
  });

  test("ends the connection also when the caller leaves during the wait", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const { carrier, cuts } = carrierOf(codex);
        authority.register(carrier, feedOf("a"));
        const pausing = yield* Effect.forkChild(pause(authority, "a"));
        yield* settle;
        yield* Fiber.interrupt(pausing);
        const before = authority.cutAt(codex);
        yield* TestClock.adjust(confirmWithin);
        expect({ before, cuts: cuts(), at: authority.cutAt(codex)?.epochMilliseconds }).toEqual({ before: undefined, cuts: 1, at: Duration.toMillis(confirmWithin) });
      }),
    );
  });

  test("waits for what an assistant got while the change was saved", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const { carrier, fenced } = carrierOf(codex);
        const pausing = yield* Effect.forkChild(pause(authority, "a", Effect.sync(() => void authority.register(carrier, feedOf("a")))));
        yield* settle;
        expect({ fenced: fenced.length, answered: isDone(pausing) }).toEqual({ fenced: 1, answered: false });
        yield* Fiber.interrupt(pausing);
      }),
    );
  });

  test("names the assistant in every change that still waits when its connection is cut", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const { carrier } = carrierOf(codex);
        authority.register(carrier, feedOf("a"));
        authority.register(carrier, feedOf("b"));
        const first = yield* Effect.forkChild(pause(authority, "a"));
        yield* settle;
        yield* TestClock.adjust("5 seconds");
        const second = yield* Effect.forkChild(pause(authority, "b"));
        yield* settle;
        yield* TestClock.adjust("5 seconds");
        expect([yield* Fiber.join(first), yield* Fiber.join(second)]).toEqual([named("codex"), named("codex")]);
      }),
    );
  });

  test("that finds nothing to do waits for the fence that is still open, and names the same assistant", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const { carrier } = carrierOf(codex);
        authority.register(carrier, feedOf("a"));
        const both = [yield* Effect.forkChild(pause(authority, "a")), yield* Effect.forkChild(pause(authority, "a"))];
        yield* settle;
        const waiting = both.map(isDone);
        yield* TestClock.adjust(confirmWithin);
        expect({ waiting, answers: yield* Effect.forEach(both, Fiber.join) }).toEqual({ waiting: [false, false], answers: [named("codex"), named("codex")] });
      }),
    );
  });

  test("fences a failed save only when the caller says that the right is lost, and then fails after the fence", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const { carrier, fenced } = carrierOf(codex);
        const entry = authority.register(carrier, feedOf("a"));
        const saving = (lost: boolean) => Effect.exit(confirmed(authority.change<void, string>(["a"], () => (lost ? paused("a")() : []))(Effect.fail("not saved"))));
        const plain = yield* saving(false);
        const unknown = yield* Effect.forkChild(saving(true));
        yield* settle;
        const seen = { plain, waits: !isDone(unknown), fenced: fenced.length };
        entry.end();
        expect({ ...seen, unknown: yield* Fiber.join(unknown) }).toEqual({ plain: Exit.fail("not saved"), waits: true, fenced: 1, unknown: Exit.fail("not saved") });
      }),
    );
  });

  test("ends a registration that is held no more, and no profile", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const registered = (clientId: string): Principal => ({ entry: "tailscale", issuer: "https://a.b.ts.net", clientId });
        const [gone, kept, local] = [carrierOf(registered("gone")), carrierOf(registered("kept")), carrierOf(codex)];
        for (const { carrier } of [gone, kept, local]) authority.register(carrier, feedOf("a"));
        const ending = yield* Effect.forkChild(confirmed(authority.change<void, never>([], () => [{ _tag: "RegistrationsEnded", holds: ({ clientId }) => clientId === "kept" }])(Effect.void)));
        yield* settle;
        expect([gone, kept, local].map(({ fenced }) => fenced.length)).toEqual([1, 0, 0]);
        yield* Fiber.interrupt(ending);
      }),
    );
  });
});

describe("the order of changes", () => {
  test("holds a second change of the same account until the first is saved, lets one of another account pass, and holds nothing during a fence", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const { carrier } = carrierOf(codex);
        const entry = authority.register(carrier, feedOf("a"));
        const saving = held();
        const saved: string[] = [];
        const first = yield* Effect.forkChild(pause(authority, "a", saving.work));
        yield* saving.reached;
        const second = yield* Effect.forkChild(pause(authority, "a", Effect.sync(() => void saved.push("a"))));
        yield* pause(authority, "b", Effect.sync(() => void saved.push("b")));
        const every = yield* Effect.forkChild(authority.permitted("every")(Effect.sync(() => void saved.push("every"))));
        yield* settle;
        const whileSaving = [...saved];
        saving.open();
        yield* settle;
        expect({ whileSaving, whileFencing: [...saved].sort(), answered: [first, second, every].map(isDone) }).toEqual({ whileSaving: ["b"], whileFencing: ["a", "b", "every"], answered: [false, false, true] });
        entry.end();
        yield* Fiber.join(second);
      }),
    );
  });

  test("lets 200 changes and 200 reads of one account end", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const read = Effect.suspend(() => Effect.provideService(authority.reading(feedOf("a"))(settle), CurrentCarrier, carrierOf(codex).carrier));
        const work = Array.from({ length: 200 }, (_, index) => Effect.andThen(read, confirmed(authority.change<void, never>(index % 2 === 0 ? ["a"] : "every", paused("a"))(Effect.yieldNow))));
        const answers = yield* Effect.forEach(work, (each) => each, { concurrency: "unbounded" });
        expect({ count: answers.length, named: answers.flatMap(({ unconfirmed }) => unconfirmed) }).toEqual({ count: 200, named: [] });
      }),
    );
  });

  test("lets whoever deletes an account wait for its open fence alone", async () => {
    await run(
      Effect.gen(function* () {
        const authority = makeAuthority(opens);
        const entry = authority.register(carrierOf(codex).carrier, feedOf("a"));
        yield* authority.change<void, never>(["a"], () => [{ _tag: "Ended", account: "a" }])(Effect.void);
        const deleting = yield* Effect.forkChild(authority.settled("a"));
        yield* authority.settled("b");
        yield* settle;
        const waits = !isDone(deleting);
        entry.end();
        yield* Fiber.join(deleting);
        expect(waits).toBe(true);
      }),
    );
  });
});
