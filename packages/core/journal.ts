import { Clock, Context, Effect, Latch, Option, Schema, Semaphore } from "effect";
import { SqlClient, type SqlError, type Statement } from "effect/sql";
import { type AttemptExecutor, AttemptRecord } from "@ownmcp.dev/contracts/attempt";
import { HeldReason, type Origin } from "@ownmcp.dev/contracts/errors";
import { LimitKey } from "@ownmcp.dev/contracts/settings";
import type { CursorExpired } from "./activity.ts";
import { arrived, type Call, cameBefore, hinted } from "./call-order.ts";
import { Cooldown } from "./executor.ts";
import { scopedFences } from "./mirror-answers.ts";
import { sendRuling, sendSpans } from "./send-rule.ts";

export const slotSpan = 60_000;
export const contentWindow = 600_000;
export const historySpan = 30 * 86_400_000;
export const renewalHold = 3_600_000;

const longestWindow = 7 * 86_400_000;

export const sealedSpan = 30 * 86_400_000;

export type StoredAttempt = AttemptRecord | { readonly state: "incomplete" };

export type ListedAttempt = { readonly attemptId: string; readonly state: AttemptRecord["state"] };

export type RecordedWrite = ListedAttempt & { readonly tool: string | null; readonly account: string; readonly scope: string; readonly at: number; readonly settledAt: number | null };

export type WritesRequest = { readonly account?: string; readonly limit: number; readonly cursor?: string };

export type RecordedWrites = { readonly writes: ReadonlyArray<RecordedWrite>; readonly cursor: string | null };

const Stored = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    attempt: Schema.Union([AttemptRecord, Schema.Struct({ state: Schema.Literal("absent") }), Schema.Struct({ state: Schema.Literal("incomplete") })]),
    cooldownUntil: Schema.optionalKey(Schema.Number),
  }),
);

const incomplete: StoredAttempt = { state: "incomplete" };

const pending: StoredAttempt = { state: "pending" };

const checkFirst: StoredAttempt = { state: "maybe_committed", retry: "check_first" };

const encodeAttempt = (attempt: StoredAttempt, cooldownUntil?: number) => Schema.encodeSync(Stored)({ v: 1, attempt, ...(cooldownUntil === undefined ? {} : { cooldownUntil }) });

const decodeAttempt = (text: string): StoredAttempt => {
  const { attempt } = Schema.decodeUnknownSync(Stored)(text);
  return attempt.state === "absent" || attempt.state === "incomplete" ? incomplete : attempt;
};

const listedState = (text: string): AttemptRecord["state"] => {
  const { state } = decodeAttempt(text);
  return state === "incomplete" ? "maybe_committed" : state;
};

const cursorExpired: CursorExpired = { _tag: "CursorExpired" };

const newest = { moment: Number.MAX_SAFE_INTEGER, place: 0 };

type WriteRow = { readonly id: string; readonly tool: string | null; readonly account: string; readonly scope: string; readonly attempt: string; readonly moment: number; readonly settled_at: number | null };

type Retry = "as_is" | "never";

export const renewalTable = Effect.flatMap(SqlClient.SqlClient, (sql) => Effect.asVoid(sql`CREATE TABLE renewal (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)`));

export const journalMigrations = {
  "1_journal": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE claim (
      id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      scope TEXT NOT NULL,
      operation TEXT NOT NULL,
      effect TEXT NOT NULL CHECK (effect IN ('read', 'write')),
      identity TEXT,
      intent TEXT,
      repeat_of TEXT UNIQUE,
      origin TEXT NOT NULL,
      class TEXT NOT NULL,
      route TEXT NOT NULL,
      weight INTEGER NOT NULL CHECK (weight > 0),
      requests INTEGER NOT NULL CHECK (requests > 0),
      class_start INTEGER NOT NULL,
      day_start INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('claimed', 'dispatched', 'settled', 'released')),
      outcome TEXT CHECK (outcome IN ('committed', 'rejected', 'maybe_committed', 'not_sent')),
      created_at INTEGER NOT NULL,
      dispatched_at INTEGER,
      settled_at INTEGER
    )`;
    yield* sql`CREATE UNIQUE INDEX claim_intent ON claim (account, scope, intent) WHERE intent IS NOT NULL`;
    yield* sql`CREATE INDEX claim_identity ON claim (account, scope, operation, identity)`;
    yield* sql`CREATE TABLE invalidation (claim TEXT NOT NULL REFERENCES claim (id), entity TEXT NOT NULL, PRIMARY KEY (claim, entity))`;
    yield* sql`CREATE TABLE counter (account TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('class', 'day')), name TEXT NOT NULL, starts INTEGER NOT NULL, spent INTEGER NOT NULL CHECK (spent >= 0), PRIMARY KEY (account, kind, name, starts))`;
    yield* sql`CREATE TABLE slot (account TEXT NOT NULL, route TEXT NOT NULL, place INTEGER NOT NULL, claim TEXT, last_use INTEGER NOT NULL, PRIMARY KEY (account, route, place))`;
    yield* sql`CREATE TABLE share (account TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('class', 'route', 'day')), name TEXT NOT NULL, numerator INTEGER NOT NULL, denominator INTEGER NOT NULL, expires_at INTEGER, CHECK (denominator > 0 AND numerator BETWEEN 0 AND denominator), PRIMARY KEY (account, kind, name))`;
    yield* sql`CREATE TABLE cooldown (account TEXT NOT NULL, origin TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (account, origin))`;
    yield* sql`CREATE TABLE fence (account TEXT NOT NULL, entity TEXT NOT NULL, epoch INTEGER NOT NULL, PRIMARY KEY (account, entity))`;
    yield* sql`CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, operation TEXT NOT NULL, requests INTEGER NOT NULL CHECK (requests > 0), at INTEGER NOT NULL, result TEXT NOT NULL CHECK (result IN ('succeeded', 'platformRefused', 'cooldown', 'sessionLost', 'outcomeUnknown')))`;
    yield* sql`CREATE INDEX history_account ON history (account, at)`;
    yield* sql`CREATE TABLE occurrence (source TEXT NOT NULL, place TEXT NOT NULL, claim TEXT NOT NULL REFERENCES claim (id), disposition TEXT NOT NULL CHECK (disposition IN ('dispatched', 'duplicate')), consumed INTEGER, PRIMARY KEY (source, place))`;
  }),
  "2_spent": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE claim ADD COLUMN held INTEGER NOT NULL DEFAULT 0 CHECK (held >= 0)`;
    yield* sql`ALTER TABLE claim ADD COLUMN spent INTEGER NOT NULL DEFAULT 0 CHECK (spent >= 0)`;
    yield* sql`ALTER TABLE claim ADD COLUMN charged INTEGER NOT NULL DEFAULT 0 CHECK (charged >= 0)`;
    yield* sql`UPDATE claim SET held = requests WHERE state = 'claimed' OR (state = 'dispatched' AND outcome IS NULL)`;
  }),
  "3_attempt": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE claim ADD COLUMN attempt TEXT NOT NULL DEFAULT '{"v":1,"attempt":{"state":"incomplete"}}'`;
  }),
  "4_vector": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE claim_role (
      claim TEXT NOT NULL REFERENCES claim (id),
      role TEXT NOT NULL,
      operation TEXT NOT NULL,
      class TEXT NOT NULL,
      class_start INTEGER NOT NULL,
      route TEXT NOT NULL,
      weight INTEGER NOT NULL CHECK (weight > 0),
      multiplicity INTEGER NOT NULL CHECK (multiplicity >= 0),
      class_units INTEGER NOT NULL CHECK (class_units >= 0),
      attempts INTEGER NOT NULL CHECK (attempts >= 0),
      handoffs INTEGER NOT NULL CHECK (handoffs >= 0),
      used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
      charged INTEGER NOT NULL DEFAULT 0 CHECK (charged >= 0),
      PRIMARY KEY (claim, role)
    )`;
    yield* sql`INSERT INTO claim_role (claim, role, operation, class, class_start, route, weight, multiplicity, class_units, attempts, handoffs, used, charged)
      SELECT id, 'operation', operation, class, class_start, route, weight, 1, weight, requests, requests, spent, charged FROM claim`;
  }),
  "5_tool": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE claim ADD COLUMN tool TEXT`;
  }),
  "6_scope_fence": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR IGNORE INTO invalidation (claim, entity) SELECT claim, substr(entity, 1, instr(entity, ':') - 1) FROM invalidation WHERE instr(entity, ':') > 0`;
  }),
  "7_cooldown_source": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE cooldown ADD COLUMN until_origin TEXT NOT NULL DEFAULT 'unknown'`;
  }),
  "8_taken": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE counter ADD COLUMN taken INTEGER NOT NULL DEFAULT 0 CHECK (taken >= 0)`;
  }),
  "9_renewal": renewalTable,
  "10_open_calls": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE INDEX claim_running ON claim (account) WHERE state = 'dispatched' AND outcome IS NULL`;
    yield* sql`CREATE INDEX claim_waiting ON claim (created_at) WHERE state = 'claimed'`;
  }),
  "11_author_chain": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE author_session (id TEXT PRIMARY KEY, account TEXT NOT NULL, scope TEXT NOT NULL, opened_at INTEGER NOT NULL, ended_at INTEGER)`;
    yield* sql`CREATE TABLE author_action (
      claim TEXT PRIMARY KEY REFERENCES claim (id),
      session TEXT NOT NULL REFERENCES author_session (id),
      after TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      capture TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK (disposition IN ('pending', 'complete', 'lost')),
      UNIQUE (session, after)
    )`;
  }),
  "12_unit": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE claim_role ADD COLUMN unit TEXT NOT NULL DEFAULT 'request' CHECK (unit IN ('request', 'call'))`;
    yield* sql`ALTER TABLE history ADD COLUMN unit TEXT NOT NULL DEFAULT 'request' CHECK (unit IN ('request', 'call'))`;
  }),
  "13_executor": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE claim ADD COLUMN executor TEXT`;
  }),
  "14_content": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE claim ADD COLUMN content TEXT`;
    yield* sql`ALTER TABLE claim ADD COLUMN unique_values TEXT`;
    yield* sql`ALTER TABLE claim ADD COLUMN request TEXT`;
    yield* sql`ALTER TABLE claim ADD COLUMN sent_order INTEGER`;
    yield* sql`CREATE INDEX claim_content ON claim (account, content) WHERE content IS NOT NULL`;
    yield* sql`CREATE INDEX claim_request ON claim (account, request) WHERE request IS NOT NULL`;
    yield* sql`CREATE INDEX claim_sent_order ON claim (sent_order) WHERE sent_order IS NOT NULL`;
    yield* sql`CREATE TABLE former_account (account TEXT NOT NULL, former TEXT NOT NULL, PRIMARY KEY (account, former))`;
    yield* sql`CREATE TABLE held_send (attempt TEXT NOT NULL REFERENCES claim (id), scope TEXT NOT NULL, asked INTEGER NOT NULL, PRIMARY KEY (attempt, scope)) WITHOUT ROWID`;
    yield* sql`CREATE TABLE repeated_send (attempt TEXT NOT NULL, account TEXT NOT NULL, scope TEXT NOT NULL, claim TEXT NOT NULL, PRIMARY KEY (attempt, account, scope)) WITHOUT ROWID`;
    yield* sql`INSERT INTO repeated_send (attempt, account, scope, claim) SELECT repeat_of, account, scope, id FROM claim WHERE repeat_of IS NOT NULL`;
    yield* sql`CREATE TABLE deleted_account (account TEXT PRIMARY KEY, at INTEGER NOT NULL)`;
    yield* sql`CREATE TABLE deleted_intent (seal TEXT NOT NULL, account TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (seal, account))`;
  }),
  "15_deleted_writer": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE deleted_writer (account TEXT NOT NULL, scope TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (account, scope)) WITHOUT ROWID`;
  }),
};

