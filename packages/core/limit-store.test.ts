import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { migrationsTable } from "../mirror/store.ts";
import { type LimitChange, type LimitStore, type LimitTarget, limitMigrations } from "./limit-store.ts";
import { makeScheduleStore, scheduleMigrations } from "./schedule-store.ts";
import { advance, day, runAt } from "./test/journal-store.ts";
import { type LimitSession, limitsOf, withLimits, withSettings } from "./test/limit-store.ts";
import { client, owner, ruleOf, shape } from "./test/schedule-store.ts";

const scratch = async <A>(use: (directory: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-limit-test-"));
  try {
    return await use(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const account = "account-a";
const fresh = { generation: "fresh" } as const;
const messages: LimitTarget = { account, key: "class", name: "message" };
const daily: LimitTarget = { account, key: "day", name: null };
const reads: LimitTarget = { account, key: "class", name: "read" };
const routedReads: LimitTarget = { account, key: "route", name: "read" };
const foreignMessages: LimitTarget = { account: "account-b", key: "class", name: "message" };
const yields = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, { discard: true });

const run = <A, E>(use: (store: LimitStore) => Effect.Effect<A, E>, session: LimitSession = {}) => scratch((directory) => runAt(withLimits(path.join(directory, "settings.sqlite"), use, { ...fresh, ...session })));

const setTo = (store: LimitStore, target: LimitTarget, limit: number) => Effect.flatMap(store.show(target), ({ revision }) => store.set({ ...target, limit, expectedRevision: revision }, owner));

const receiptOf = (change: LimitChange) => (change.status === "applied" ? change.receipt.change : "");

const restoreOf = (store: LimitStore, target: LimitTarget, reverses: string, limit?: number) =>
  Effect.flatMap(store.show(target), ({ revision }) => store.restore({ ...target, expectedRevision: revision, reverses, ...(limit === undefined ? {} : { limit }) }, owner));

describe("limit store", () => {
  test("a class limit above the maximum returns InputInvalid with the maximum, and the stored limit and revision stay", async () => {
    await run((store) =>
      Effect.gen(function* () {
        const before = yield* store.show(messages);
        const refused = yield* Effect.flip(store.set({ ...messages, limit: 13, expectedRevision: before.revision }, owner));
        expect(refused).toEqual({ _tag: "InputInvalid", details: [{ origin: "core", text: "The limit 13 exceeds the maximum 12 of this class." }], paths: ["/limit"], read: "limit show" });
        expect({ before: before.limit, after: yield* store.show(messages), receipts: (yield* store.receipts(account)).length }).toEqual({ before: 6, after: before, receipts: 0 });
        expect((yield* store.set({ ...messages, limit: 12, expectedRevision: before.revision }, owner)).status).toBe("applied");
      }),
    );
  });

  test("an edit compares the revision before the value, so a stale equal edit conflicts, a current equal edit is unchanged, and an applied edit advances only its target", async () => {
    await run((store) =>
      Effect.gen(function* () {
        const first = yield* store.show(messages);
        const total = yield* store.show(daily);
        const applied = yield* store.set({ ...messages, limit: 10, expectedRevision: first.revision }, owner);
        const stale = yield* Effect.flip(store.set({ ...messages, limit: 10, expectedRevision: first.revision }, client));
        const now = yield* store.show(messages);
        const same = yield* store.set({ ...messages, limit: 10, expectedRevision: now.revision }, client);
        expect({ applied: applied.status, stale, same, now: now.limit, moved: now.revision !== first.revision, total: yield* store.show(daily) }).toEqual({
          applied: "applied",
          stale: { _tag: "SettingsConflict", read: "limit show" },
          same: { status: "unchanged", revision: now.revision },
          now: 10,
          moved: true,
          total,
        });
        const receipts = yield* store.receipts(account);
        expect(receipts.map(({ key, name, action, principal, entry, history }) => ({ key, name, action, principal, entry, history }))).toEqual([{ key: "class", name: "message", action: "set", principal: "local-user", entry: "cli", history: "retained" }]);
      }),
    );
  });

  test("a restore of the first receipt after a restart sets 6 at a fresh revision, keeps the day total, and refuses a mismatching value, another target's receipt, a stale source and a lower maximum", async () => {
    await scratch((directory) =>
      runAt(
        Effect.gen(function* () {
          const file = path.join(directory, "settings.sqlite");
          const first = yield* withLimits(file, (store) => Effect.map(setTo(store, messages, 10), receiptOf), fresh);
          yield* advance(day);
          const outcome = yield* withLimits(file, (store) =>
            Effect.gen(function* () {
              const total = receiptOf(yield* setTo(store, daily, 150));
              const mismatching = yield* Effect.flip(restoreOf(store, messages, first, 7));
              const foreign = yield* Effect.flip(restoreOf(store, messages, total));
              const restored = yield* restoreOf(store, messages, first);
              const afterRestore = { limit: (yield* store.show(messages)).limit, day: (yield* store.show(daily)).limit };
              const second = receiptOf(yield* setTo(store, messages, 10));
              const matching = yield* restoreOf(store, messages, second, 6);
              const third = receiptOf(yield* setTo(store, messages, 10));
              yield* setTo(store, messages, 4);
              yield* setTo(store, messages, 10);
              const stale = yield* Effect.flip(restoreOf(store, messages, third));
              const last = receiptOf(yield* setTo(store, messages, 8));
              return { first, mismatching, foreign, restored, afterRestore, matching: matching.status, stale, last };
            }),
          );
          expect(outcome.mismatching).toMatchObject({ _tag: "InputInvalid", paths: ["/limit"] });
          expect([outcome.foreign, outcome.stale]).toEqual([
            { _tag: "SettingsConflict", read: "limit show" },
            { _tag: "SettingsConflict", read: "limit show" },
          ]);
          expect(outcome.restored.status === "applied" ? { reverses: outcome.restored.receipt.reverses, action: outcome.restored.receipt.action } : outcome.restored).toEqual({ reverses: outcome.first, action: "restore" });
          expect({ afterRestore: outcome.afterRestore, matching: outcome.matching }).toEqual({ afterRestore: { limit: 6, day: 150 }, matching: "applied" });
          const lowered = yield* withLimits(file, (store) => Effect.flip(restoreOf(store, messages, outcome.last)), { maximum: 5 });
          expect(lowered).toEqual({ _tag: "InputInvalid", details: [{ origin: "core", text: "The limit 10 exceeds the maximum 5 of this class." }], paths: ["/limit"], read: "limit show" });
          expect(yield* withLimits(file, (store) => Effect.all([store.show(messages), store.show(daily)]).pipe(Effect.map(([own, total]) => [own.limit, total.limit])))).toEqual([8, 150]);
        }),
      ),
    );
  });

  test("a target at its pair limit commits with history capacity and keeps earlier pairs, another target still retains a pair, and that change cannot be restored", async () => {
    await run(
      (store) =>
        Effect.gen(function* () {
          const changes = [yield* setTo(store, messages, 7), yield* setTo(store, messages, 8), yield* setTo(store, messages, 9), yield* setTo(store, daily, 120)];
          const receipts = changes.flatMap((change) => (change.status === "applied" ? [change.receipt] : []));
          expect(receipts.map(({ key, history }) => `${key} ${history}`)).toEqual(["class retained", "class retained", "class capacity", "day retained"]);
          const pairs = yield* Effect.forEach(receipts, ({ change }) => store.pairOf(change));
          expect(pairs.map((pair) => (pair === undefined ? null : [pair.prior, pair.next]))).toEqual([[6, 7], [7, 8], null, [100, 120]]);
          const unavailable = yield* Effect.flip(restoreOf(store, messages, receipts[2]?.change ?? ""));
          expect(unavailable).toEqual({ _tag: "SettingHistoryUnavailable", read: "limit show" });
          expect((yield* store.show(messages)).limit).toBe(9);
        }),
      { pairLimit: 2 },
    );
  });

  test("a reopened store keeps limits and revisions across time, and a revision of another store generation conflicts", async () => {
    await scratch((directory) =>
      runAt(
        Effect.gen(function* () {
          const file = path.join(directory, "settings.sqlite");
          const other = path.join(directory, "other.sqlite");
          const before = yield* withLimits(file, (store) => Effect.andThen(setTo(store, messages, 10), store.show(messages)), fresh);
          yield* advance(3 * day);
          expect(yield* withLimits(file, (store) => store.show(messages))).toEqual(before);
          yield* withLimits(other, (store) => setTo(store, messages, 9), fresh);
          const foreign = yield* withLimits(other, (store) => Effect.flip(store.set({ ...messages, limit: 11, expectedRevision: before.revision }, owner)));
          expect(foreign).toEqual({ _tag: "SettingsConflict", read: "limit show" });
          expect((yield* withLimits(other, (store) => store.show(messages))).limit).toBe(9);
        }),
      ),
    );
  });

  test("two edits of one class from one revision have one winner, one conflict, one receipt and one revision advance, and a route edited in the same race applies", async () => {
    await run(
      (store) =>
        Effect.gen(function* () {
          const shown = yield* store.show(messages);
          const route = yield* store.show(routedReads);
          const edits = [
            { ...messages, limit: 9, expectedRevision: shown.revision },
            { ...messages, limit: 10, expectedRevision: shown.revision },
            { ...routedReads, limit: 40, expectedRevision: route.revision },
          ];
          const outcomes = yield* Effect.forEach(edits, (edit) => Effect.result(store.set(edit, owner)), { concurrency: edits.length });
          expect(outcomes.map((result) => (result._tag === "Success" ? result.success.status : result.failure._tag)).toSorted()).toEqual(["SettingsConflict", "applied", "applied"]);
          const now = yield* store.show(messages);
          const winner = outcomes.slice(0, 2).flatMap((result) => (result._tag === "Success" ? [result.success] : []));
          const receipts = yield* store.receipts(account);
          const classReceipts = receipts.filter(({ key }) => key === "class");
          expect({ winners: winner.map(({ revision }) => revision), classReceipts: classReceipts.map(({ before, after }) => [before, after]), routes: receipts.filter(({ key }) => key === "route").length, route: (yield* store.show(routedReads)).limit }).toEqual({
            winners: [now.revision],
            classReceipts: [[shown.revision, now.revision]],
            routes: 1,
            route: 40,
          });
          expect([9, 10]).toContain(now.limit);
        }),
      { afterRead: yields },
    );
  });

  test("a restore with the revision read before its source change conflicts and changes nothing, and the same restore with the current revision applies", async () => {
    await run((store) =>
      Effect.gen(function* () {
        const before = yield* store.show(messages);
        const source = receiptOf(yield* store.set({ ...messages, limit: 10, expectedRevision: before.revision }, owner));
        const current = yield* store.show(messages);
        const stale = yield* Effect.flip(store.restore({ ...messages, expectedRevision: before.revision, reverses: source }, owner));
        expect({ stale, after: yield* store.show(messages), receipts: (yield* store.receipts(account)).length }).toEqual({ stale: { _tag: "SettingsConflict", read: "limit show" }, after: current, receipts: 1 });
        const restored = yield* store.restore({ ...messages, expectedRevision: current.revision, reverses: source }, owner);
        expect({ restored: restored.status, limit: (yield* store.show(messages)).limit }).toEqual({ restored: "applied", limit: 6 });
      }),
    );
  });

  test("targets that differ only in account, key or name hold distinct revisions at the same count, and a set or restore with another target's revision conflicts and changes nothing", async () => {
    await run((store) =>
      Effect.gen(function* () {
        const targets = [messages, reads, routedReads, foreignMessages];
        const sources = yield* Effect.forEach(targets, (target) => Effect.map(setTo(store, target, target.key === "route" ? 40 : 8), receiptOf));
        const shown = yield* Effect.forEach(targets, (target) => store.show(target));
        expect(new Set(shown.map(({ revision }) => revision)).size).toBe(targets.length);
        const receipts = Effect.map(Effect.all([store.receipts(account), store.receipts("account-b")]), ([own, foreign]) => own.length + foreign.length);
        const counted = yield* receipts;
        const pairs = [
          [0, 3],
          [3, 0],
          [1, 2],
          [2, 1],
          [0, 1],
          [1, 0],
        ] as const;
        const refused = yield* Effect.forEach(pairs, ([own, other]) =>
          Effect.gen(function* () {
            const target = targets[own] ?? messages;
            const expectedRevision = shown[other]?.revision ?? "";
            const set = yield* Effect.flip(store.set({ ...target, limit: target.key === "route" ? 50 : 9, expectedRevision }, owner));
            const restore = yield* Effect.flip(store.restore({ ...target, expectedRevision, reverses: sources[own] ?? "" }, owner));
            return [set._tag, restore._tag];
          }),
        );
        expect(refused.map((tags) => tags.join(" "))).toEqual(pairs.map(() => "SettingsConflict SettingsConflict"));
        expect({ shown: yield* Effect.forEach(targets, (target) => store.show(target)), receipts: yield* receipts }).toEqual({ shown, receipts: counted });
      }),
    );
  });

  test("a settings file opened for schedules gains migration 2 for limits on a combined open, keeps the schedule value, revision and generation, and serves both stores after another reopen, and a fresh combined file holds migrations 1 and 2", async () => {
    const combined = { ...scheduleMigrations, ...limitMigrations };
    const migrationsOf = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly migration_id: number; readonly name: string }>`SELECT migration_id, name FROM ${sql(migrationsTable)} ORDER BY rowid`, (rows) => rows.map(({ migration_id, name }) => `${migration_id} ${name}`));
    const generationOf = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly generation: string }>`SELECT generation FROM schedule_meta WHERE id = 1`, (rows) => rows[0]?.generation);
    const schedulesOf = (sql: SqlClient.SqlClient) => makeScheduleStore(sql, shape, { pairLimit: 32 });
    await scratch((directory) =>
      runAt(
        Effect.gen(function* () {
          const file = path.join(directory, "settings.sqlite");
          const stored = yield* withSettings(file, scheduleMigrations, "fresh", (sql) =>
            Effect.gen(function* () {
              const schedules = schedulesOf(sql);
              const empty = yield* schedules.show(account);
              yield* schedules.replace({ account, rules: [{ rule: ruleOf() }], expectedRevision: empty.revision }, owner);
              return { view: yield* schedules.show(account), generation: yield* generationOf(sql), migrations: yield* migrationsOf(sql) };
            }),
          );
          const upgraded = yield* withSettings(file, combined, "retained", (sql) =>
            Effect.gen(function* () {
              const schedules = schedulesOf(sql);
              const view = yield* schedules.show(account);
              const kept = { view, generation: yield* generationOf(sql), migrations: yield* migrationsOf(sql) };
              const limit = yield* setTo(limitsOf(sql), messages, 10);
              const rule = view.rules[0];
              const edited = yield* schedules.setRule({ account, ruleId: rule?.id ?? "", rule: ruleOf({ end: "17:00" }), expectedRevision: rule?.revision ?? "" }, owner);
              return { kept, statuses: [limit.status, edited.status] };
            }),
          );
          expect({ stored: stored.migrations, kept: upgraded.kept, statuses: upgraded.statuses }).toEqual({ stored: ["1 schedule"], kept: { ...stored, migrations: ["1 schedule", "2 limits"] }, statuses: ["applied", "applied"] });
          const reopened = yield* withSettings(file, combined, "retained", (sql) =>
            Effect.gen(function* () {
              const schedules = schedulesOf(sql);
              const limits = limitsOf(sql);
              const shown = { limit: (yield* limits.show(messages)).limit, end: (yield* schedules.show(account)).rules.map(({ rule }) => rule.end) };
              const limit = yield* setTo(limits, messages, 8);
              const off = yield* schedules.off({ account, expectedRevision: (yield* schedules.show(account)).revision }, owner);
              return { shown, statuses: [limit.status, off.status], limit: (yield* limits.show(messages)).limit, on: (yield* schedules.show(account)).on };
            }),
          );
          expect(reopened).toEqual({ shown: { limit: 10, end: ["17:00"] }, statuses: ["applied", "applied"], limit: 8, on: false });
          expect(yield* withSettings(path.join(directory, "combined.sqlite"), combined, "fresh", migrationsOf)).toEqual(["1 schedule", "2 limits"]);
        }),
      ),
    );
  });
});
