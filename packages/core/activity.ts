import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { ActivityChange, ActivityPage, MadeBy } from "@ownmcp.dev/contracts/settings";
import { Effect, Option, Schema } from "effect";
import type { SqlClient } from "effect/sql";
import { registrationIn } from "./grant.ts";
import { type LimitChangeRow, limitReceipt } from "./limit-store.ts";
import type { Rule } from "./schedule.ts";
import { type Actor, type InputInvalid, localOwner, type ScheduleChangeRow, scheduleReceipt } from "./schedule-store.ts";

export type CursorExpired = Extract<CatalogError, { readonly _tag: "CursorExpired" }>;

export interface ActivityRequest {
  readonly account: string;
  readonly limit: number;
  readonly cursor?: string;
}

const Next = Schema.NullOr(Schema.String);

const Cursor = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(
      Schema.Struct({
        reader: Schema.Struct({ principal: Schema.String, entry: Schema.String }),
        generations: Schema.Struct({ limits: Schema.String, schedule: Schema.String }),
        next: Schema.Struct({ limits: Next, schedule: Next }),
      }),
    ),
  ),
);

type Generations = (typeof Cursor.Type)["generations"];

type Values<V> = { readonly prior: V; readonly next: V } | { readonly prior: null; readonly next: null };

type Headed = { readonly head: number | null };

type LimitRow = LimitChangeRow & Headed & Values<number>;

type RuleRow = Omit<ScheduleChangeRow, "action" | "rule"> & { readonly action: "setRule" | "restore"; readonly rule: string } & Headed & Values<string>;

type AggregateRow = Omit<ScheduleChangeRow, "action" | "rule"> & { readonly action: "replace" | "off"; readonly rule: null };

type ScheduleRow = RuleRow | AggregateRow;

const invalidCursor = (text: string): InputInvalid => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: ["/cursor"] });

const expired: CursorExpired = { _tag: "CursorExpired" };

const same = (one: Actor, other: Actor) => one.principal === other.principal && one.entry === other.entry;

const named = ({ principal, entry }: Actor): MadeBy => {
  const registration = entry === "tailscale" ? registrationIn(principal) : undefined;
  if (registration !== undefined) return { kind: "registration", ...registration };
  return entry === "stdio" ? { kind: "assistant", profile: principal } : { kind: "otherAssistant" };
};

const madeBy = (reader: Actor, writer: Actor): MadeBy => {
  if (writer.entry === localOwner.entry) return { kind: "owner" };
  return reader.entry === localOwner.entry || same(reader, writer) ? named(writer) : { kind: "otherAssistant" };
};

const limitChange = (reader: Actor, stamp: string, row: LimitRow): ActivityChange => {
  const { principal, entry, history: _, ...receipt } = limitReceipt(stamp, row);
  const change = { ...receipt, setting: "limit" as const, by: madeBy(reader, { principal, entry }) };
  if (row.prior === null) return { ...change, history: "capacity" };
  return { ...change, history: "retained", values: { before: row.prior, after: row.next }, isHead: row.after === row.head };
};