export const renewedAtIn = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly at: number }>`SELECT at FROM renewal`, ([renewal]) => renewal?.at);

export const markRenewed = (sql: SqlClient.SqlClient) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.asVoid(sql`INSERT INTO renewal (id, at) VALUES (1, ${now})`));

export const heldAfterRenewal = ({ start, end }: Window, renewedAt: number, now: number) => {
  const held = renewedAt + renewalHold;
  if (start <= renewedAt) return Math.max(end, held);
  return now < held ? held : undefined;
};

export { LimitKey };

export class LimitReached extends Schema.TaggedError<LimitReached>()("LimitReached", { key: LimitKey, resetAt: Schema.Number, share: Schema.Boolean }) {}
export class ShareExpired extends Schema.TaggedError<ShareExpired>()("ShareExpired", { key: LimitKey }) {}
export class CoolingDown extends Schema.TaggedError<CoolingDown>()("CoolingDown", { ...Cooldown.fields, attempted: Schema.optionalKey(Schema.Literal(true)) }) {}
export class IntentConflict extends Schema.TaggedError<IntentConflict>()("IntentConflict", { claim: Schema.String }) {}
export class RepeatInvalid extends Schema.TaggedError<RepeatInvalid>()("RepeatInvalid", { repeatOf: Schema.String }) {}
export class RepeatOpen extends Schema.TaggedError<RepeatOpen>()("RepeatOpen", { repeatOf: Schema.String, until: Schema.optionalKey(Schema.Number) }) {}
export class AttemptHeld extends Schema.TaggedError<AttemptHeld>()("AttemptHeld", { attempt: Schema.String, reason: HeldReason, at: Schema.optionalKey(Schema.Number), until: Schema.optionalKey(Schema.Number), another: Schema.Boolean }) {}
export class TooSoon extends Schema.TaggedError<TooSoon>()("TooSoon", { until: Schema.Number }) {}
export class NotDispatchable extends Schema.TaggedError<NotDispatchable>()("NotDispatchable", { claim: Schema.String, state: Schema.String }) {}
export class LimitsGone extends Schema.TaggedError<LimitsGone>()("LimitsGone", { claim: Schema.String }) {}
export class NotSettleable extends Schema.TaggedError<NotSettleable>()("NotSettleable", { claim: Schema.String, state: Schema.String }) {}

export type Unique = { readonly [slot: string]: string };

const decodeUnique = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));

export class Admitted extends Context.Service<Admitted, { readonly claim: string; readonly account: string; readonly unique?: Unique; readonly sentBefore?: number }>()("ownmcp/core/Admitted") {}

export interface Content {
  readonly call: Call;
  readonly key: string;
  readonly unique: Unique;
  readonly repeatOf?: string | undefined;
  readonly mayFollow?: true;
}

export type Apart = { readonly [name: string]: number };

export interface HandoffRules {
  readonly content?: Content;
  readonly apart?: Apart;
}

export type ClaimState = "claimed" | "dispatched" | "settled" | "released";
export type Outcome = "committed" | "rejected" | "maybe_committed" | "not_sent";
export type HistoryResult = "succeeded" | "platformRefused" | "cooldown" | "sessionLost" | "outcomeUnknown";
export type Step = "class" | "route" | "day" | "claim" | "position";

export interface Window {
  readonly start: number;
  readonly end: number;
}

export interface Keys {
  readonly class: string;
  readonly route: string;
}

export type Unit = "request" | "call";

export interface RoleReservation extends Keys {
  readonly role: string;
  readonly operation: string;
  readonly weight: number;
  readonly multiplicity: number;
  readonly attempts: number;
  readonly handoffs: number;
  readonly unit?: Unit;
}

export interface Budget {
  readonly classLimit: number;
  readonly classWindow: (at: number) => Window;
  readonly routeLimit: number;
  readonly dayLimit: number;
  readonly dayWindow: (at: number) => Window;
}

export interface Admission {
  readonly account: string;
  readonly scope: string;
  readonly tool: string;
  readonly operation: string;
  readonly effect: "read" | "write";
  readonly origin: string;
  readonly class: string;
  readonly route: string;
  readonly weight: number;
  readonly requests: number;
  readonly identity?: string;
  readonly intent?: string;
  readonly repeatOf?: string;
  readonly equal?: "held" | "repeatable" | "atHandoff";
  readonly invalidates?: ReadonlyArray<string>;
  readonly roles?: ReadonlyArray<RoleReservation>;
}

export type Budgets = Budget | ((keys: Keys) => Budget);

const budgetFor = (budgets: Budgets, keys: Keys) => (typeof budgets === "function" ? budgets(keys) : budgets);

export const reservationsOf = (admission: Admission): readonly [RoleReservation, ...Array<RoleReservation>] => {
  const [first, ...rest] = admission.roles ?? [];
  if (first !== undefined) return [first, ...rest];
  const { operation, class: name, route, weight, requests } = admission;
  return [{ role: "operation", operation, class: name, route, weight, multiplicity: 1, attempts: requests, handoffs: requests }];
};

const grouped = <K extends string>(roles: ReadonlyArray<RoleReservation>, keyOf: (role: RoleReservation) => K, amountOf: (role: RoleReservation) => number) => {
  const sums = new Map<K, { readonly role: RoleReservation; readonly amount: number }>();
  for (const role of roles) {
    const key = keyOf(role);
    const held = sums.get(key);
    sums.set(key, { role: held?.role ?? role, amount: (held?.amount ?? 0) + amountOf(role) });
  }
  return [...sums.values()];
};

const classUnitsOf = (role: RoleReservation) => role.weight * role.multiplicity;

export interface Claim {
  readonly id: string;
  readonly account: string;
  readonly scope: string;
  readonly operation: string;
  readonly state: ClaimState;
  readonly outcome: Outcome | null;
  readonly repeatOf: string | null;
}

export type Entry = { readonly _tag: "Claimed" | "Resumed" | "Duplicate"; readonly claim: Claim };

export type SpentClasses = Readonly<Record<string, number>>;

export type Settlement =
  | { readonly outcome: "committed"; readonly value?: Schema.Json; readonly continuation?: Schema.Json; readonly classes?: SpentClasses }
  | { readonly outcome: "rejected"; readonly retry?: Retry; readonly classes?: SpentClasses; readonly cooldown?: Cooldown }
  | { readonly outcome: "maybe_committed"; readonly classes?: SpentClasses; readonly cooldown?: Cooldown };

const attemptOfSettlement = (claim: string, settlement: Settlement): StoredAttempt => {
  switch (settlement.outcome) {
    case "committed":
      return { state: "committed", receipt: claim, value: settlement.value ?? null, continuation: settlement.continuation ?? null };
    case "rejected":
      return { state: "rejected", retry: settlement.retry ?? "never" };
    case "maybe_committed":
      return checkFirst;
  }
};

export interface Occurrence {
  readonly source: string;
  readonly place: string;
}

export interface Marker {
  readonly occurrence?: Occurrence | undefined;
  readonly tool?: string | undefined;
  readonly executor?: AttemptExecutor | undefined;
  readonly rules?: HandoffRules;
}

export interface HistoryRow {
  readonly account: string;
  readonly operation: string;
  readonly requests: number;
  readonly at: number;
  readonly result: HistoryResult;
  readonly unit?: "call";
}

export type CaptureDisposition = "pending" | "complete" | "lost";

export type ActionReceipt = { readonly id: string; readonly after: string; readonly attempt: StoredAttempt; readonly capture: { readonly id: string; readonly disposition: CaptureDisposition } };

export type Position =
  | { readonly _tag: "Recorded"; readonly receipt: ActionReceipt }
  | { readonly _tag: "Taken"; readonly winner: string }
  | { readonly _tag: "Free" }
  | { readonly _tag: "RepeatOpen"; readonly attempt: string }
  | { readonly _tag: "Unusable"; readonly reason: "unknownSession" | "endedSession" | "unknownPredecessor" | "predecessorRunning" | "invalidRepeat" };

export type SessionOwner = { readonly account: string; readonly scope: string };

export type NamedAction = SessionOwner & { readonly session: string; readonly after: string; readonly tool: string; readonly fingerprint: string; readonly repeatOf?: string };

export type ActionMark = { readonly origin: string; readonly capture: string; readonly invalidates: ReadonlyArray<string> };

export interface JournalOptions {
  readonly at?: (step: Step) => Effect.Effect<void>;
  readonly sealed: (content: string) => string;
}

type ClaimRow = {
  readonly id: string;
  readonly account: string;
  readonly scope: string;
  readonly operation: string;
  readonly effect: "read" | "write";
  readonly identity: string | null;
  readonly state: ClaimState;
  readonly outcome: Outcome | null;
  readonly repeat_of: string | null;
};

type ActionRow = Pick<ClaimRow, "id" | "state" | "outcome" | "repeat_of"> & { readonly after: string; readonly fingerprint: string; readonly capture: string; readonly disposition: CaptureDisposition; readonly attempt: string };

const actionReceiptOf = ({ id, after, attempt, capture, disposition }: ActionRow): ActionReceipt => ({ id, after, attempt: decodeAttempt(attempt), capture: { id: capture, disposition } });

type Waiting = Pick<ClaimRow, "account" | "scope" | "operation" | "identity">;

type CoolingCall = { readonly account: string; readonly origin: string } & ({ readonly effect: "read" } | ({ readonly effect: "write" } & Pick<ClaimRow, "scope" | "operation" | "identity">));

const executorOf = (executor: AttemptExecutor | null) => (executor === null ? {} : { executor });

