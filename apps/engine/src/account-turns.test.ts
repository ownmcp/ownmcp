import { describe, expect, test } from "bun:test";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { firstConnection, type Step } from "@ownmcp.dev/core/account";
import { AccountPaused, ConnectionReplaced } from "@ownmcp.dev/core/executor";
import { Context, Deferred, Duration, Effect, Exit, Fiber, Latch, Layer, Result, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { scriptedLease } from "../test/platform-engine.ts";
import { layerAccountTurns } from "./account-lifecycle.ts";
import { AccountTurns } from "./account-turns.ts";
import { AccountRegistry, unreadRegistry } from "./accounts.ts";
import { AccountLease } from "./dispatch.ts";
import { confirmed, EventAuthority, makeAuthority } from "./events/authority.ts";
import { DeviceStores } from "./platform.ts";
import { stdio } from "./profiles.ts";

type Apply = AccountRegistry["apply"];

const moved: Step = { _tag: "Moved", account: { ...firstConnection, _tag: "Paused" } };

const left: Step = { _tag: "Moved", account: { _tag: "Disconnected", connection: 2 } };

const disconnected: Step = { _tag: "Refused", reason: "disconnected" };

const lost: CatalogError = { _tag: "StoreRefused" };

const exitOf = (answer: ReturnType<Apply>) => Effect.runSyncExit(answer);

type Ending = (account: string) => Effect.Effect<void>;

const nothing: Ending = () => Effect.void;

const turnsOver = (apply: Apply, { rest = nothing, chrome = nothing, store = nothing, session = nothing, authority = makeAuthority(() => true) }: { readonly rest?: Ending; readonly chrome?: Ending; readonly store?: Ending; readonly session?: Ending; readonly authority?: EventAuthority } = {}) => {
  const { lease } = scriptedLease(() => Effect.die(new Error("No browser starts here.")));
  const services = Layer.mergeAll(
    Layer.succeed(AccountRegistry)({ ...unreadRegistry, apply }),
    Layer.succeed(EventAuthority)(authority),
    Layer.succeed(AccountLease)({ ...lease, rest, retire: chrome }),
    Layer.succeed(DeviceStores)({ ensure: Effect.void, openRegister: Effect.void, resume: Effect.void, create: () => Effect.void, admit: () => Effect.void, connect: () => Effect.void, saveSession: () => Effect.void, remove: () => Effect.void, retire: store, endSession: session, sessionsLeft: Effect.succeed([]), leftover: Latch.makeUnsafe(false), erase: () => Effect.die(new Error("No data goes here.")), filesOf: () => Effect.die(new Error("No file goes here.")), finish: () => Effect.succeed(true), look: Effect.succeed([]), captureOwners: Effect.succeed([]), eraseCaptures: () => Effect.die(new Error("No recording goes here.")), finishCaptures: Effect.succeed(true), unfinishedCaptures: Effect.never, renew: () => Effect.void }),
  );
  return Effect.map(Layer.build(layerAccountTurns.pipe(Layer.provide(services))), (context) => Context.get(context, AccountTurns));
};

const active = Effect.void;

const replaced = Effect.fail(new ConnectionReplaced({ account: "a" }));

const asked = (turns: AccountTurns, account: string, open: Parameters<AccountTurns["whileOpen"]>[1] = active) => Effect.map(Effect.result(turns.whileOpen(account, open)(Effect.succeed("sent"))), (result) => (Result.isSuccess(result) ? result.success : result.failure._tag));

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(program));

const held = Effect.gen(function* () {
  const reached = yield* Deferred.make<void>();
  const opened = yield* Deferred.make<void>();
  return { reached: Deferred.await(reached), open: Deferred.succeed(opened, undefined), work: Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened)) };
});

