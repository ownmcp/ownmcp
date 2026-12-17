import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DateTime, Effect, Option, Result } from "effect";
import { Digest } from "effect/crypto";
import { makeDispatcher, settingsOf } from "./dispatcher.ts";
import { ExecutorLease, fixedLease, SessionExecutor } from "./executor.ts";
import type { Budget } from "./journal.ts";
import { admitTask, limitShow, type Role, showLimits, type Task } from "./limits.ts";
import { type Classes, layerZones } from "./schedule.ts";
import { dispatchTask } from "./test/admitted-call.ts";
import { always, limitsOf, send as sendTool, session, site, writeBinding } from "./test/dispatch.ts";
import { budgetOf, runAt, start, withJournal } from "./test/journal-store.ts";
import { makeOrigin, ok } from "./test/origin.ts";
import { budgetIn } from "./windows.ts";

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-limits-test-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const fresh = { generation: "fresh" } as const;
const send: Role = { class: "message", route: "send", weight: 1, requests: 1 };
const invite: Role = { class: "invite", route: "invite", weight: 1, requests: 1 };
const taskOf = (roles: Task["roles"], fields: Partial<Task> = {}): Task => ({ account: "account-a", roles, answer: "origin", fresh: false, ...fields });
const closedFor = (closed: string) => (classes: Classes) => (classes.includes(closed) ? Result.fail({ _tag: "OutsideSchedule", closed } as const) : Result.succeed("open"));
const iso = (instant: Option.Option<DateTime.Utc>) => Option.getOrNull(Option.map(instant, DateTime.formatIso));
const decided = <E>(result: Result.Result<{ readonly _tag: string }, E>) => (Result.isSuccess(result) ? result.success._tag : result.failure);

const withOrigin = <A, E>(use: (origin: ReturnType<typeof makeOrigin>) => Effect.Effect<A, E, SessionExecutor>) => {
  const origin = makeOrigin(() => ok("{}"));
  return Effect.provideService(use(origin), SessionExecutor, origin.executor);
};

describe("task admission", () => {
  test("asks the schedule for every class the task binds and refuses a task whose second role is closed before any request, claim or debit", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            withOrigin((origin) =>
              Effect.gen(function* () {
                const budget = budgetOf();
                const asked: Array<Classes> = [];
                const schedule = (classes: Classes) => {
                  asked.push(classes);
                  return closedFor("invite")(classes);
                };
                const refused = yield* dispatchTask(journal, budget, taskOf([send, invite, send]), schedule);
                expect(decided(refused.decision)).toEqual({ _tag: "OutsideSchedule", closed: "invite" });
                expect(asked).toEqual([["message", "invite"]]);
                expect(origin.sent()).toEqual([]);
                expect(yield* journal.claims).toEqual([]);
                expect(yield* journal.balances("account-a", budget, send)).toMatchObject({ class: { spent: 0 }, route: { spent: 0 }, day: { spent: 0 } });
                const admitted = yield* dispatchTask(journal, budget, taskOf([send, invite]), closedFor("connect"));
                expect(decided(admitted.decision)).toBe("Admit");
                expect(origin.sent().map(({ request }) => request.operation)).toEqual(["message.send", "invite.invite"]);
              }),
            ),
          fresh,
        ),
      ),
    );
  });

  test("sums the cost vector per class, route and day across roles and names the first short key with its known reset", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const task = taskOf([
                { ...send, weight: 2 },
                { ...send, weight: 1 },
              ]);
              const decide = (budget: Budget) =>
                Effect.map(journal.balances("account-a", budget, send), (balances) => {
                  const result = admitTask(task, { at: DateTime.makeUnsafe(start), budget, schedule: () => Result.succeed("open"), balances: () => balances });
                  return Result.isSuccess(result) ? result.success._tag : `${result.failure._tag} ${result.failure.key} ${result.failure.name} ${iso(result.failure.resetAt)}`;
                });
              expect(
                yield* Effect.forEach([budgetOf({ classLimit: 3, routeLimit: 2, dayLimit: 2 }), budgetOf({ classLimit: 2 }), budgetOf({ routeLimit: 1 }), budgetOf({ dayLimit: 1 })], decide),
              ).toEqual(["Admit", "Short class message 2026-12-10T10:00:00.000Z", "Short route send null", "Short day null 2026-12-11T00:00:00.000Z"]);
            }),
          fresh,
        ),
      ),
    );
  });

  test("a mirror answer within its maximum age passes outside the times and charges nothing, and fresh: true is refused", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            withOrigin((origin) =>
              Effect.gen(function* () {
                const budget = budgetOf();
                const closed = closedFor("message");
                const mirrored = yield* dispatchTask(journal, budget, taskOf([send], { answer: "mirror" }), closed);
                const forced = yield* dispatchTask(journal, budget, taskOf([send], { answer: "mirror", fresh: true }), closed);
                expect([decided(mirrored.decision), decided(forced.decision)]).toEqual(["Mirror", { _tag: "OutsideSchedule", closed: "message" }]);
                expect(origin.sent()).toEqual([]);
                expect(yield* journal.claims).toEqual([]);
              }),
            ),
          fresh,
        ),
      ),
    );
  });
});