const claimOf = (row: ClaimRow): Claim => ({ id: row.id, account: row.account, scope: row.scope, operation: row.operation, state: row.state, outcome: row.outcome, repeatOf: row.repeat_of });

const resolved = (row: ClaimRow): Entry => ({ _tag: row.state === "claimed" ? "Resumed" : "Duplicate", claim: claimOf(row) });

const places = (limit: number) => Array.from({ length: Math.max(0, limit) }, (_, place) => place);

export const makeJournal = (sql: SqlClient.SqlClient, { at = () => Effect.void, sealed }: JournalOptions) => {

  const sealOf = (scope: string, intent: string) => sealed(JSON.stringify({ intent, scope }));

  const inUse = sql`(SELECT account FROM claim UNION SELECT account FROM counter UNION SELECT account FROM cooldown)`;

  const lapse = (now: number) =>
    Effect.gen(function* () {
      yield* sql`DELETE FROM deleted_intent WHERE at <= ${now - sealedSpan}`;
      const lapsed = yield* sql<{ readonly account: string }>`SELECT account FROM deleted_account WHERE at <= ${now - sealedSpan}`;
      if (lapsed.length === 0) return;
      const accounts = among(lapsed.map(({ account }) => account));
      const ended = sql`(SELECT id FROM claim WHERE account IN ${accounts} AND ${isOver} AND NOT ${isTelling})`;
      yield* sql`DELETE FROM held_send WHERE attempt IN ${ended}`;
      for (const table of ["claim_role", "occurrence"]) yield* sql`DELETE FROM ${sql.literal(table)} WHERE claim IN ${ended}`;
      yield* sql`DELETE FROM author_session WHERE account IN ${accounts} AND NOT EXISTS (SELECT 1 FROM author_action WHERE author_action.session = author_session.id)`;
      yield* sql`DELETE FROM claim WHERE id IN ${ended}`;
      for (const table of ["slot", "share", "history", "counter"]) yield* sql`DELETE FROM ${sql.literal(table)} WHERE account IN ${accounts}`;
      yield* sql`DELETE FROM former_account WHERE former IN ${accounts}`;
      yield* sql`DELETE FROM cooldown WHERE account IN ${accounts} AND until <= ${now}`;
      yield* sql`DELETE FROM deleted_account WHERE account IN ${accounts} AND account NOT IN ${inUse}`;
    });
  const columns = sql.literal("id, account, scope, operation, effect, identity, state, outcome, repeat_of");

  const claimById = (id: string) => Effect.map(sql<ClaimRow>`SELECT ${columns} FROM claim WHERE id = ${id}`, (rows) => rows[0]);

  const effective = (account: string, kind: LimitKey, name: string, limit: number, now: number) =>
    Effect.gen(function* () {
      const [share] = yield* sql<{ readonly numerator: number; readonly denominator: number; readonly expires_at: number | null }>`SELECT numerator, denominator, expires_at FROM share WHERE account = ${account} AND kind = ${kind} AND name = ${name}`;
      if (share === undefined) return { limit, shared: false };
      if (share.expires_at !== null && share.expires_at <= now) return yield* new ShareExpired({ key: kind });
      return { limit: Math.floor((limit * share.numerator) / share.denominator), shared: true };
    });

  const countedIn = (account: string, kind: "class" | "day", name: string, starts: number) =>
    Effect.map(sql<{ readonly spent: number; readonly taken: number }>`SELECT spent, taken FROM counter WHERE account = ${account} AND kind = ${kind} AND name = ${name} AND starts = ${starts}`, (rows) => rows[0] ?? { spent: 0, taken: 0 });

  const spentIn = (...counter: Parameters<typeof countedIn>) => Effect.map(countedIn(...counter), ({ spent }) => spent);

  const renewedAt = renewedAtIn(sql);

  const heldUntil = (window: Window, now: number) => Effect.map(renewedAt, (at) => (at === undefined ? undefined : heldAfterRenewal(window, at, now)));

  const withHold = <B extends { readonly limit: number; readonly spent: number }>(balance: B, window: Window, now: number) =>
    Effect.map(heldUntil(window, now), (renewedUntil): B & { readonly renewedUntil?: number } => (renewedUntil === undefined ? balance : { ...balance, spent: balance.limit, renewedUntil }));

  const freePlaces = (account: string, route: string, limit: number, now: number) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ readonly place: number; readonly claim: string | null; readonly last_use: number }>`SELECT place, claim, last_use FROM slot WHERE account = ${account} AND route = ${route}`;
      const held = new Map(rows.map((row) => [row.place, row]));
      const free = places(limit).filter((place) => {
        const row = held.get(place);
        return row === undefined || (row.claim === null && row.last_use + slotSpan <= now);
      });
      const busy = places(limit).flatMap((place) => {
        const row = held.get(place);
        return row !== undefined && row.claim === null && row.last_use + slotSpan > now ? [row.last_use + slotSpan] : [];
      });
      return { free, resetAt: busy.length > 0 ? Math.min(...busy) : now + slotSpan };
    });

  const debit = (account: string, kind: "class" | "day", name: string, starts: number, units: number) =>
    sql`INSERT INTO counter (account, kind, name, starts, spent) VALUES (${account}, ${kind}, ${name}, ${starts}, ${units}) ON CONFLICT (account, kind, name, starts) DO UPDATE SET spent = spent + excluded.spent`;

  const routeRoom = (account: string, route: string, requests: number, budget: Budget, now: number) =>
    Effect.gen(function* () {
      const routeLimit = yield* effective(account, "route", route, budget.routeLimit, now);
      const slots = yield* freePlaces(account, route, routeLimit.limit, now);
      if (slots.free.length < requests) return yield* new LimitReached({ key: "route", resetAt: slots.resetAt, share: routeLimit.shared });
      return slots.free.slice(0, requests);
    });

  const dayRoom = (account: string, dayWindow: Window, requests: number, budget: Budget, now: number) =>
    Effect.gen(function* () {
      const dayLimit = yield* effective(account, "day", "", budget.dayLimit, now);
      const renewedUntil = yield* heldUntil(dayWindow, now);
      if (renewedUntil !== undefined) return yield* new LimitReached({ key: "day", resetAt: renewedUntil, share: dayLimit.shared });
      if ((yield* spentIn(account, "day", "", dayWindow.start)) + requests > dayLimit.limit) return yield* new LimitReached({ key: "day", resetAt: dayWindow.end, share: dayLimit.shared });
    });

  const occupy = (account: string, route: string, free: ReadonlyArray<number>, claim: string) =>
    Effect.forEach(free, (place) => sql`INSERT INTO slot (account, route, place, claim, last_use) VALUES (${account}, ${route}, ${place}, ${claim}, 0) ON CONFLICT (account, route, place) DO UPDATE SET claim = excluded.claim`, {
      discard: true,
    });

  const refund = (account: string, dayStart: number, units: number) => sql`UPDATE counter SET spent = spent - ${units} WHERE account = ${account} AND kind = 'day' AND name = '' AND starts = ${dayStart}`;

  const used = (account: string, route: string, claim: string, units: number, now: number) =>
    sql`UPDATE slot SET claim = NULL, last_use = ${now} WHERE account = ${account} AND route = ${route} AND claim = ${claim}
      AND place IN (SELECT place FROM slot WHERE account = ${account} AND route = ${route} AND claim = ${claim} ORDER BY place LIMIT ${units})`;

  type RoleRow = { readonly role: string; readonly class: string; readonly class_start: number; readonly route: string; readonly class_units: number; readonly attempts: number; readonly used: number; readonly charged: number; readonly unit: Unit };

  const rolesOf = (claim: string) => sql<RoleRow>`SELECT role, class, class_start, route, class_units, attempts, used, charged, unit FROM claim_role WHERE claim = ${claim} ORDER BY rowid`;

  const recorded = ({ account, operation, requests, result, unit }: Omit<HistoryRow, "at">, now: number) =>
    sql`INSERT INTO history (account, operation, requests, at, result, unit) VALUES (${account}, ${operation}, ${requests}, ${now}, ${result}, ${unit ?? "request"})`;

  const accounted = (claim: string, result: HistoryResult, now: number) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{ readonly account: string; readonly operation: string; readonly held: number; readonly spent: number; readonly charged: number; readonly day_start: number }>`SELECT account, operation, held, spent, charged, day_start FROM claim WHERE id = ${claim}`;
      if (row === undefined || row.spent <= row.charged) return;
      const units = row.spent - row.charged;
      const taken = Math.min(units, row.held);
      let left = taken;
      let calls = 0;
      for (const role of yield* rolesOf(claim)) {
        if (role.unit === "call") calls += role.used - role.charged;
        const stamped = Math.min(role.used - role.charged, left);
        if (stamped > 0) yield* used(row.account, role.route, claim, stamped, now);
        left -= Math.max(stamped, 0);
        yield* sql`UPDATE claim_role SET charged = used WHERE claim = ${claim} AND role = ${role.role}`;
      }
      if (units > taken) yield* debit(row.account, "day", "", row.day_start, units - taken);
      yield* sql`UPDATE claim SET held = held - ${taken}, charged = spent WHERE id = ${claim}`;
      const { account, operation } = row;
      if (units > calls) yield* recorded({ account, operation, requests: units - calls, result }, now);
      if (calls > 0) yield* recorded({ account, operation, requests: calls, result, unit: "call" }, now);
      yield* sql`DELETE FROM history WHERE at <= ${now - historySpan}`;
    });

  const freed = (claim: string) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{ readonly account: string; readonly held: number; readonly day_start: number }>`SELECT account, held, day_start FROM claim WHERE id = ${claim}`;
      if (row === undefined) return;
      yield* refund(row.account, row.day_start, row.held);
      yield* sql`UPDATE slot SET claim = NULL WHERE claim = ${claim}`;
      yield* sql`UPDATE claim SET held = 0 WHERE id = ${claim}`;
    });

  const replenished = (claim: string, budgets: Budgets, requests: number, now: number, declared: (keys: Keys) => boolean) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{ readonly account: string; readonly class: string; readonly route: string; readonly held: number; readonly day_start: number; readonly attempt: string }>`SELECT account, class, route, held, day_start, attempt FROM claim WHERE id = ${claim} AND state = 'claimed'`;
      if (row === undefined) return;
      if (decodeAttempt(row.attempt).state === "incomplete") return yield* new NotDispatchable({ claim, state: "incomplete" });
      const roles = yield* rolesOf(claim);
      if (![row, ...roles].every(declared)) return yield* new LimitsGone({ claim });
      const budget = budgetFor(budgets, row);
      const dayWindow = budget.dayWindow(now);
      const moved = dayWindow.start !== row.day_start;
      const reserved = Math.max(row.held, requests, roles.reduce((total, role) => total + role.attempts, 0));
      const missing = reserved - row.held;
      yield* sql`UPDATE claim SET attempt = ${encodeAttempt(pending)}, settled_at = NULL WHERE id = ${claim}`;
      if (!moved && missing === 0) return;
      const routes = new Map<string, { readonly class: string; readonly attempts: number }>();
      for (const role of roles) routes.set(role.route, { class: routes.get(role.route)?.class ?? role.class, attempts: (routes.get(role.route)?.attempts ?? 0) + role.attempts });
      const taken: Array<readonly [string, ReadonlyArray<number>]> = [];
      for (const [route, { class: name, attempts }] of routes) {
        const [count] = yield* sql<{ readonly held: number }>`SELECT count(*) AS held FROM slot WHERE account = ${row.account} AND route = ${route} AND claim = ${claim}`;
        const short = attempts - (count?.held ?? 0);
        if (short > 0) taken.push([route, yield* routeRoom(row.account, route, short, budgetFor(budgets, { class: name, route }), now)]);
      }
      yield* dayRoom(row.account, dayWindow, moved ? reserved : missing, budget, now);
      for (const [route, free] of taken) yield* occupy(row.account, route, free, claim);
      if (moved) yield* refund(row.account, row.day_start, row.held);
      yield* debit(row.account, "day", "", dayWindow.start, moved ? reserved : missing);
      yield* sql`UPDATE claim SET held = ${reserved}, day_start = ${dayWindow.start} WHERE id = ${claim}`;
    });

  const unclearUntil = (attempt: string, now: number) =>
    Effect.map(
      sql<{ readonly at: number }>`SELECT MAX(dispatched_at, COALESCE(settled_at, dispatched_at)) AS at FROM claim WHERE id = ${attempt} AND dispatched_at IS NOT NULL AND (outcome IS NULL OR outcome = 'maybe_committed')`,
      ([row]) => (row === undefined || now >= Math.min(row.at, now) + sendSpans.underway ? undefined : Math.min(row.at, now) + sendSpans.underway),
    );

  const wasTold = (attempt: string, scope: string) => Effect.map(sql`SELECT 1 FROM held_send WHERE attempt = ${attempt} AND scope = ${scope}`, (rows) => rows.length > 0);

  const answeredWith = (attempt: string, scope: string, isAsked: boolean) =>
    Effect.asVoid(sql`INSERT INTO held_send (attempt, scope, asked) VALUES (${attempt}, ${scope}, ${isAsked ? 1 : 0}) ON CONFLICT (attempt, scope) DO UPDATE SET asked = excluded.asked`);

  const matching = (admission: Admission, now: number) =>
    Effect.gen(function* () {
      const { account, scope, operation } = admission;
      const identity = admission.identity ?? null;
      if (admission.intent !== undefined) {
        const [row] = yield* sql<ClaimRow>`SELECT ${columns} FROM claim WHERE account = ${account} AND scope = ${scope} AND intent = ${admission.intent}`;
        if (row !== undefined && (row.identity !== identity || row.operation !== operation)) return yield* new IntentConflict({ claim: row.id });
        return row;
      }
      if (admission.repeatOf !== undefined) {
        const target = yield* claimById(admission.repeatOf);
        const isOwn = (row: ClaimRow) => row.account === account && row.scope === scope && row.operation === operation && row.identity === identity;
        const isNamed = target !== undefined && target.effect === "write" && target.state !== "released" && (isOwn(target) || (yield* wasTold(target.id, scope)));
        if (!isNamed) return admission.equal === "atHandoff" ? undefined : yield* new RepeatInvalid({ repeatOf: admission.repeatOf });
        if (target.state === "claimed") return yield* new RepeatOpen({ repeatOf: target.id });
        const until = yield* unclearUntil(target.id, now);
        if (until !== undefined) return yield* new RepeatOpen({ repeatOf: target.id, until });
        const [row] = yield* sql<ClaimRow>`SELECT ${columns} FROM claim WHERE id = (SELECT claim FROM repeated_send WHERE attempt = ${target.id} AND account = ${account} AND scope = ${scope})`;
        if (row === undefined || !isOwn(row)) return undefined;
        if (row.outcome !== "maybe_committed") return row;
        const again = yield* unclearUntil(row.id, now);
        return yield* new RepeatOpen({ repeatOf: row.id, ...(again === undefined ? {} : { until: again }) });
      }
      if (admission.equal === "atHandoff") return undefined;
      const [row] = yield* sql<ClaimRow>`SELECT ${columns} FROM claim INDEXED BY claim_identity
        WHERE account = ${account} AND scope = ${scope} AND operation = ${operation} AND identity = ${identity} AND repeat_of IS NULL
          AND (state IN ('claimed', 'dispatched') OR (state = 'settled' AND outcome = 'committed' AND settled_at + ${admission.equal === "repeatable" ? 0 : contentWindow} > ${now}))
        ORDER BY created_at DESC LIMIT 1`;
      return row;
    });

  const [unsent, stopped] = [encodeAttempt({ state: "not_sent", retry: "as_is" }), encodeAttempt({ state: "rejected", retry: "as_is" })];

  const detached = (claim: string, isRepeat: 0 | 1) =>
    Effect.map(sql`UPDATE claim SET intent = NULL, repeat_of = NULL WHERE id = ${claim} AND ((state = 'released' AND (${isRepeat} OR attempt = ${unsent})) OR (state = 'settled' AND (attempt = ${stopped} OR (${isRepeat} AND outcome = 'rejected')))) RETURNING id`, (rows) => rows.length > 0);

  const cooling = (call: CoolingCall, now: number) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{ readonly until: number; readonly until_origin: Origin }>`SELECT until, until_origin FROM cooldown WHERE account = ${call.account} AND origin = ${call.origin} AND until > ${now}`;
      if (row === undefined) return;
      const cooldown = { until: row.until, untilOrigin: row.until_origin };
      if (call.effect === "read") return yield* new CoolingDown(cooldown);
      const attempted = yield* sql`SELECT id FROM claim WHERE account = ${call.account} AND scope = ${call.scope} AND operation = ${call.operation} AND identity = ${call.identity}
        AND json_extract(attempt, '$.cooldownUntil') > ${now} LIMIT 1`;
      return yield* new CoolingDown({ ...cooldown, ...(attempted.length === 0 ? {} : { attempted: true }) });
    });

  const admit = <G = never>(budgets: Budgets, admission: Admission, opened: (now: number) => Effect.Effect<void, G> = () => Effect.void) =>
    Effect.tapError(admitted(budgets, admission, opened), (failure) => (failure instanceof RepeatOpen ? answeredWith(failure.repeatOf, admission.scope, true) : Effect.void));

  const admitted = <G>(budgets: Budgets, admission: Admission, opened: (now: number) => Effect.Effect<void, G>) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const { account, origin } = admission;
        if (admission.effect === "write") {
          const found = yield* matching(admission, now);
          if (found !== undefined && !(yield* detached(found.id, admission.repeatOf === undefined ? 0 : 1))) return resolved(found);
        }
        yield* opened(now);
        yield* cooling({ ...admission, identity: admission.identity ?? null }, now);
        const roles = reservationsOf(admission);
        const [primary] = roles;
        const budget = budgetFor(budgets, primary);
        const classes: Array<{ readonly name: string; readonly start: number; readonly units: number }> = [];
        for (const { role, amount } of grouped(roles, (role) => role.class, classUnitsOf)) {
          const classBudget = budgetFor(budgets, role);
          const classWindow = classBudget.classWindow(now);
          const classLimit = yield* effective(account, "class", role.class, classBudget.classLimit, now);
          const renewedUntil = yield* heldUntil(classWindow, now);
          if (renewedUntil !== undefined) return yield* new LimitReached({ key: "class", resetAt: renewedUntil, share: classLimit.shared });
          if ((yield* spentIn(account, "class", role.class, classWindow.start)) + amount > classLimit.limit) {
            return yield* new LimitReached({ key: "class", resetAt: classWindow.end, share: classLimit.shared });
          }
          classes.push({ name: role.class, start: classWindow.start, units: amount });
        }
        const routes: Array<readonly [string, ReadonlyArray<number>]> = [];
        for (const { role, amount } of grouped(roles, (role) => role.route, (role) => role.attempts)) routes.push([role.route, yield* routeRoom(account, role.route, amount, budgetFor(budgets, role), now)]);
        const requests = roles.reduce((total, role) => total + role.attempts, 0);
        const dayWindow = budget.dayWindow(now);
        yield* dayRoom(account, dayWindow, requests, budget, now);
        const id = crypto.randomUUID();
        const startOf = (name: string) => classes.find((held) => held.name === name)?.start ?? 0;
        for (const held of classes) yield* debit(account, "class", held.name, held.start, held.units);
        yield* at("class");
        for (const [route, free] of routes) yield* occupy(account, route, free, id);
        yield* at("route");
        yield* debit(account, "day", "", dayWindow.start, requests);
        yield* at("day");
        yield* sql`INSERT INTO claim (id, account, scope, tool, operation, effect, identity, intent, repeat_of, origin, class, route, weight, requests, held, class_start, day_start, state, created_at, attempt)
          VALUES (${id}, ${account}, ${admission.scope}, ${admission.tool}, ${admission.operation}, ${admission.effect}, ${admission.identity ?? null}, ${admission.intent ?? null}, (SELECT ${admission.repeatOf ?? null} WHERE NOT EXISTS (SELECT 1 FROM claim WHERE repeat_of = ${admission.repeatOf ?? null})), ${origin}, ${primary.class}, ${primary.route}, ${primary.weight}, ${requests}, ${requests}, ${startOf(primary.class)}, ${dayWindow.start}, 'claimed', ${now}, ${encodeAttempt(pending)})`;
        if (admission.repeatOf !== undefined) {
          yield* sql`INSERT INTO repeated_send (attempt, account, scope, claim) VALUES (${admission.repeatOf}, ${account}, ${admission.scope}, ${id}) ON CONFLICT (attempt, account, scope) DO UPDATE SET claim = excluded.claim`;
        }
        for (const role of roles) {
          yield* sql`INSERT INTO claim_role (claim, role, operation, class, class_start, route, weight, multiplicity, class_units, attempts, handoffs, unit)
            VALUES (${id}, ${role.role}, ${role.operation}, ${role.class}, ${startOf(role.class)}, ${role.route}, ${role.weight}, ${role.multiplicity}, ${classUnitsOf(role)}, ${role.attempts}, ${role.handoffs}, ${role.unit ?? "request"})`;
        }
        for (const entity of scopedFences(admission.invalidates ?? [])) yield* sql`INSERT INTO invalidation (claim, entity) VALUES (${id}, ${entity})`;
        yield* at("claim");
        const entry: Entry = { _tag: "Claimed", claim: { id, account, scope: admission.scope, operation: admission.operation, state: "claimed", outcome: null, repeatOf: admission.repeatOf ?? null } };
        return entry;
      }),
    );

  const bumpFences = (claim: string, account: string) =>
    Effect.gen(function* () {
      const entities = yield* sql<{ readonly entity: string }>`SELECT entity FROM invalidation WHERE claim = ${claim}`;
      for (const { entity } of entities) {
        yield* sql`INSERT INTO fence (account, entity, epoch) VALUES (${account}, ${entity}, COALESCE((SELECT at FROM renewal), 0) + 1) ON CONFLICT (account, entity) DO UPDATE SET epoch = epoch + 1`;
      }
    });

  const stateOf = (claim: string) => Effect.map(claimById(claim), (row) => row?.state ?? "absent");

  const find = (claim: string) => Effect.map(claimById(claim), (row) => (row === undefined ? undefined : claimOf(row)));

  const attemptOf = (claim: string) =>
    Effect.map(sql<{ readonly attempt: string }>`SELECT attempt FROM claim WHERE id = ${claim}`, ([row]) => Option.map(Option.fromNullishOr(row), ({ attempt }) => decodeAttempt(attempt)));

  const attemptInScope = (scope: string, claim: string) =>
    Effect.map(
      sql<{ readonly tool: string | null; readonly account: string; readonly attempt: string; readonly settled_at: number | null; readonly executor: AttemptExecutor | null }>`SELECT tool, account, attempt, settled_at, executor FROM claim WHERE id = ${claim} AND scope = ${scope}`,
      ([row]) => Option.map(Option.fromNullishOr(row), ({ tool, account, attempt, settled_at, executor }) => ({ id: claim, tool, account, attempt: decodeAttempt(attempt), settledAt: settled_at, ...executorOf(executor) })),
    );

  const attemptByIntent = (account: string, scope: string, intent: string) =>
    Effect.map(
      sql<{ readonly id: string; readonly tool: string | null; readonly attempt: string; readonly settled_at: number | null; readonly executor: AttemptExecutor | null }>`SELECT id, tool, attempt, settled_at, executor FROM claim WHERE account = ${account} AND scope = ${scope} AND intent = ${intent}`,
      ([row]) => Option.map(Option.fromNullishOr(row), ({ id, tool, attempt, settled_at, executor }) => ({ id, tool, attempt: decodeAttempt(attempt), settledAt: settled_at, ...executorOf(executor) })),
    );

  const accountsOf = (scope: string, intent: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.map(
        sql<{ readonly account: string }>`SELECT account FROM claim WHERE scope = ${scope} AND intent = ${intent} UNION SELECT account FROM deleted_intent WHERE seal = ${sealOf(scope, intent)} AND at > ${now - sealedSpan} ORDER BY account`,
        (rows) => rows.map(({ account }) => account),
      ),
    );

  const attemptsOf = (account: string, scope: string, tool: string, limit: number) =>
    Effect.map(
      sql<{ readonly id: string; readonly attempt: string }>`SELECT id, attempt FROM claim WHERE account = ${account} AND scope = ${scope} AND tool = ${tool} AND effect = 'write' ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`,
      (rows) => rows.map(({ id, attempt }): ListedAttempt => ({ attemptId: id, state: listedState(attempt) })),
    );

  const writtenTools = (account: string, scope: string) =>
    Effect.map(sql<{ readonly tool: string }>`SELECT DISTINCT tool FROM claim WHERE account = ${account} AND scope = ${scope} AND effect = 'write' AND tool IS NOT NULL ORDER BY tool`, (rows) => rows.map(({ tool }) => tool));

  const positionOf = (cursor: string) =>
    Effect.gen(function* () {
      const [, moment = "", id = ""] = /^(\d+)_(.+)$/u.exec(cursor) ?? [];
      const [row] = yield* sql<{ readonly place: number }>`SELECT rowid AS place FROM claim WHERE id = ${id} AND effect = 'write'`;
      return row === undefined ? yield* Effect.fail(cursorExpired) : { moment: Number(moment), place: row.place };
    });

  const writesOf = ({ limit, cursor, ...request }: WritesRequest) =>
    Effect.gen(function* () {
      const account = request.account ?? null;
      const from = cursor === undefined ? newest : yield* positionOf(cursor);
      const rows = yield* sql<WriteRow>`SELECT claim.id, claim.tool, claim.account, claim.scope, claim.attempt, claim.settled_at, picked.moment FROM claim JOIN (
          SELECT rowid AS place, COALESCE(dispatched_at, created_at) AS moment FROM claim WHERE effect = 'write' AND (${account} IS NULL OR account = ${account}) AND (COALESCE(dispatched_at, created_at), rowid) < (${from.moment}, ${from.place})
          ORDER BY moment DESC, rowid DESC LIMIT ${limit + 1}
        ) AS picked ON claim.rowid = picked.place ORDER BY picked.moment DESC, picked.place DESC`;
      const shown = rows.slice(0, limit);
      const last = rows.length > limit ? shown.at(-1) : undefined;
      const page: RecordedWrites = {
        writes: shown.map(({ id, attempt, moment, settled_at, ...row }): RecordedWrite => ({ attemptId: id, ...row, state: listedState(attempt), at: moment, settledAt: settled_at })),
        cursor: last === undefined ? null : `${last.moment}_${last.id}`,
      };
      return page;
    });

  const earlierWith = (claim: string, { account, scope }: Waiting, call: Call, { content, request }: { readonly content: string; readonly request: string }) => {
    const theirs = sql`account IN (SELECT ${account} UNION ALL SELECT former FROM former_account WHERE account = ${account})`;
    return Effect.map(
      sql<{ readonly id: string; readonly scope: string; readonly at: number; readonly outcome: Outcome | null; readonly settled_at: number | null; readonly unique_values: string | null; readonly asked: 0 | 1 | null; readonly came_later: 0 | 1 }>`SELECT id, scope, dispatched_at AS at, outcome, settled_at, unique_values,
          (SELECT asked FROM held_send WHERE held_send.attempt = claim.id AND held_send.scope = ${scope}) AS asked,
          EXISTS (SELECT 1 FROM claim AS own WHERE own.id = ${claim} AND claim.settled_at >= own.created_at) AS came_later FROM claim
        WHERE rowid IN (SELECT rowid FROM claim INDEXED BY claim_content WHERE ${theirs} AND content = ${content} UNION SELECT rowid FROM claim INDEXED BY claim_request WHERE ${theirs} AND request = ${request})
          AND id <> ${claim} AND (outcome IS NULL OR outcome IN ('committed', 'maybe_committed')) ORDER BY sent_order`,
      (rows) => rows.map(({ outcome, settled_at, asked, came_later, ...row }) => ({ ...row, asked: asked === 1 || cameBefore(call, row.id, scope), told: asked !== null, isNew: came_later === 1 || cameBefore(call, row.id), outcome: outcome === null ? ("open" as const) : outcome === "committed" ? outcome : ("lost" as const), ...(settled_at === null ? {} : { endedAt: settled_at }) })),
    );
  };

  const unfollowed = <Row extends { readonly scope: string; readonly outcome: "open" | "committed" | "lost"; readonly told: boolean; readonly isNew: boolean }>(all: ReadonlyArray<Row>, scope: string) => {
    const at = all.findLastIndex(({ outcome }) => outcome === "committed");
    const arrival = all[at];
    if (arrival === undefined || arrival.isNew || arrival.told) return all;
    const before = all.slice(all.findLastIndex(({ outcome }, index) => index < at && outcome === "committed") + 1, at);
    return arrival.scope !== scope && before.some((row) => row.told || row.scope === scope) ? all : all.slice(at + 1);
  };

  const ruled = (claim: string, waiting: Waiting, { call, key: content, unique, repeatOf, mayFollow }: Content, now: number) =>
    Effect.gen(function* () {
      yield* lapse(now);
      const { scope, operation, identity } = waiting;
      const seals = { content: sealed(content), request: sealed(JSON.stringify({ operation, identity })) };
      const all = yield* earlierWith(claim, waiting, call, seals);
      const repeated = all.find(({ id }) => id === repeatOf);
      const isNewChange = mayFollow === true && (repeatOf === undefined || (repeated?.outcome === "committed" && !repeated.asked));
      const earlier = isNewChange ? unfollowed(all, scope) : all;
      const held = (attempt: string, reason: HeldReason, times: { readonly at?: number; readonly until?: number } = {}) => new AttemptHeld({ attempt, reason, ...times, another: earlier.some(({ id, scope: owner }) => id === attempt && owner !== scope) });
      if (repeatOf !== undefined && all.length === 0 && (mayFollow !== true || (yield* wasTold(repeatOf, scope)))) return yield* new RepeatInvalid({ repeatOf });
      const ruling = sendRuling(earlier, repeatOf, now);
      switch (ruling._tag) {
        case "Wait":
          return yield* held(ruling.attempt, "underway", { until: ruling.until });
        case "AlreadySent":
          return yield* held(ruling.attempt, "sent", { at: ruling.at });
        case "AskPerson":
          return yield* new RepeatOpen({ repeatOf: ruling.attempt, ...(ruling.until === undefined ? {} : { until: ruling.until }) });
        case "Send": {
          const former = earlier.find(({ id }) => id === ruling.continues)?.unique_values ?? "{}";
          const granted = { ...unique, ...(yield* Effect.orDie(decodeUnique(former))) };
          yield* sql`UPDATE claim SET content = ${seals.content}, request = ${seals.request}, unique_values = ${JSON.stringify(granted)}, sent_order = (SELECT COALESCE(MAX(sent_order), 0) + 1 FROM claim WHERE sent_order IS NOT NULL) WHERE id = ${claim}`;
          return { unique: granted, ...(ruling.sentBefore === undefined ? {} : { sentBefore: ruling.sentBefore }) };
        }
      }
    });

  const clearAt = (claim: string, account: string, apart: Apart) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      let clear: number | undefined;
      for (const [name, seconds] of Object.entries(apart)) {
        const [row] = yield* sql<{ readonly at: number | null }>`SELECT max(dispatched_at) AS at FROM claim WHERE account = ${account} AND id <> ${claim} AND dispatched_at > ${now - seconds * 1_000}
          AND EXISTS (SELECT 1 FROM claim_role WHERE claim_role.claim = claim.id AND claim_role.class = ${name})`;
        if (row !== undefined && row.at !== null) clear = Math.max(clear ?? 0, Math.min(row.at, now) + seconds * 1_000);
      }
      return clear;
    });

  const marked = (claim: string, { occurrence, tool, executor, rules: { content, apart = {} } = {} }: Marker) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const [waiting] = content === undefined && Object.keys(apart).length === 0 ? [] : yield* sql<Waiting>`SELECT account, scope, operation, identity FROM claim WHERE id = ${claim} AND state = 'claimed'`;
        const clear = waiting === undefined ? undefined : yield* clearAt(claim, waiting.account, apart);
        if (clear !== undefined) return yield* new TooSoon({ until: clear });
        const granted = waiting === undefined || content === undefined ? {} : yield* ruled(claim, waiting, content, now);
        const [row] = yield* sql<{ readonly account: string; readonly effect: "read" | "write"; readonly operation: string }>`UPDATE claim SET state = 'dispatched', dispatched_at = ${now}, settled_at = NULL, attempt = ${encodeAttempt(pending)}, tool = COALESCE(${tool ?? null}, tool), executor = ${executor ?? null}
          WHERE id = ${claim} AND state = 'claimed' RETURNING account, effect, operation`;
        if (row === undefined) return yield* new NotDispatchable({ claim, state: yield* stateOf(claim) });
        if (row.effect === "write") {
          const [reserved] = yield* sql<{ readonly role: string; readonly attempts: number; readonly handoffs: number }>`SELECT role, attempts, handoffs FROM claim_role WHERE claim = ${claim} AND role IN ('write', 'press', 'operation') AND operation = ${row.operation}`;
          const units = reserved === undefined ? 0 : reserved.attempts / reserved.handoffs;
          if (reserved === undefined || units < 1 || !Number.isSafeInteger(units)) return yield* Effect.die(new Error(`The write claim ${claim} reserves no whole number of requests per handoff.`));
          if (reserved.role !== "press") {
            yield* sql`UPDATE claim SET spent = spent + ${units} WHERE id = ${claim}`;
            yield* sql`UPDATE claim_role SET used = used + ${units} WHERE claim = ${claim} AND role = ${reserved.role}`;
          }
        }
        yield* bumpFences(claim, row.account);
        if (occurrence !== undefined) {
          yield* sql`INSERT INTO occurrence (source, place, claim, disposition, consumed) VALUES (${occurrence.source}, ${occurrence.place}, ${claim}, 'dispatched', NULL)`;
        }
        return { account: row.account, ...granted };
      }),
    );

  const handoff = <A, E, R>(claim: string, send: Effect.Effect<A, E, R>, marker: Marker = {}) =>
    Effect.flatMap(
      Effect.tapError(marked(claim, marker), (failure) => {
        const told = failure._tag === "RepeatOpen" ? failure.repeatOf : failure._tag === "AttemptHeld" ? failure.attempt : undefined;
        if (told === undefined) return Effect.void;
        const call = failure._tag === "AttemptHeld" && failure.reason === "sent" ? marker.rules?.content?.call : undefined;
        return Effect.flatMap(claimById(claim), (own) => {
          if (own === undefined) return Effect.void;
          if (call !== undefined) hinted(call, told, own.scope);
          return answeredWith(told, own.scope, call === undefined);
        });
      }),
      (granted) => Effect.provideService(send, Admitted, { claim, ...granted }),
    );

  const lines = new Map<string, Semaphore.Semaphore>();

  const inLine = <A, E, R>(account: string, apart: Apart, work: Effect.Effect<A, E, R>) => {
    const places = Object.keys(apart).toSorted().map((name) => {
      const key = JSON.stringify([account, name]);
      const line = lines.get(key) ?? Semaphore.makeUnsafe(1);
      lines.set(key, line);
      return line;
    });
    return places.reduceRight((next, line) => line.withPermit(next), work);
  };

  const swept = "";
  const forgotten = new Set<string>();
  const dropping = new Set<string>();
  const among = (values: ReadonlyArray<string>) => sql`(SELECT value FROM json_each(${JSON.stringify(values)}))`;
  const isOver = sql`NOT (state = 'dispatched' AND outcome IS NULL)`;
  const isTelling = sql`(identity IS NOT NULL OR intent IS NOT NULL OR json_extract(attempt, '$.attempt.value') IS NOT NULL OR json_extract(attempt, '$.attempt.continuation') IS NOT NULL OR id IN (SELECT claim FROM invalidation) OR id IN (SELECT claim FROM author_action))`;
  const sweptOf = (claims: Statement.Fragment) =>
    sql`UPDATE claim SET identity = ${swept}, intent = NULL, attempt = CASE json_extract(attempt, '$.attempt.state') WHEN 'committed' THEN json_set(attempt, '$.attempt.value', NULL, '$.attempt.continuation', NULL) ELSE attempt END,
      content = CASE outcome WHEN 'maybe_committed' THEN content END, request = CASE outcome WHEN 'maybe_committed' THEN request END, unique_values = CASE outcome WHEN 'maybe_committed' THEN unique_values END WHERE ${claims} AND ${isOver} AND ${isTelling}`;

  const vacuumed = (claims: Statement.Fragment) =>
    Effect.gen(function* () {
      yield* sql`VACUUM`;
      const [written] = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
      if (written?.busy === 0) yield* sql`UPDATE claim SET identity = NULL WHERE ${claims} AND identity = ${swept}`;
    });

  const sweeping = (claims: Statement.Fragment, alsoGone: Effect.Effect<unknown, SqlError.SqlError>, first: Effect.Effect<unknown, SqlError.SqlError> = Effect.void) =>
    Effect.gen(function* () {
      const isSwept = sql.withTransaction(Effect.andThen(Effect.andThen(first, sweptOf(claims)), Effect.andThen(alsoGone, Effect.map(sql`SELECT id FROM claim WHERE ${claims} AND identity = ${swept} LIMIT 1`, (rows) => rows.length > 0))));
      if (yield* isSwept) yield* vacuumed(claims);
    });

  const writersNoted = (claims: Statement.Fragment) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => sql`INSERT INTO deleted_writer (account, scope, at) SELECT DISTINCT account, scope, ${now} FROM claim WHERE ${claims} AND effect = 'write' AND class <> ''
      AND outcome IN ('committed', 'maybe_committed') AND (account NOT IN (SELECT account FROM deleted_account) OR ${isTelling}) ON CONFLICT DO NOTHING`);

  const intentsSealed = (claims: Statement.Fragment) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const arrived = yield* sql<{ readonly account: string; readonly scope: string; readonly intent: string }>`SELECT account, scope, intent FROM claim WHERE ${claims} AND intent IS NOT NULL AND outcome IN ('committed', 'maybe_committed')`;
      for (const { account, scope, intent } of arrived) yield* sql`INSERT INTO deleted_intent (seal, account, at) VALUES (${sealOf(scope, intent)}, ${account}, ${now}) ON CONFLICT DO NOTHING`;
    });

  const emptied = (accounts: ReadonlyArray<string>) => {
    const theirs = sql`account IN ${among(accounts)}`;
    const ended = sql`(SELECT id FROM claim WHERE ${theirs} AND ${isOver})`;
    return sweeping(
      theirs,
      Effect.gen(function* () {
        yield* sql`DELETE FROM held_send WHERE attempt IN (SELECT id FROM claim WHERE account IN (SELECT value FROM ${among(accounts)} UNION SELECT former FROM former_account WHERE account IN ${among(accounts)})
          AND account NOT IN (SELECT former FROM former_account WHERE account NOT IN ${among(accounts)}))`;
        yield* sql`DELETE FROM repeated_send WHERE ${theirs}`;
        yield* sql`INSERT INTO deleted_account (account, at) SELECT account, ${yield* Clock.currentTimeMillis} FROM ${inUse} WHERE ${theirs} ON CONFLICT DO NOTHING`;
        yield* sql`DELETE FROM author_action WHERE claim IN ${ended}`;
        yield* sql`DELETE FROM author_session WHERE ${theirs} AND ended_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM author_action WHERE author_action.session = author_session.id)`;
        yield* sql`DELETE FROM invalidation WHERE claim IN ${ended}`;
        yield* sql`DELETE FROM fence WHERE ${theirs} AND NOT EXISTS (SELECT 1 FROM claim JOIN invalidation ON invalidation.claim = claim.id WHERE claim.account = fence.account AND invalidation.entity = fence.entity)`;
      }),
      Effect.andThen(writersNoted(theirs), intentsSealed(theirs)),
    );
  };

  const forget = (accounts: ReadonlyArray<string>) =>
    Effect.suspend(() => {
      for (const account of accounts) forgotten.add(account);
      const lapsing = Effect.flatMap(Clock.currentTimeMillis, (now) => sql.withTransaction(lapse(now)));
      return accounts.length === 0 ? lapsing : Effect.andThen(lapsing, emptied(accounts));
    });

  const dropped = (accounts: ReadonlyArray<string>, sessions: ReadonlyArray<string>) => {
    const theirs = sql`account IN ${among(accounts)}`;
    const isLoose = sql`id NOT IN (SELECT claim FROM author_action)`;
    const claims = sql`${theirs} AND (${isLoose} OR id IN (SELECT claim FROM author_action WHERE session IN ${among(sessions)}))`;
    const withoutClaims = Effect.gen(function* () {
      const ended = sql`(SELECT id FROM claim WHERE ${claims} AND ${isOver})`;
      for (const table of ["invalidation", "claim_role", "occurrence", "author_action"]) yield* sql`DELETE FROM ${sql.literal(table)} WHERE claim IN ${ended}`;
      yield* sql`DELETE FROM author_session WHERE id IN ${among(sessions)} AND ended_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM author_action WHERE author_action.session = author_session.id)`;
      for (const table of ["slot", "share", "fence", "history"]) yield* sql`DELETE FROM ${sql.literal(table)} WHERE ${theirs} AND account NOT IN (SELECT account FROM author_session)`;
    });
    return Effect.andThen(sweeping(claims, withoutClaims), sql`DELETE FROM claim WHERE ${theirs} AND ${isLoose} AND ${isOver} AND identity IS NULL`);
  };

  const drop = (accounts: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const sessions = (yield* sql<{ readonly id: string }>`SELECT id FROM author_session WHERE account IN ${among(accounts)}`).map(({ id }) => id);
      for (const session of sessions) dropping.add(session);
      if (accounts.length > 0) yield* dropped(accounts, sessions);
    });

  const afterwards = (account: string, session: Effect.Effect<string | undefined, SqlError.SqlError>) =>
    Effect.ignore(
      Effect.suspend(() => {
        if (forgotten.has(account)) return emptied([account]);
        return dropping.size === 0 ? Effect.void : Effect.flatMap(session, (held) => (held !== undefined && dropping.has(held) ? dropped([account], [held]) : Effect.void));
      }),
    );

  const emptiedAt = (account: string | undefined, scope: string) =>
    Effect.map(sql<{ readonly at: number | null }>`SELECT MAX(at) AS at FROM deleted_writer WHERE scope = ${scope} AND ${account === undefined ? sql`true` : sql`account = ${account}`}`, ([row]) => row?.at ?? undefined);

  const forgetWriters = (isGone: (scope: string) => boolean) =>
    Effect.gen(function* () {
      const scopes = (yield* sql<{ readonly scope: string }>`SELECT DISTINCT scope FROM deleted_writer`).map(({ scope }) => scope).filter(isGone);
      if (scopes.length > 0) yield* sql`DELETE FROM deleted_writer WHERE scope IN ${among(scopes)}`;
    });

  const settle = (claim: string, settlement: Settlement, result: HistoryResult) =>
    Effect.flatMap(settled(claim, settlement, result), (account) => afterwards(account, Effect.map(sql<{ readonly session: string }>`SELECT session FROM author_action WHERE claim = ${claim}`, ([row]) => row?.session)));

  const settled = (claim: string, settlement: Settlement, result: HistoryResult) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const unknown = settlement.outcome === "maybe_committed";
        const cooldown = settlement.outcome === "committed" ? undefined : settlement.cooldown;
        const [row] = yield* sql<{ readonly account: string; readonly scope: string; readonly origin: string; readonly outcome: Outcome | null }>`SELECT account, scope, origin, outcome FROM claim
          WHERE id = ${claim} AND state = 'dispatched' AND (outcome IS NULL OR outcome = 'maybe_committed')`;
        if (row === undefined) return yield* new NotSettleable({ claim, state: yield* stateOf(claim) });
        yield* accounted(claim, result, now);
        if (settlement.classes !== undefined) yield* unspent(claim, row.account, settlement.classes);
        if (settlement.outcome === "committed") arrived(claim);
        yield* sql`UPDATE claim SET state = ${unknown ? "dispatched" : "settled"}, outcome = ${settlement.outcome}, settled_at = ${now}, attempt = ${encodeAttempt(attemptOfSettlement(claim, settlement), cooldown?.until)} WHERE id = ${claim}`;
        if (row.outcome === null) yield* freed(claim);
        else if (settlement.outcome === "committed") yield* answeredWith(claim, row.scope, true);
        yield* bumpFences(claim, row.account);
        if (cooldown !== undefined) yield* coolDownIn(row.account, row.origin, cooldown);
        yield* sql`UPDATE occurrence SET consumed = ${now} WHERE claim = ${claim} AND consumed IS NULL`;
        return row.account;
      }),
    );

  const unspent = (claim: string, account: string, spent: SpentClasses) =>
    Effect.gen(function* () {
      const reserved = new Map<string, { readonly start: number; readonly units: number }>();
      for (const role of yield* rolesOf(claim)) reserved.set(role.class, { start: role.class_start, units: (reserved.get(role.class)?.units ?? 0) + role.class_units });
      for (const [name, { start, units }] of reserved) {
        const kept = Math.min(Math.max(Object.hasOwn(spent, name) ? (spent[name] ?? 0) : 0, 0), units);
        if (kept < units) yield* sql`UPDATE counter SET spent = spent - ${units - kept} WHERE account = ${account} AND kind = 'class' AND name = ${name} AND starts = ${start}`;
        yield* sql`UPDATE claim_role SET class_units = 0 WHERE claim = ${claim} AND class = ${name}`;
      }
    });

  const release = (claim: string, result: HistoryResult, retry: Retry = "as_is", spent: SpentClasses = {}) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const [row] = yield* sql<{ readonly account: string }>`UPDATE claim SET state = 'released', outcome = 'not_sent', settled_at = ${now}, attempt = ${encodeAttempt({ state: "not_sent", retry })}
          WHERE id = ${claim} AND state = 'claimed' RETURNING account`;
        if (row === undefined) return yield* new NotSettleable({ claim, state: yield* stateOf(claim) });
        yield* unspent(claim, row.account, spent);
        yield* accounted(claim, result, now);
        yield* freed(claim);
      }),
    );

  const waited = (claim: string, now: number) =>
    Effect.gen(function* () {
      const [row] = yield* sql<CoolingCall>`SELECT account, origin, effect, scope, operation, identity FROM claim WHERE id = ${claim}`;
      if (row !== undefined) yield* cooling(row, now);
    });

  const resume = <G = never>(claim: string, budget: Budgets, requests: number, opened: (now: number) => Effect.Effect<void, G> = () => Effect.void, declared: (keys: Keys) => boolean = () => true) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* opened(now);
      yield* waited(claim, now);
      yield* sql.withTransaction(accounted(claim, "outcomeUnknown", now));
      yield* sql.withTransaction(replenished(claim, budget, requests, now, declared));
    });

  const account = (claim: string, result: HistoryResult) => sql.withTransaction(Effect.flatMap(Clock.currentTimeMillis, (now) => accounted(claim, result, now)));

  const spend = (claim: string, role = "operation", units = 1) =>
    sql.withTransaction(
      Effect.asVoid(
        Effect.andThen(sql`UPDATE claim SET spent = spent + ${units} WHERE id = ${claim}`, sql`UPDATE claim_role SET used = used + ${units} WHERE claim = ${claim} AND role = ${role}`),
      ),
    );

  const recover = sql.withTransaction(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const unknown = yield* sql<{ readonly id: string; readonly account: string; readonly attempt: string }>`SELECT id, account, attempt FROM claim INDEXED BY claim_running WHERE state = 'dispatched' AND outcome IS NULL`;
      for (const { id, account, attempt } of unknown) {
        yield* accounted(id, "outcomeUnknown", now);
        yield* sql`UPDATE claim SET outcome = 'maybe_committed', settled_at = COALESCE(settled_at, ${now}), attempt = ${encodeAttempt(decodeAttempt(attempt).state === "incomplete" ? incomplete : checkFirst)} WHERE id = ${id}`;
        yield* freed(id);
        yield* bumpFences(id, account);
      }
      const eligible = yield* sql<{ readonly id: string; readonly attempt: string }>`SELECT id, attempt FROM claim INDEXED BY claim_waiting WHERE state = 'claimed' ORDER BY created_at`;
      for (const { id, attempt } of eligible) {
        yield* accounted(id, "outcomeUnknown", now);
        yield* freed(id);
        if (decodeAttempt(attempt).state !== "incomplete") yield* sql`UPDATE claim SET settled_at = COALESCE(settled_at, ${now}), attempt = ${encodeAttempt({ state: "not_sent", retry: "as_is" })} WHERE id = ${id}`;
      }
      yield* sql`DELETE FROM history WHERE at <= ${now - historySpan}`;
      return { unknown: unknown.map(({ id }) => id).toSorted(), eligible: eligible.map(({ id }) => id) };
    }),
  );

  let cooledDown = Latch.makeUnsafe();

  const announced = Effect.sync(() => {
    const before = cooledDown;
    cooledDown = Latch.makeUnsafe();
    before.openUnsafe();
  });

  const coolDownIn = (account: string, origin: string, { until, untilOrigin }: Cooldown) =>
    Effect.tap(sql`INSERT INTO cooldown (account, origin, until, until_origin) VALUES (${account}, ${origin}, ${until}, ${untilOrigin})
      ON CONFLICT (account, origin) DO UPDATE SET until = excluded.until, until_origin = excluded.until_origin WHERE excluded.until > cooldown.until`, () => announced);

  const coolDown = (account: string, origin: string, cooldown: Cooldown) => Effect.asVoid(coolDownIn(account, origin, cooldown));

  const cooled = (account: string, origin: string) => Effect.flatMap(Clock.currentTimeMillis, (now) => cooling({ account, origin, effect: "read" }, now));

  const longestCooldown = (accounts: ReadonlyArray<string>) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.map(
        sql<{ readonly until: number; readonly until_origin: Origin }>`SELECT until, until_origin FROM cooldown WHERE account IN (SELECT value FROM json_each(${JSON.stringify(accounts)})) AND until > ${now} ORDER BY until DESC LIMIT 1`,
        ([row]): Cooldown | undefined => (row === undefined ? undefined : { until: row.until, untilOrigin: row.until_origin }),
      ),
    );

  const cooldownAfter = (accounts: ReadonlyArray<string>, after: number): Effect.Effect<Cooldown, SqlError.SqlError> =>
    Effect.suspend(() => {
      const changed = cooledDown;
      return Effect.flatMap(longestCooldown(accounts), (found) => (found !== undefined && found.until > after ? Effect.succeed(found) : Effect.andThen(changed.await, cooldownAfter(accounts, after))));
    });

  const takeOver = (account: string, former: ReadonlyArray<string>) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const accounts = JSON.stringify(former);
        yield* sql`INSERT INTO counter (account, kind, name, starts, spent, taken)
          SELECT ${account}, kind, name, starts, SUM(spent), SUM(spent) FROM counter WHERE account IN (SELECT value FROM json_each(${accounts})) AND starts > ${now - longestWindow} GROUP BY kind, name, starts
          ON CONFLICT (account, kind, name, starts) DO UPDATE SET spent = spent - taken + excluded.spent, taken = excluded.taken`;
        const holds = yield* sql<{ readonly origin: string; readonly until: number; readonly until_origin: Origin }>`SELECT origin, until, until_origin FROM cooldown WHERE account IN (SELECT value FROM json_each(${accounts})) AND until > ${now}`;
        for (const { origin, until, until_origin } of holds) yield* coolDownIn(account, origin, { until, untilOrigin: until_origin });
        yield* sql`INSERT INTO former_account (account, former) SELECT ${account}, value FROM json_each(${accounts}) WHERE true ON CONFLICT DO NOTHING`;
      }),
    );

  const passedOn = (former: ReadonlyArray<string>) => Effect.asVoid(sql`DELETE FROM counter WHERE account IN (SELECT value FROM json_each(${JSON.stringify(former)}))`);

  const setShare = (account: string, kind: LimitKey, name: string, numerator: number, denominator: number, expiresAt: number | null = null) =>
    Effect.asVoid(
      sql`INSERT INTO share (account, kind, name, numerator, denominator, expires_at) VALUES (${account}, ${kind}, ${name}, ${numerator}, ${denominator}, ${expiresAt})
        ON CONFLICT (account, kind, name) DO UPDATE SET numerator = excluded.numerator, denominator = excluded.denominator, expires_at = excluded.expires_at`,
    );

  const fenceOf = (account: string, entity: string) => Effect.map(sql<{ readonly epoch: number }>`SELECT COALESCE((SELECT epoch FROM fence WHERE account = ${account} AND entity = ${entity}), (SELECT at FROM renewal), 0) AS epoch`, (rows) => rows[0]?.epoch ?? 0);

  const storable = (account: string, entity: string, epoch: number) =>
    Effect.gen(function* () {
      if ((yield* fenceOf(account, entity)) !== epoch) return false;
      const open = yield* sql<{ readonly id: string }>`SELECT claim.id FROM claim INDEXED BY claim_running JOIN invalidation ON invalidation.claim = claim.id
        WHERE claim.account = ${account} AND invalidation.entity = ${entity} AND claim.state = 'dispatched' AND claim.outcome IS NULL LIMIT 1`;
      return open.length === 0;
    });

  const balances = (account: string, budget: Budget, names: { readonly class: string; readonly route: string }, at?: number) =>
    Effect.gen(function* () {
      const now = at ?? (yield* Clock.currentTimeMillis);
      const classLimit = yield* effective(account, "class", names.class, budget.classLimit, now);
      const routeLimit = yield* effective(account, "route", names.route, budget.routeLimit, now);
      const dayLimit = yield* effective(account, "day", "", budget.dayLimit, now);
      const slots = yield* freePlaces(account, names.route, routeLimit.limit, now);
      const counted = {
        class: { limit: budget.classLimit, effective: classLimit.limit, shared: classLimit.shared, ...(yield* countedIn(account, "class", names.class, budget.classWindow(now).start)) },
        route: { limit: budget.routeLimit, effective: routeLimit.limit, shared: routeLimit.shared, spent: routeLimit.limit - slots.free.length, resetAt: slots.free.length < routeLimit.limit ? slots.resetAt : null },
        day: { limit: budget.dayLimit, effective: dayLimit.limit, shared: dayLimit.shared, ...(yield* countedIn(account, "day", "", budget.dayWindow(now).start)) },
      };
      return { ...counted, class: yield* withHold(counted.class, budget.classWindow(now), now), day: yield* withHold(counted.day, budget.dayWindow(now), now) };
    });

  const record = (row: Omit<HistoryRow, "at">) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* recorded(row, now);
        yield* sql`DELETE FROM history WHERE at <= ${now - historySpan}`;
      }),
    );

  const extract = (account: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.map(
        sql<Omit<HistoryRow, "unit"> & { readonly unit: Unit }>`SELECT account, operation, requests, at, result, unit FROM history WHERE account = ${account} AND at > ${now - historySpan} ORDER BY at, id`,
        (rows) => rows.map(({ unit, ...row }): HistoryRow => (unit === "call" ? { ...row, unit } : row)),
      ),
    );

  const consumeDuplicate = (occurrence: Occurrence, claim: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.asVoid(sql`INSERT INTO occurrence (source, place, claim, disposition, consumed) VALUES (${occurrence.source}, ${occurrence.place}, ${claim}, 'duplicate', ${now}) ON CONFLICT (source, place) DO NOTHING`),
    );

  const resumable = sql<{ readonly source: string; readonly place: string; readonly claim: string }>`SELECT source, place, claim FROM occurrence WHERE consumed IS NULL ORDER BY source, place`;

  const occurrences = sql<{ readonly source: string; readonly place: string; readonly claim: string; readonly disposition: string; readonly consumed: number | null }>`SELECT source, place, claim, disposition, consumed FROM occurrence ORDER BY source, place`;

  const claims = Effect.map(sql<ClaimRow>`SELECT ${columns} FROM claim ORDER BY created_at, id`, (rows) => rows.map(claimOf));

  const invalidated = (claim: string) =>
    Effect.map(sql<{ readonly entity: string }>`SELECT entity FROM invalidation WHERE claim = ${claim} ORDER BY entity`, (rows) => rows.map((row) => row.entity));

  const fences = (keys: ReadonlyArray<{ readonly account: string; readonly entity: string }>) =>
    Effect.map(
      sql<{ readonly account: string; readonly entity: string; readonly epoch: number; readonly open: number }>`WITH requested AS (
          SELECT CAST(key AS INTEGER) AS ordinal, json_extract(value, '$.account') AS account, json_extract(value, '$.entity') AS entity FROM json_each(${JSON.stringify(keys)})
        )
        SELECT requested.account, requested.entity, COALESCE(fence.epoch, (SELECT at FROM renewal), 0) AS epoch,
          EXISTS (SELECT 1 FROM claim INDEXED BY claim_running JOIN invalidation ON invalidation.claim = claim.id
            WHERE claim.account = requested.account AND invalidation.entity = requested.entity AND claim.state = 'dispatched' AND claim.outcome IS NULL) AS open
        FROM requested LEFT JOIN fence ON fence.account = requested.account AND fence.entity = requested.entity
        ORDER BY requested.ordinal`,
      (rows) => rows.map(({ account, entity, epoch, open }) => ({ account, entity, epoch, open: open === 1 })),
    );

  const openSession = ({ account, scope }: SessionOwner) =>
    Effect.gen(function* () {
      const id = crypto.randomUUID();
      yield* sql`INSERT INTO author_session (id, account, scope, opened_at) VALUES (${id}, ${account}, ${scope}, ${yield* Clock.currentTimeMillis})`;
      return id;
    });

  const endSession = ({ account, scope }: SessionOwner, session: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.andThen(sql`UPDATE author_session SET ended_at = ${now} WHERE id = ${session} AND account = ${account} AND scope = ${scope} AND ended_at IS NULL`, afterwards(account, Effect.succeed(session))));

  const isSessionOpen = ({ account, scope }: SessionOwner, session: string) =>
    Effect.map(sql`SELECT id FROM author_session WHERE id = ${session} AND account = ${account} AND scope = ${scope} AND ended_at IS NULL`, (rows) => rows.length > 0);

  const actionBy = (key: "claim.id" | "claim.repeat_of" | "author_action.after", value: string, session: string) =>
    Effect.map(
      sql<ActionRow>`SELECT claim.id, claim.state, claim.outcome, claim.repeat_of, claim.attempt, author_action.after, author_action.fingerprint, author_action.capture, author_action.disposition
        FROM author_action JOIN claim ON claim.id = author_action.claim WHERE author_action.session = ${session} AND ${sql.literal(key)} = ${value}`,
      ([row]) => row,
    );

  const receiptOf = (session: string, id: string) => Effect.map(actionBy("claim.id", id, session), (row) => (row === undefined ? undefined : actionReceiptOf(row)));

  const chainPosition = ({ account, scope, session, after, fingerprint, repeatOf }: NamedAction): Effect.Effect<Position, SqlError.SqlError> =>
    Effect.gen(function* () {
      const [held] = yield* sql<{ readonly ended_at: number | null }>`SELECT ended_at FROM author_session WHERE id = ${session} AND account = ${account} AND scope = ${scope}`;
      if (held === undefined) return { _tag: "Unusable", reason: "unknownSession" };
      const winner = yield* actionBy("author_action.after", after, session);
      if (winner !== undefined) return winner.fingerprint === fingerprint && winner.repeat_of === (repeatOf ?? null) ? { _tag: "Recorded", receipt: actionReceiptOf(winner) } : { _tag: "Taken", winner: winner.id };
      if (held.ended_at !== null) return { _tag: "Unusable", reason: "endedSession" };
      if (after !== session) {
        const predecessor = yield* actionBy("claim.id", after, session);
        if (predecessor === undefined) return { _tag: "Unusable", reason: "unknownPredecessor" };
        if (predecessor.outcome === null) return { _tag: "Unusable", reason: "predecessorRunning" };
      }
      if (repeatOf === undefined) return { _tag: "Free" };
      const repeated = yield* actionBy("claim.id", repeatOf, session);
      if (repeated === undefined || repeated.fingerprint !== fingerprint) return { _tag: "Unusable", reason: "invalidRepeat" };
      if (repeated.state !== "settled") return { _tag: "RepeatOpen", attempt: repeated.id };
      const repeat = yield* actionBy("claim.repeat_of", repeatOf, session);
      return repeat === undefined ? { _tag: "Free" } : { _tag: "Recorded", receipt: actionReceiptOf(repeat) };
    });

  const markAction = (id: string, action: NamedAction, { origin, capture, invalidates }: ActionMark) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const position = yield* chainPosition(action);
        yield* at("position");
        if (position._tag !== "Free") return position;
        const now = yield* Clock.currentTimeMillis;
        const { account, scope, session, after, tool, fingerprint, repeatOf } = action;
        yield* sql`INSERT INTO claim (id, account, scope, tool, operation, effect, repeat_of, origin, class, route, weight, requests, class_start, day_start, state, created_at, dispatched_at, attempt)
          VALUES (${id}, ${account}, ${scope}, ${tool}, ${tool}, 'write', ${repeatOf ?? null}, ${origin}, '', '', 1, 1, 0, 0, 'dispatched', ${now}, ${now}, ${encodeAttempt(pending)})`;
        yield* sql`INSERT INTO author_action (claim, session, after, fingerprint, capture, disposition) VALUES (${id}, ${session}, ${after}, ${fingerprint}, ${capture}, 'pending')`;
        for (const entity of scopedFences(invalidates)) yield* sql`INSERT INTO invalidation (claim, entity) VALUES (${id}, ${entity})`;
        yield* bumpFences(id, account);
        return position;
      }),
    );

  const pendingCaptures = Effect.map(
    sql<ActionRow & SessionOwner>`SELECT claim.id, claim.state, claim.outcome, claim.repeat_of, claim.attempt, author_action.after, author_action.fingerprint, author_action.capture, author_action.disposition, author_session.account, author_session.scope
      FROM author_action JOIN claim ON claim.id = author_action.claim JOIN author_session ON author_session.id = author_action.session WHERE author_action.disposition = 'pending' ORDER BY claim.created_at`,
    (rows) => rows.map((row) => ({ owner: { account: row.account, scope: row.scope }, receipt: actionReceiptOf(row) })),
  );

  const captureEnded = ({ account, scope }: SessionOwner, id: string, disposition: CaptureDisposition) =>
    Effect.asVoid(sql`UPDATE author_action SET disposition = ${disposition} WHERE claim = ${id} AND disposition = 'pending' AND session IN (SELECT id FROM author_session WHERE account = ${account} AND scope = ${scope})`);

  return { openSession, endSession, isSessionOpen, chainPosition, receiptOf, markAction, pendingCaptures, captureEnded, admit, handoff, clearAt, inLine, settle, release, account, spend, resume, recover, find, attemptOf, attemptInScope, attemptByIntent, accountsOf, attemptsOf, writtenTools, writesOf, renewedAt, coolDown, cooled, longestCooldown, cooldownAfter, takeOver, passedOn, setShare, fenceOf, storable, balances, record, extract, consumeDuplicate, resumable, occurrences, claims, stateOf, invalidated, fences, forget, forgetWriters, drop, emptiedAt };
};

export type Journal = ReturnType<typeof makeJournal>;