describe("the turn of an account", () => {
  test("refuses a request from the moment of the pause, before the pause is stored, also when its connection is replaced, and holds no other account", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const storing = yield* held;
        const turns = yield* turnsOver(() => Effect.as(storing.work, moved));
        const before = [yield* asked(turns, "a"), yield* asked(turns, "a", replaced)];
        const pausing = yield* Effect.forkChild(turns.pause("a"));
        yield* storing.reached;
        const during = { a: yield* asked(turns, "a"), replaced: yield* asked(turns, "a", replaced), b: yield* asked(turns, "b") };
        yield* storing.open;
        return { before, during, answer: yield* Fiber.join(pausing), after: yield* asked(turns, "a") };
      }),
    );
    expect(seen).toEqual({ before: ["sent", "ConnectionReplaced"], during: { a: "AccountPaused", replaced: "AccountPaused", b: "sent" }, answer: moved, after: "AccountPaused" });
  });

  test.each([
    ["the registry cannot store it", Effect.fail(lost), "StoreRefused"],
    ["the account is disconnected", Effect.succeed(disconnected), "Refused"],
  ] as const)("a pause leaves the account as open or closed as it was when %s", async (_, answer, wanted) => {
    const seen = await run(
      Effect.gen(function* () {
        let next: ReturnType<Apply> = answer;
        const turns = yield* turnsOver(() => Effect.suspend(() => next));
        const tagOf = (change: ReturnType<Apply>) => Effect.map(Effect.result(change), (result) => (Result.isSuccess(result) ? result.success : result.failure)._tag);
        const open = { answer: yield* tagOf(turns.pause("a")), then: yield* asked(turns, "a") };
        next = Effect.succeed(moved);
        yield* turns.pause("a");
        next = answer;
        const closed = { pause: yield* tagOf(turns.pause("a")), resume: yield* tagOf(turns.resume("a")), then: yield* asked(turns, "a") };
        return { open, closed };
      }),
    );
    expect(seen).toEqual({ open: { answer: wanted, then: "sent" }, closed: { pause: wanted, resume: wanted, then: "AccountPaused" } });
  });

  test.each([
    ["stored", Effect.succeed(moved), true],
    ["perhaps stored", Effect.fail({ _tag: "OutcomeUnknown" as const }), true],
    ["not stored", Effect.fail(lost), false],
    ["refused", Effect.succeed(disconnected), false],
  ] as const)("a pause that is %s waits for a stored answer on its way to an assistant only when the account may be closed", async (_, answer, waits) => {
    const seen = await run(
      Effect.gen(function* () {
        const authority = makeAuthority(() => true);
        const turns = yield* turnsOver(() => answer, { authority });
        const entry = authority.register({ principal: stdio("codex"), lost: Deferred.makeUnsafe<void>(), taken: () => undefined, fence: () => Effect.void, cut: Effect.void }, { account: "a", integration: "shop", kinds: new Set(["feed"]) });
        const pausing = yield* Effect.forkChild(confirmed(turns.pause("a")));
        yield* TestClock.adjust(Duration.seconds(1));
        const waiting = pausing.pollUnsafe() === undefined;
        entry.end();
        const exit = yield* Fiber.await(pausing);
        return { waiting, exit };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual({ waiting: waits, exit: Exit.map(exitOf(answer), (step) => ({ answer: step, unconfirmed: [] })) });
  });

  test("a pause answers when the last request at the platform has ended, and after 60 seconds at the latest", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const turns = yield* turnsOver(() => Effect.succeed(moved));
        const [first, second, endless] = [yield* held, yield* held, yield* held];
        for (const { work } of [first, second]) yield* Effect.forkChild(turns.whileOpen("a", active)(work));
        yield* Effect.forkChild(turns.whileOpen("b", active)(endless.work));
        for (const { reached } of [first, second, endless]) yield* reached;
        const answered = (pausing: Fiber.Fiber<unknown, unknown>) => Effect.sync(() => pausing.pollUnsafe() !== undefined);
        const quiet = yield* Effect.forkChild(turns.pause("a"));
        yield* first.open;
        yield* TestClock.adjust(Duration.seconds(1));
        const oneLeft = yield* answered(quiet);
        yield* second.open;
        yield* TestClock.adjust(Duration.seconds(1));
        const noneLeft = yield* answered(quiet);
        const late = yield* Effect.forkChild(turns.pause("b"));
        yield* TestClock.adjust(Duration.seconds(59));
        const waiting = yield* answered(late);
        yield* TestClock.adjust(Duration.seconds(1));
        return { oneLeft, noneLeft, waiting, late: yield* answered(late) };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual({ oneLeft: false, noneLeft: true, waiting: false, late: true });
  });

  test("a pause that a resume ends waits for no request that starts after the resume", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const turns = yield* turnsOver(() => Effect.succeed(moved));
        const [first, second] = [yield* held, yield* held];
        yield* Effect.forkChild(turns.whileOpen("a", active)(first.work));
        yield* first.reached;
        const pausing = yield* Effect.forkChild(turns.pause("a"));
        yield* TestClock.adjust(Duration.seconds(1));
        const waiting = pausing.pollUnsafe() === undefined;
        yield* turns.resume("a");
        yield* Effect.forkChild(turns.whileOpen("a", active)(second.work));
        yield* second.reached;
        yield* first.open;
        yield* TestClock.adjust(Duration.seconds(1));
        return { waiting, answered: pausing.pollUnsafe() !== undefined };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual({ waiting: true, answered: true });
  });

  test("a disconnect refuses every request from its start, gives the running one 5 seconds, then ends the browser before the store, and holds no other account", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const ended: Array<string> = [];
        const noted = (what: string) => (account: string) => Effect.sync(() => void ended.push(`${what} ${account}`));
        const turns = yield* turnsOver(() => Effect.succeed(left), { chrome: noted("browser"), store: noted("store") });
        const [slow, quick] = [yield* held, yield* held];
        yield* Effect.forkChild(turns.whileOpen("slow", active)(slow.work));
        yield* Effect.forkChild(turns.whileOpen("quick", active)(quick.work));
        yield* slow.reached;
        yield* quick.reached;
        const leaving = [yield* Effect.forkChild(turns.disconnect("slow")), yield* Effect.forkChild(turns.disconnect("quick"))];
        yield* TestClock.adjust(Duration.seconds(1));
        const during = [yield* asked(turns, "slow"), yield* asked(turns, "other")];
        yield* quick.open;
        yield* TestClock.adjust(Duration.seconds(3));
        const early = [...ended];
        yield* TestClock.adjust(Duration.seconds(1));
        return { during, early, ended, answers: yield* Effect.forEach(leaving, Fiber.join) };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual({ during: ["AccountPaused", "sent"], early: ["browser quick", "store quick"], ended: ["browser quick", "store quick", "browser slow", "store slow"], answers: [left, left] });
  });

  test("a disconnect during a pause that still waits takes 5 seconds, not 60", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const ended: Array<string> = [];
        const endless = yield* held;
        const turns = yield* turnsOver((_, { _tag }) => Effect.succeed(_tag === "Disconnect" ? left : moved), {
          chrome: () => Effect.andThen(endless.open, Effect.sync(() => void ended.push("retire"))),
        });
        yield* Effect.forkChild(turns.whileOpen("a", active)(endless.work));
        yield* endless.reached;
        const pausing = yield* Effect.forkChild(turns.pause("a"));
        yield* TestClock.adjust(Duration.seconds(1));
        const leaving = yield* Effect.forkChild(turns.disconnect("a"));
        yield* TestClock.adjust(Duration.seconds(5));
        return { answered: [pausing, leaving].map((fiber) => fiber.pollUnsafe() !== undefined), ended };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual({ answered: [true, true], ended: ["retire"] });
  });

  test("a disconnect refuses requests before it is stored, ends nothing and opens the account again when the registry cannot store it, and a repeated one closes a store that stayed open", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const ended: Array<string> = [];
        const storing = yield* held;
        const answers: Array<ReturnType<Apply>> = [Effect.andThen(storing.work, Effect.fail(lost)), Effect.succeed(left), Effect.succeed({ _tag: "Unchanged", account: { _tag: "Disconnected", connection: 2 } })];
        const turns = yield* turnsOver(() => answers.shift() ?? Effect.die(new Error("No further change.")), {
          chrome: () => Effect.sync(() => void ended.push("browser")),
          store: () => Effect.suspend(() => (ended.push("store"), ended.length === 2 ? Effect.die(new Error("The store stays open.")) : Effect.void)),
        });
        const failing = yield* Effect.forkChild(Effect.flip(turns.disconnect("a")));
        yield* storing.reached;
        const during = yield* asked(turns, "a");
        yield* storing.open;
        const failed = yield* Fiber.join(failing);
        const after = { then: yield* asked(turns, "a"), ended: [...ended] };
        const [first, second] = [yield* turns.disconnect("a"), yield* turns.disconnect("a")];
        return { during, failed, after, answers: [first._tag, second._tag], ended };
      }),
    );
    expect(seen).toEqual({ during: "AccountPaused", failed: lost, after: { then: "sent", ended: [] }, answers: ["Moved", "Unchanged"], ended: ["browser", "store", "browser", "store"] });
  });

  test("a browser that is still busy after a pause holds up no disconnect and no resume", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const events: Array<string> = [];
        const busy = { leaving: yield* held, back: yield* held };
        const turns = yield* turnsOver((account, { _tag }) => Effect.sync(() => (events.push(`${_tag} ${account}`), _tag === "Disconnect" ? left : moved)), { rest: (account) => (account === "leaving" ? busy.leaving : busy.back).work });
        yield* turns.pause("leaving");
        yield* turns.pause("back");
        yield* busy.leaving.reached;
        yield* busy.back.reached;
        const changing = [yield* Effect.forkChild(turns.disconnect("leaving")), yield* Effect.forkChild(turns.resume("back"))];
        yield* TestClock.adjust(Duration.seconds(1));
        return { answered: changing.map((fiber) => fiber.pollUnsafe() !== undefined), events: events.slice(2).toSorted(), back: yield* asked(turns, "back") };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual({ answered: [true, true], events: ["Disconnect leaving", "Resume back"], back: "sent" });
  });

  test("an account that was paused and then disconnected is open again once it comes back", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const turns = yield* turnsOver((_, { _tag }) => Effect.succeed(_tag === "Disconnect" ? left : moved));
        let connected = true;
        const call = () => Effect.map(Effect.result(turns.whileOpen("a", Effect.suspend(() => (connected ? Effect.void : Effect.fail(new AccountPaused({ account: "a" })))))(Effect.succeed("sent"))), (result) => (Result.isSuccess(result) ? result.success : result.failure._tag));
        yield* turns.pause("a");
        const paused = yield* call();
        connected = false;
        yield* turns.disconnect("a");
        const gone = yield* call();
        connected = true;
        return { paused, gone, back: yield* call() };
      }),
    );
    expect(seen).toEqual({ paused: "AccountPaused", gone: "AccountPaused", back: "sent" });
  });

  const leavesWhileStored = (change: Effect.Effect<unknown, unknown>, storing: Effect.Success<typeof held>) =>
    Effect.gen(function* () {
      const caller = yield* Effect.forkChild(change);
      yield* storing.reached;
      const leaving = yield* Effect.forkChild(Fiber.interrupt(caller));
      yield* TestClock.adjust(Duration.seconds(1));
      yield* storing.open;
      yield* Fiber.join(leaving);
      yield* TestClock.adjust(Duration.seconds(1));
    });

  test("a pause whose caller leaves while it is stored still ends the browser", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const ended: Array<string> = [];
        const storing = yield* held;
        const turns = yield* turnsOver(() => Effect.as(storing.work, moved), { rest: (account) => Effect.sync(() => void ended.push(account)) });
        yield* leavesWhileStored(turns.pause("a"), storing);
        return { ended, then: yield* asked(turns, "a") };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual({ ended: ["a"], then: "AccountPaused" });
  });

  test("a resume whose caller leaves while it is stored still ends the wait of the pause before it", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const [storing, running] = [yield* held, yield* held];
        const turns = yield* turnsOver((_, { _tag }) => Effect.as(_tag === "Resume" ? storing.work : Effect.void, moved));
        yield* Effect.forkChild(turns.whileOpen("a", active)(running.work));
        yield* running.reached;
        const pausing = yield* Effect.forkChild(turns.pause("a"));
        yield* TestClock.adjust(Duration.seconds(1));
        const waits = pausing.pollUnsafe() === undefined;
        yield* leavesWhileStored(turns.resume("a"), storing);
        return { waits, answered: pausing.pollUnsafe() !== undefined, then: yield* asked(turns, "a") };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual({ waits: true, answered: true, then: "sent" });
  });

  test("an account whose session could not be ended takes its next change and is open again once it comes back", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const unread = new Error("The register cannot be read.");
        const died: Array<unknown> = [];
        const turns = yield* turnsOver((_, { _tag }) => Effect.succeed(_tag === "Disconnect" ? left : moved), { session: () => Effect.die(unread) });
        yield* Effect.catchDefect(turns.disconnect("a"), (defect) => Effect.sync(() => void died.push(defect)));
        const back = yield* asked(turns, "a");
        const pause = yield* turns.pause("a");
        const paused = yield* asked(turns, "a");
        const resume = yield* turns.resume("a");
        return { told: died.length === 1 && died[0] === unread, back, pause, paused, resume, open: yield* asked(turns, "a") };
      }),
    );
    expect(seen).toEqual({ told: true, back: "sent", pause: moved, paused: "AccountPaused", resume: moved, open: "sent" });
  });

  test("a pause ends the browser once the last request has ended, and leaves it when a resume came first", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const ended: Array<string> = [];
        const paused = new Set<string>();
        const turns = yield* turnsOver((account, { _tag }) => Effect.sync(() => (_tag === "Pause" ? paused.add(account) : paused.delete(account), moved)), { rest: (account) => Effect.sync(() => void (paused.has(account) && ended.push(account))) });
        const [kept, resumed] = [yield* held, yield* held];
        yield* Effect.forkChild(turns.whileOpen("kept", active)(kept.work));
        yield* Effect.forkChild(turns.whileOpen("resumed", active)(resumed.work));
        yield* kept.reached;
        yield* resumed.reached;
        const pausing = [yield* Effect.forkChild(turns.pause("kept")), yield* Effect.forkChild(turns.pause("resumed"))];
        yield* TestClock.adjust(Duration.seconds(61));
        const running = { ended: [...ended], answered: pausing.every((fiber) => fiber.pollUnsafe() !== undefined) };
        yield* turns.resume("resumed");
        yield* kept.open;
        yield* resumed.open;
        yield* TestClock.adjust(Duration.seconds(1));
        return { running, ended };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual({ running: { ended: [], answered: true }, ended: ["kept"] });
  });
});
