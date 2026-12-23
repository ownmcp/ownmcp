import { describe, expect, test } from "bun:test";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Step } from "@ownmcp/core/account";
import { Context, Deferred, Duration, Effect, Fiber, Layer, Result, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { AccountTurns, layerAccountTurns } from "./account-turns.ts";
import { AccountRegistry, unreadRegistry } from "./accounts.ts";

type Apply = AccountRegistry["apply"];

const moved: Step = { _tag: "Moved", account: { _tag: "Paused", connection: 1, signedOut: false } };

const disconnected: Step = { _tag: "Refused", reason: "disconnected" };

const lost: CatalogError = { _tag: "StoreRefused" };

const turnsOver = (apply: Apply) =>
  Effect.map(Layer.build(layerAccountTurns.pipe(Layer.provide(Layer.succeed(AccountRegistry)({ ...unreadRegistry, apply })))), (context) => Context.get(context, AccountTurns));

const active = Effect.succeed(false);

const asked = (turns: AccountTurns, account: string) => Effect.map(Effect.result(turns.whileOpen(account, active)(Effect.succeed("sent"))), (result) => (Result.isSuccess(result) ? result.success : result.failure._tag));

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(program));

const held = Effect.gen(function* () {
  const reached = yield* Deferred.make<void>();
  const opened = yield* Deferred.make<void>();
  return { reached: Deferred.await(reached), open: Deferred.succeed(opened, undefined), work: Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened)) };
});

describe("the turn of an account", () => {
  test("refuses a request from the moment of the pause, before the pause is stored, and holds no other account", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const storing = yield* held;
        const turns = yield* turnsOver(() => Effect.as(storing.work, moved));
        const before = yield* asked(turns, "a");
        const pausing = yield* Effect.forkChild(turns.pause("a"));
        yield* storing.reached;
        const during = { a: yield* asked(turns, "a"), b: yield* asked(turns, "b") };
        yield* storing.open;
        return { before, during, answer: yield* Fiber.join(pausing), after: yield* asked(turns, "a") };
      }),
    );
    expect(seen).toEqual({ before: "sent", during: { a: "AccountPaused", b: "sent" }, answer: moved, after: "AccountPaused" });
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
});