export const makeActivity = (sql: SqlClient.SqlClient, rule: Schema.Codec<Rule, unknown>) => {
  const decodeRule = (value: string) => Effect.orDie(Schema.decodeUnknownEffect(Schema.fromJsonString(rule))(value));

  const scheduleChange = (reader: Actor, stamp: string, row: ScheduleRow): Effect.Effect<ActivityChange> =>
    Effect.gen(function* () {
      const { principal, entry, history: _, ...receipt } = scheduleReceipt(stamp, row);
      const change = { ...receipt, setting: "schedule" as const, by: madeBy(reader, { principal, entry }) };
      if (row.rule === null) return { ...change, action: row.action, ruleId: null, history: "unsupported" };
      const target = { ...change, action: row.action, ruleId: row.rule };
      if (row.prior === null) return { ...target, history: "capacity" };
      return { ...target, history: "retained", values: { before: yield* decodeRule(row.prior), after: yield* decodeRule(row.next) }, isHead: row.after === row.head };
    });

  const generations = Effect.gen(function* () {
    const [row] = yield* sql<Generations>`SELECT (SELECT generation FROM limit_meta WHERE id = 1) AS limits, (SELECT generation FROM schedule_meta WHERE id = 1) AS schedule`;
    return row === undefined ? yield* Effect.die(new Error("The settings file holds no store generation.")) : row;
  });

  const limitRows = (account: string, from: string | null, count: number) =>
    sql<LimitRow>`SELECT c.id, c.account, c.key, c.name, c.action, c.before, c.after, c.principal, c.entry, c.at, c.history, c.reverses, p.prior, p.next, s.revision AS head
      FROM limit_change c LEFT JOIN limit_pair p ON p.change = c.id LEFT JOIN limit_setting s ON s.account = c.account AND s.key = c.key AND s.name = c.name
      WHERE c.account = ${account} AND (${from} IS NULL OR c.rowid <= (SELECT rowid FROM limit_change WHERE id = ${from})) ORDER BY c.rowid DESC LIMIT ${count}`;

  const scheduleRows = (account: string, from: string | null, count: number) =>
    sql<ScheduleRow>`SELECT c.id, c.account, c.rule, c.action, c.before, c.after, c.principal, c.entry, c.at, c.history, c.reverses, p.prior, p.next, r.revision AS head
      FROM schedule_change c LEFT JOIN schedule_pair p ON p.change = c.id LEFT JOIN schedule_rule r ON r.account = c.account AND r.id = c.rule
      WHERE c.account = ${account} AND (${from} IS NULL OR c.rowid <= (SELECT rowid FROM schedule_change WHERE id = ${from})) ORDER BY c.rowid DESC LIMIT ${count}`;

  const resumed = <Row extends { readonly id: string }, E>(rows: (from: string | null) => Effect.Effect<ReadonlyArray<Row>, E>, next: string | null | undefined): Effect.Effect<ReadonlyArray<Row>, E | InputInvalid> => {
    if (next === undefined) return rows(null);
    if (next === null) return Effect.succeed([]);
    return Effect.flatMap(rows(next), (found) => (found[0]?.id === next ? Effect.succeed(found) : Effect.fail(invalidCursor("The cursor names no change of this account."))));
  };

  const positionOf = (cursor: string | undefined, reader: Actor, current: Generations) =>
    Effect.gen(function* () {
      if (cursor === undefined) return undefined;
      const held = Option.getOrUndefined(Schema.decodeUnknownOption(Cursor)(cursor));
      if (held === undefined) return yield* Effect.fail(invalidCursor("The cursor is malformed."));
      if (!same(held.reader, reader)) return yield* Effect.fail(invalidCursor("The cursor belongs to another caller."));
      if (held.generations.limits !== current.limits || held.generations.schedule !== current.schedule) return yield* Effect.fail(expired);
      return held.next;
    });

  const snapshot = ({ account, limit, cursor }: ActivityRequest, reader: Actor) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* generations;
        const position = yield* positionOf(cursor, reader, current);
        const limits = yield* resumed((from) => limitRows(account, from, limit + 1), position?.limits);
        const schedule = yield* resumed((from) => scheduleRows(account, from, limit + 1), position?.schedule);
        return { current, limits, schedule };
      }),
    );

  const page = (request: ActivityRequest, reader: Actor) =>
    Effect.gen(function* () {
      const { current, limits, schedule } = yield* snapshot(request, reader);
      const changes: Array<ActivityChange> = [];
      let limitAt = 0;
      let scheduleAt = 0;
      while (changes.length < request.limit) {
        const ofLimit = limits[limitAt];
        const ofSchedule = schedule[scheduleAt];
        if (ofLimit !== undefined && (ofSchedule === undefined || ofLimit.at >= ofSchedule.at)) {
          changes.push(limitChange(reader, current.limits, ofLimit));
          limitAt += 1;
        } else if (ofSchedule !== undefined) {
          changes.push(yield* scheduleChange(reader, current.schedule, ofSchedule));
          scheduleAt += 1;
        } else break;
      }
      const next = { limits: limits[limitAt]?.id ?? null, schedule: schedule[scheduleAt]?.id ?? null };
      const ended = next.limits === null && next.schedule === null;
      const shown: ActivityPage = { changes, cursor: ended ? null : Schema.encodeSync(Cursor)({ reader, generations: current, next }) };
      return shown;
    });

  return { page };
};