describe("limit show", () => {
  test("names per key the configured limit with its revision, the effective limit under a half share, the spent count, the scope and the reset", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            withOrigin((origin) =>
              Effect.gen(function* () {
                const budget = budgetOf({ classLimit: 8 });
                const open = () => Result.succeed("open");
                yield* journal.setShare("account-a", "class", "message", 1, 2);
                const results = yield* Effect.forEach([1, 2, 3, 4, 5], () => dispatchTask(journal, budget, taskOf([send]), open));
                const outcomes = results.map(({ decision }) => (Result.isSuccess(decision) ? decision.success._tag : `${decision.failure.key} ${decision.failure.name} shared ${decision.failure.shared} ${iso(decision.failure.resetAt)}`));
                expect(outcomes).toEqual(["Admit", "Admit", "Admit", "Admit", "class message shared true 2026-12-10T10:00:00.000Z"]);
                expect(origin.mutations()).toBe(4);
                const rows = limitShow({
                  at: DateTime.makeUnsafe(start),
                  budget,
                  names: send,
                  balances: yield* journal.balances("account-a", budget, send),
                  revisions: { class: "class-rev-1", route: "route-rev-1", day: "day-rev-1" },
                });
                expect(rows.map((row) => ({ ...row, resetAt: iso(row.resetAt) }))).toEqual([
                  { key: "class", name: "message", configured: { limit: 8, revision: "class-rev-1" }, effective: 4, shared: true, spent: 4, remaining: 0, scope: "install", resetAt: "2026-12-10T10:00:00.000Z" },
                  { key: "route", name: "send", configured: { limit: 10, revision: "route-rev-1" }, effective: 10, shared: false, spent: 4, remaining: 6, scope: "install", resetAt: null },
                  { key: "day", name: null, configured: { limit: 100, revision: "day-rev-1" }, effective: 100, shared: false, spent: 4, remaining: 96, scope: "install", resetAt: "2026-12-11T00:00:00.000Z" },
                ]);
              }),
            ),
          fresh,
        ),
      ),
    );
  });

  test("after one write through the dispatcher shows the remaining allowance per key, the revision and the resets of the class's UTC day and the account's local day", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = yield* budgetIn("Europe/Berlin", { classLimit: 10, classPeriod: "utcDay", routeLimit: 10, dayLimit: 100 });
              const origin = makeOrigin(site());
              const dispatcher = yield* makeDispatcher<typeof sendTool>(journal, settingsOf(limitsOf(), always, "Europe/Berlin"), { message_send: writeBinding }, session).pipe(
                Effect.provideService(ExecutorLease, fixedLease(origin.executor)),
                Effect.provide(Digest.layerWebCrypto),
              );
              const sent = yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: sendTool.name, input: { text: "hello" } }), ({ value }) => value));
              const rows = yield* showLimits(journal, budget, session.account, writeBinding, { class: "class-rev-1", route: "route-rev-1", day: "day-rev-1" });
              return { sent: Result.isSuccess(sent), mutations: origin.mutations(), rows: rows.map((row) => ({ key: row.key, remaining: row.remaining, revision: row.configured.revision, resetAt: iso(row.resetAt) })) };
            }).pipe(Effect.provide(layerZones)),
          fresh,
        ).pipe(
          Effect.map((observed) =>
            expect(observed).toEqual({
              sent: true,
              mutations: 1,
              rows: [
                { key: "class", remaining: 9, revision: "class-rev-1", resetAt: "2026-12-11T00:00:00.000Z" },
                { key: "route", remaining: 7, revision: "route-rev-1", resetAt: null },
                { key: "day", remaining: 97, revision: "day-rev-1", resetAt: "2026-12-10T23:00:00.000Z" },
              ],
            }),
          ),
        ),
      ),
    );
  });
});
