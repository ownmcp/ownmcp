import { type CatalogError, invalidInput } from "@ownmcp.dev/contracts/errors";
import { Clock, DateTime, Effect, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { historyFor, type InstallationHistory, installationHistory } from "./history.ts";

export const scheduleMigrations = {
  "1_schedule": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE schedule_meta (id INTEGER PRIMARY KEY CHECK (id = 1), generation TEXT NOT NULL)`;
    yield* sql`INSERT INTO schedule_meta (id, generation) VALUES (1, ${crypto.randomUUID()})`;
    yield* sql`CREATE TABLE schedule (account TEXT PRIMARY KEY, active INTEGER NOT NULL CHECK (active IN (0, 1)), closed_dates TEXT NOT NULL, revision INTEGER NOT NULL, next_rule INTEGER NOT NULL)`;
    yield* sql`CREATE TABLE schedule_rule (account TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (account, id))`;
    yield* sql`CREATE TABLE schedule_change (id TEXT PRIMARY KEY, account TEXT NOT NULL, rule TEXT, action TEXT NOT NULL, before INTEGER NOT NULL, after INTEGER NOT NULL, principal TEXT NOT NULL, entry TEXT NOT NULL, at INTEGER NOT NULL, history TEXT NOT NULL CHECK (history IN ('retained', 'capacity', 'none')), reverses TEXT)`;
    yield* sql`CREATE TABLE schedule_pair (change TEXT PRIMARY KEY REFERENCES schedule_change (id), account TEXT NOT NULL, rule TEXT NOT NULL, prior TEXT NOT NULL, next TEXT NOT NULL)`;
    yield* sql`CREATE INDEX schedule_pair_target ON schedule_pair (account, rule)`;
  }),
};

type Member<C extends CatalogError["_tag"]> = Extract<CatalogError, { readonly _tag: C }>;

export type InputInvalid = Member<"InputInvalid">;
export type SettingsConflict = Member<"SettingsConflict">;
export type SettingHistoryUnavailable = Member<"SettingHistoryUnavailable">;

export interface ScheduleShape<R, I> {
  readonly rule: Schema.Codec<R, I>;
  readonly closedDates: Schema.Codec<ReadonlyArray<string>, ReadonlyArray<string>>;
}

export interface Actor {
  readonly principal: string;
  readonly entry: string;
}

export const localOwner: Actor = { principal: "local-user", entry: "local" };

export type Action = "setRule" | "replace" | "off" | "restore";
export type History = "retained" | "capacity" | "unsupported";

type StoredHistory = "retained" | "capacity" | "none";

export interface Receipt {
  readonly change: string;
  readonly action: Action;
  readonly account: string;
  readonly ruleId: string | null;
  readonly before: string;
  readonly after: string;
  readonly principal: string;
  readonly entry: string;
  readonly at: DateTime.Utc;
  readonly history: History;
  readonly reverses: string | null;
}

export interface RuleEntry<R> {
  readonly id: string;
  readonly revision: string;
  readonly rule: R;
}

export interface ScheduleView<R> {
  readonly account: string;
  readonly on: boolean;
  readonly closedDates: ReadonlyArray<string>;
  readonly rules: ReadonlyArray<RuleEntry<R>>;
  readonly revision: string;
}

export type Change<R = unknown> =
  | { readonly status: "unchanged"; readonly revision: string }
  | { readonly status: "applied"; readonly revision: string; readonly rule: RuleEntry<R>; readonly receipt: Receipt }
  | { readonly status: "applied"; readonly revision: string; readonly schedule: ScheduleView<R>; readonly receipt: Receipt };

export interface RuleEdit<I> {
  readonly account: string;
  readonly ruleId: string;
  readonly rule: I;
  readonly expectedRevision: string;
}

export interface Replacement<I> {
  readonly account: string;
  readonly rules: ReadonlyArray<{ readonly id?: string; readonly rule: I }>;
  readonly expectedRevision: string;
  readonly on?: boolean;
  readonly closedDates?: ReadonlyArray<string>;
}

export interface Off {
  readonly account: string;
  readonly expectedRevision: string;
}

export interface Restore<I> {
  readonly account: string;
  readonly ruleId: string;
  readonly expectedRevision: string;
  readonly reverses: string;
  readonly rule?: I;
}

export interface StoreOptions {
  readonly pairLimit: number;
  readonly installation?: InstallationHistory;
}

type StoredRule = { readonly id: string; readonly value: string; readonly revision: number };

type State = {
  readonly on: boolean;
  readonly closedDates: ReadonlyArray<string>;
  readonly revision: number;
  readonly nextRule: number;
  readonly rules: ReadonlyArray<StoredRule>;
};

export type ScheduleChangeRow = {
  readonly id: string;
  readonly account: string;
  readonly rule: string | null;
  readonly action: Action;
  readonly before: number;
  readonly after: number;
  readonly principal: string;
  readonly entry: string;
  readonly at: number;
  readonly history: StoredHistory;
  readonly reverses: string | null;
};

const tokenOf = (stamp: string, account: string, ruleId: string | null, revision: number) => `${stamp}.${revision}.${ruleId ?? "-"}.${account}`;

export const scheduleReceipt = (stamp: string, row: ScheduleChangeRow): Receipt => {
  const aggregate = row.action === "replace" || row.action === "off";
  const target = aggregate ? null : row.rule;
  return {
    change: row.id,
    action: row.action,
    account: row.account,
    ruleId: row.rule,
    before: tokenOf(stamp, row.account, target, row.before),
    after: tokenOf(stamp, row.account, target, row.after),
    principal: row.principal,
    entry: row.entry,
    at: DateTime.makeUnsafe(row.at),
    history: row.history === "none" ? "unsupported" : row.history,
    reverses: row.reverses,
  };
};

const conflict = () => Effect.fail<SettingsConflict>({ _tag: "SettingsConflict", read: "schedule show" });

const located = (prefix: string, error: Schema.SchemaError): InputInvalid => {
  const refused = invalidInput(error);
  return { ...refused, paths: (refused.paths ?? []).map((path) => `${prefix}${path}`) };
};

const refusedAt = (path: string, text: string): InputInvalid => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: [path] });

export const makeScheduleStore = <R, I>(sql: SqlClient.SqlClient, shape: ScheduleShape<R, I>, options: StoreOptions) => {
  const decodeRule = Schema.decodeUnknownResult(shape.rule);
  const encodeRule = Schema.encodeSync(shape.rule);
  const decodeDates = Schema.decodeUnknownResult(shape.closedDates);

  const canonical = (prefix: string, input: unknown) => {
    const decoded = decodeRule(input);
    return Result.isFailure(decoded) ? Result.fail(located(prefix, decoded.failure)) : Result.succeed(JSON.stringify(encodeRule(decoded.success)));
  };

  const generation = Effect.map(sql<{ readonly generation: string }>`SELECT generation FROM schedule_meta WHERE id = 1`, (rows) => rows[0]?.generation ?? "");

  const load = (account: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<{ readonly active: number; readonly closed_dates: string; readonly revision: number; readonly next_rule: number }>`SELECT active, closed_dates, revision, next_rule FROM schedule WHERE account = ${account}`;
        const rules = yield* sql<StoredRule>`SELECT id, value, revision FROM schedule_rule WHERE account = ${account} ORDER BY position`;
        const closedDates: ReadonlyArray<string> = row === undefined ? [] : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)))(row.closed_dates).pipe(Effect.orDie);
        const state: State = { on: row === undefined || row.active === 1, closedDates, revision: row?.revision ?? 0, nextRule: row?.next_rule ?? 1, rules };
        return state;
      }),
    );

  const save = (account: string, state: State) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO schedule (account, active, closed_dates, revision, next_rule) VALUES (${account}, ${state.on ? 1 : 0}, ${JSON.stringify(state.closedDates)}, ${state.revision}, ${state.nextRule})
        ON CONFLICT (account) DO UPDATE SET active = excluded.active, closed_dates = excluded.closed_dates, revision = excluded.revision, next_rule = excluded.next_rule`;
      yield* sql`DELETE FROM schedule_rule WHERE account = ${account}`;
      for (const [position, rule] of state.rules.entries()) {
        yield* sql`INSERT INTO schedule_rule (account, id, position, value, revision) VALUES (${account}, ${rule.id}, ${position}, ${rule.value}, ${rule.revision})`;
      }
    });

  const historyOf = (account: string, ruleId: string, prior: string, next: string) =>
    Effect.flatMap(sql<{ readonly pairs: number }>`SELECT COUNT(*) AS pairs FROM schedule_pair WHERE account = ${account} AND rule = ${ruleId}`, ([row]) =>
      (row?.pairs ?? 0) < options.pairLimit ? historyFor(sql, options.installation ?? installationHistory, prior, next) : Effect.succeed("capacity" as const),
    );

  const commit = (stamp: string, actor: Actor, fields: { readonly account: string; readonly ruleId: string | null; readonly action: Action; readonly before: number; readonly after: number; readonly history: StoredHistory; readonly reverses: string | null; readonly pair?: { readonly prior: string; readonly next: string } }) =>
    Effect.gen(function* () {
      const row: ScheduleChangeRow = { id: crypto.randomUUID(), account: fields.account, rule: fields.ruleId, action: fields.action, before: fields.before, after: fields.after, principal: actor.principal, entry: actor.entry, at: yield* Clock.currentTimeMillis, history: fields.history, reverses: fields.reverses };
      yield* sql`INSERT INTO schedule_change (id, account, rule, action, before, after, principal, entry, at, history, reverses)
        VALUES (${row.id}, ${row.account}, ${row.rule}, ${row.action}, ${row.before}, ${row.after}, ${row.principal}, ${row.entry}, ${row.at}, ${row.history}, ${row.reverses})`;
      if (fields.pair !== undefined && fields.ruleId !== null && fields.history === "retained") {
        yield* sql`INSERT INTO schedule_pair (change, account, rule, prior, next) VALUES (${row.id}, ${row.account}, ${fields.ruleId}, ${fields.pair.prior}, ${fields.pair.next})`;
      }
      return scheduleReceipt(stamp, row);
    });

  const entryOf = (stamp: string, account: string, stored: StoredRule) =>
    Effect.map(Schema.decodeUnknownEffect(Schema.fromJsonString(shape.rule))(stored.value).pipe(Effect.orDie), (rule): RuleEntry<R> => ({ id: stored.id, revision: tokenOf(stamp, account, stored.id, stored.revision), rule }));

  const viewOf = (stamp: string, account: string, state: State) =>
    Effect.map(Effect.forEach(state.rules, (stored) => entryOf(stamp, account, stored)), (rules): ScheduleView<R> => ({ account, on: state.on, closedDates: state.closedDates, rules, revision: tokenOf(stamp, account, null, state.revision) }));

  const show = (account: string) => Effect.flatMap(generation, (stamp) => Effect.flatMap(load(account), (state) => viewOf(stamp, account, state)));

  const saved = (account: string) =>
    Effect.flatMap(generation, (stamp) => Effect.flatMap(load(account), (state) => (state.revision === 0 ? Effect.succeedNone : Effect.asSome(viewOf(stamp, account, state)))));

  const ruleChange = (stamp: string, actor: Actor, account: string, state: State, current: StoredRule, value: string, action: "setRule" | "restore", reverses: string | null) =>
    Effect.gen(function* () {
      const history = yield* historyOf(account, current.id, current.value, value);
      const committed: StoredRule = { id: current.id, value, revision: current.revision + 1 };
      yield* save(account, { ...state, revision: state.revision + 1, rules: state.rules.map((rule) => (rule.id === current.id ? committed : rule)) });
      const receipt = yield* commit(stamp, actor, { account, ruleId: current.id, action, before: current.revision, after: committed.revision, history, reverses, pair: { prior: current.value, next: value } });
      const change: Change<R> = { status: "applied", revision: tokenOf(stamp, account, current.id, committed.revision), rule: yield* entryOf(stamp, account, committed), receipt };
      return change;
    });

  const setRule = (edit: RuleEdit<I>, actor: Actor) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const stamp = yield* generation;
        const state = yield* load(edit.account);
        const current = state.rules.find((rule) => rule.id === edit.ruleId);
        if (current === undefined || tokenOf(stamp, edit.account, current.id, current.revision) !== edit.expectedRevision) return yield* conflict();
        const value = yield* Effect.fromResult(canonical("/rule", edit.rule));
        if (value === current.value) {
          const unchanged: Change<R> = { status: "unchanged", revision: edit.expectedRevision };
          return unchanged;
        }
        return yield* ruleChange(stamp, actor, edit.account, state, current, value, "setRule", null);
      }),
    );

  const replace = (replacement: Replacement<I>, actor: Actor) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const stamp = yield* generation;
        const state = yield* load(replacement.account);
        if (tokenOf(stamp, replacement.account, null, state.revision) !== replacement.expectedRevision) return yield* conflict();
        const closedDates = replacement.closedDates ?? state.closedDates;
        const dates = decodeDates(closedDates);
        if (Result.isFailure(dates)) return yield* Effect.fail(located("/closedDates", dates.failure));
        const known = new Map(state.rules.map((rule) => [rule.id, rule]));
        const seen = new Set<string>();
        let nextRule = state.nextRule;
        const rules: Array<StoredRule> = [];
        for (const [index, entry] of replacement.rules.entries()) {
          const value = yield* Effect.fromResult(canonical(`/rules/${index}/rule`, entry.rule));
          if (entry.id === undefined) {
            rules.push({ id: `r${nextRule}`, value, revision: 1 });
            nextRule += 1;
            continue;
          }
          const retained = known.get(entry.id);
          if (retained === undefined || seen.has(entry.id)) return yield* Effect.fail(refusedAt(`/rules/${index}/id`, "Each retained rule id exists and occurs once."));
          seen.add(entry.id);
          rules.push(value === retained.value ? retained : { id: retained.id, value, revision: retained.revision + 1 });
        }
        const on = replacement.on ?? state.on;
        const same = on === state.on && JSON.stringify(closedDates) === JSON.stringify(state.closedDates) && rules.length === state.rules.length && rules.every((rule, index) => rule === state.rules[index]);
        if (same) {
          const unchanged: Change<R> = { status: "unchanged", revision: replacement.expectedRevision };
          return unchanged;
        }
        const next: State = { on, closedDates, revision: state.revision + 1, nextRule, rules };
        yield* save(replacement.account, next);
        const receipt = yield* commit(stamp, actor, { account: replacement.account, ruleId: null, action: "replace", before: state.revision, after: next.revision, history: "none", reverses: null });
        const change: Change<R> = { status: "applied", revision: tokenOf(stamp, replacement.account, null, next.revision), schedule: yield* viewOf(stamp, replacement.account, next), receipt };
        return change;
      }),
    );

  const off = (request: Off, actor: Actor) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const stamp = yield* generation;
        const state = yield* load(request.account);
        if (tokenOf(stamp, request.account, null, state.revision) !== request.expectedRevision) return yield* conflict();
        if (!state.on) {
          const unchanged: Change<R> = { status: "unchanged", revision: request.expectedRevision };
          return unchanged;
        }
        const next: State = { ...state, on: false, revision: state.revision + 1 };
        yield* save(request.account, next);
        const receipt = yield* commit(stamp, actor, { account: request.account, ruleId: null, action: "off", before: state.revision, after: next.revision, history: "none", reverses: null });
        const change: Change<R> = { status: "applied", revision: tokenOf(stamp, request.account, null, next.revision), schedule: yield* viewOf(stamp, request.account, next), receipt };
        return change;
      }),
    );

  const restore = (request: Restore<I>, actor: Actor) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const stamp = yield* generation;
        const state = yield* load(request.account);
        const current = state.rules.find((rule) => rule.id === request.ruleId);
        if (current === undefined || tokenOf(stamp, request.account, current.id, current.revision) !== request.expectedRevision) return yield* conflict();
        const [source] = yield* sql<{ readonly after: number }>`SELECT after FROM schedule_change WHERE id = ${request.reverses} AND account = ${request.account} AND rule = ${request.ruleId} AND action IN ('setRule', 'restore')`;
        if (source === undefined || source.after !== current.revision) return yield* conflict();
        const [pair] = yield* sql<{ readonly prior: string }>`SELECT prior FROM schedule_pair WHERE change = ${request.reverses}`;
        if (pair === undefined) return yield* Effect.fail<SettingHistoryUnavailable>({ _tag: "SettingHistoryUnavailable", read: "schedule show" });
        if (request.rule !== undefined && (yield* Effect.fromResult(canonical("/rule", request.rule))) !== pair.prior) {
          return yield* Effect.fail(refusedAt("/rule", "The value differs from the retained prior value."));
        }
        const prior = yield* Effect.fromResult(canonical("/rule", JSON.parse(pair.prior)));
        return yield* ruleChange(stamp, actor, request.account, state, current, prior, "restore", request.reverses);
      }),
    );

  const receipts = (account: string) =>
    Effect.gen(function* () {
      const stamp = yield* generation;
      const rows = yield* sql<ScheduleChangeRow>`SELECT id, account, rule, action, before, after, principal, entry, at, history, reverses FROM schedule_change WHERE account = ${account} ORDER BY at DESC, rowid DESC`;
      return rows.map((row) => scheduleReceipt(stamp, row));
    });

  const pairOf = (change: string) =>
    Effect.map(sql<{ readonly prior: string; readonly next: string }>`SELECT prior, next FROM schedule_pair WHERE change = ${change}`, ([row]) => row);

  return { show, saved, setRule, replace, off, restore, receipts, pairOf };
};

export type ScheduleStore<R, I> = ReturnType<typeof makeScheduleStore<R, I>>;
