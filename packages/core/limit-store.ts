import { Clock, DateTime, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { historyFor, type InstallationHistory, installationHistory } from "./history.ts";
import type { LimitKey } from "./journal.ts";
import type { Actor, InputInvalid, SettingHistoryUnavailable, SettingsConflict } from "./schedule-store.ts";

export const limitMigrations = {
  "2_limits": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE limit_meta (id INTEGER PRIMARY KEY CHECK (id = 1), generation TEXT NOT NULL)`;
    yield* sql`INSERT INTO limit_meta (id, generation) VALUES (1, ${crypto.randomUUID()})`;
    yield* sql`CREATE TABLE limit_setting (account TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, value INTEGER NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (account, key, name))`;
    yield* sql`CREATE TABLE limit_change (id TEXT PRIMARY KEY, account TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('set', 'restore')), before INTEGER NOT NULL, after INTEGER NOT NULL, principal TEXT NOT NULL, entry TEXT NOT NULL, at INTEGER NOT NULL, history TEXT NOT NULL CHECK (history IN ('retained', 'capacity')), reverses TEXT)`;
    yield* sql`CREATE TABLE limit_pair (change TEXT PRIMARY KEY REFERENCES limit_change (id), account TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, prior INTEGER NOT NULL, next INTEGER NOT NULL)`;
    yield* sql`CREATE INDEX limit_pair_target ON limit_pair (account, key, name)`;
  }),
};

export interface LimitTarget {
  readonly account: string;
  readonly key: LimitKey;
  readonly name: string | null;
}

export interface Bounds {
  readonly initial: number;
  readonly maximum: number;
}

export interface LimitStoreOptions {
  readonly pairLimit: number;
  readonly installation?: InstallationHistory;
  readonly boundsOf: (target: LimitTarget) => Bounds;
}

export interface LimitEdit extends LimitTarget {
  readonly limit: number;
  readonly expectedRevision: string;
}

export interface LimitRestore extends LimitTarget {
  readonly expectedRevision: string;
  readonly reverses: string;
  readonly limit?: number;
}

export type LimitAction = "set" | "restore";
export type LimitHistory = "retained" | "capacity";

export interface LimitReceipt extends LimitTarget {
  readonly change: string;
  readonly action: LimitAction;
  readonly before: string;
  readonly after: string;
  readonly principal: string;
  readonly entry: string;
  readonly at: DateTime.Utc;
  readonly history: LimitHistory;
  readonly reverses: string | null;
}

export type LimitChange = { readonly status: "unchanged"; readonly revision: string } | { readonly status: "applied"; readonly revision: string; readonly limit: number; readonly receipt: LimitReceipt };

export interface Configured {
  readonly limit: number;
  readonly revision: string;
}

type Current = { readonly value: number; readonly revision: number };

export type LimitChangeRow = {
  readonly id: string;
  readonly account: string;
  readonly key: LimitKey;
  readonly name: string;
  readonly action: LimitAction;
  readonly before: number;
  readonly after: number;
  readonly principal: string;
  readonly entry: string;
  readonly at: number;
  readonly history: LimitHistory;
  readonly reverses: string | null;
};

const conflict = () => Effect.fail<SettingsConflict>({ _tag: "SettingsConflict", read: "limit show" });

const refused = (text: string): InputInvalid => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: ["/limit"], read: "limit show" });

const stored = (name: string | null) => name ?? "";

const part = (text: string) => encodeURIComponent(text).replaceAll(".", "%2E");

const tokenOf = (stamp: string, target: LimitTarget, revision: number) => `${stamp}.${revision}.${target.key}.${part(target.name ?? "")}.${part(target.account)}`;

export const limitReceipt = (stamp: string, row: LimitChangeRow): LimitReceipt => {
  const target: LimitTarget = { account: row.account, key: row.key, name: row.name === "" ? null : row.name };
  return {
    ...target,
    change: row.id,
    action: row.action,
    before: tokenOf(stamp, target, row.before),
    after: tokenOf(stamp, target, row.after),
    principal: row.principal,
    entry: row.entry,
    at: DateTime.makeUnsafe(row.at),
    history: row.history,
    reverses: row.reverses,
  };
};

export const makeLimitStore = (sql: SqlClient.SqlClient, options: LimitStoreOptions) => {
  const generation = Effect.map(sql<{ readonly generation: string }>`SELECT generation FROM limit_meta WHERE id = 1`, (rows) => rows[0]?.generation ?? "");

  const current = (target: LimitTarget) =>
    Effect.map(
      sql<Current>`SELECT value, revision FROM limit_setting WHERE account = ${target.account} AND key = ${target.key} AND name = ${stored(target.name)}`,
      ([row]): Current => row ?? { value: options.boundsOf(target).initial, revision: 0 },
    );

  const valid = (target: LimitTarget, limit: number) => {
    const { maximum } = options.boundsOf(target);
    if (!Number.isSafeInteger(limit) || limit < 1) return Effect.fail(refused("The limit is a whole number of at least 1."));
    if (limit > maximum) return Effect.fail(refused(`The limit ${limit} exceeds the maximum ${maximum} of this ${target.key}.`));
    return Effect.void;
  };

  const changed = (stamp: string, actor: Actor, target: LimitTarget, before: Current, value: number, action: LimitAction, reverses: string | null) =>
    Effect.gen(function* () {
      const [pairs] = yield* sql<{ readonly pairs: number }>`SELECT COUNT(*) AS pairs FROM limit_pair WHERE account = ${target.account} AND key = ${target.key} AND name = ${stored(target.name)}`;
      const history: LimitHistory = (pairs?.pairs ?? 0) < options.pairLimit ? yield* historyFor(sql, options.installation ?? installationHistory, String(before.value), String(value)) : "capacity";
      const revision = before.revision + 1;
      yield* sql`INSERT INTO limit_setting (account, key, name, value, revision) VALUES (${target.account}, ${target.key}, ${stored(target.name)}, ${value}, ${revision})
        ON CONFLICT (account, key, name) DO UPDATE SET value = excluded.value, revision = excluded.revision`;
      const row: LimitChangeRow = { id: crypto.randomUUID(), account: target.account, key: target.key, name: stored(target.name), action, before: before.revision, after: revision, principal: actor.principal, entry: actor.entry, at: yield* Clock.currentTimeMillis, history, reverses };
      yield* sql`INSERT INTO limit_change (id, account, key, name, action, before, after, principal, entry, at, history, reverses)
        VALUES (${row.id}, ${row.account}, ${row.key}, ${row.name}, ${row.action}, ${row.before}, ${row.after}, ${row.principal}, ${row.entry}, ${row.at}, ${row.history}, ${row.reverses})`;
      if (history === "retained") yield* sql`INSERT INTO limit_pair (change, account, key, name, prior, next) VALUES (${row.id}, ${row.account}, ${row.key}, ${row.name}, ${before.value}, ${value})`;
      const change: LimitChange = { status: "applied", revision: tokenOf(stamp, target, revision), limit: value, receipt: limitReceipt(stamp, row) };
      return change;
    });

  const show = (target: LimitTarget) =>
    Effect.gen(function* () {
      const stamp = yield* generation;
      const { value, revision } = yield* current(target);
      const configured: Configured = { limit: value, revision: tokenOf(stamp, target, revision) };
      return configured;
    });

  const set = (edit: LimitEdit, actor: Actor) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const stamp = yield* generation;
        const before = yield* current(edit);
        if (tokenOf(stamp, edit, before.revision) !== edit.expectedRevision) return yield* conflict();
        yield* valid(edit, edit.limit);
        if (edit.limit === before.value) {
          const unchanged: LimitChange = { status: "unchanged", revision: edit.expectedRevision };
          return unchanged;
        }
        return yield* changed(stamp, actor, edit, before, edit.limit, "set", null);
      }),
    );

  const restore = (request: LimitRestore, actor: Actor) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const stamp = yield* generation;
        const before = yield* current(request);
        if (tokenOf(stamp, request, before.revision) !== request.expectedRevision) return yield* conflict();
        const [source] = yield* sql<{ readonly after: number }>`SELECT after FROM limit_change WHERE id = ${request.reverses} AND account = ${request.account} AND key = ${request.key} AND name = ${stored(request.name)}`;
        if (source === undefined || source.after !== before.revision) return yield* conflict();
        const [pair] = yield* sql<{ readonly prior: number }>`SELECT prior FROM limit_pair WHERE change = ${request.reverses}`;
        if (pair === undefined) return yield* Effect.fail<SettingHistoryUnavailable>({ _tag: "SettingHistoryUnavailable", read: "limit show" });
        if (request.limit !== undefined && request.limit !== pair.prior) return yield* Effect.fail(refused("The limit differs from the retained prior value."));
        yield* valid(request, pair.prior);
        return yield* changed(stamp, actor, request, before, pair.prior, "restore", request.reverses);
      }),
    );

  const receipts = (account: string) =>
    Effect.gen(function* () {
      const stamp = yield* generation;
      const rows = yield* sql<LimitChangeRow>`SELECT id, account, key, name, action, before, after, principal, entry, at, history, reverses FROM limit_change WHERE account = ${account} ORDER BY at DESC, rowid DESC`;
      return rows.map((row) => limitReceipt(stamp, row));
    });

  const pairOf = (change: string) => Effect.map(sql<{ readonly prior: number; readonly next: number }>`SELECT prior, next FROM limit_pair WHERE change = ${change}`, ([row]) => row);

  const saved = (account: string) =>
    Effect.map(sql<{ readonly key: LimitKey; readonly name: string; readonly limit: number }>`SELECT key, name, value AS "limit" FROM limit_setting WHERE account = ${account}`, (rows) =>
      rows.map(({ key, name, limit }) => ({ key, name: name === "" ? null : name, limit })),
    );

  return { show, saved, set, restore, receipts, pairOf };
};

export type LimitStore = ReturnType<typeof makeLimitStore>;
