import path from "node:path";
import type { Change, Checkpoint } from "@ownmcp.dev/bridge-sdk/connect";
import { HistoryRequest, type HistoryAnswer, Page } from "@ownmcp.dev/bridge-sdk/history";
import type { Message } from "@ownmcp.dev/bridge-sdk/message";
import { messageScope } from "@ownmcp.dev/mirror/intake";
import type { Mirror } from "@ownmcp.dev/mirror/mirror";
import { DateTime, Effect, Result, Schema } from "effect";
import type { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Carrier } from "../../../../packages/mirror/carrier.ts";
import { loggedAt } from "../../../../packages/mirror/test/changelog-support.ts";
import { columnsWith, runMirror } from "../../../../packages/mirror/test/mirror-support.ts";
import { carrier, scratch } from "../../../../packages/mirror/test/support.ts";
import { type BridgeNews, type Intake, type IntakeOptions, makeIntake } from "../../src/bridge/intake-commit.ts";
import { account as invented, address, alias, at, decodeEvent } from "./changes.ts";

const everyKind = ["MessageCreated", "MessageEdited", "MessageDeleted", "ReactionAdded", "ReactionRemoved", "ThreadUpdated", "ThreadCleared", "ThreadDeleted", "PersonUpdated", "RowObserved", "RowRemoved"] as const;

export const account: IntakeOptions["account"] = { ...invented, capabilities: { ...invented.capabilities, deliveries: [{ scope: "account", changeKinds: everyKind, delivery: "checkpointed" }] } };

export const confirmedEarly: IntakeOptions["account"] = { ...account, capabilities: { ...account.capabilities, deliveries: [{ scope: "account", changeKinds: ["MessageCreated", "ThreadUpdated"], delivery: "acknowledged_early" }] } };

const isNews = (event: ReturnType<typeof decodeEvent>): event is BridgeNews => event._tag !== "Health";

export const news = (event: unknown): BridgeNews => {
  const decoded = decodeEvent(event);
  if (!isNews(decoded)) throw new Error("this event is the health of a bridge");
  return decoded;
};

export const now = "2026-12-01T12:00:00.000Z";

export const millis = (time: string) => Date.parse(time.length === 5 ? at(time) : time);

const decodeRequest = Schema.decodeUnknownSync(HistoryRequest);

export const question = (id: string, chat = "garden") => decodeRequest({ id, thread: address(chat), direction: "backward", limit: 50 });

const decodePage = Schema.decodeUnknownSync(Page, { onExcessProperty: "error" });

interface Covered {
  readonly since?: string;
  readonly until?: string;
  readonly covered?: ReadonlyArray<string>;
}

export const coverage = ({ since, until, covered = ["text"] }: Covered) => ({ from: "first", to: "last", ...(since === undefined ? {} : { since: at(since) }), ...(until === undefined ? {} : { until: at(until) }), covered });

export const page = (rows: ReadonlyArray<Message>, { reached, more = "unknown", ...range }: Covered & { readonly reached?: string; readonly more?: string } = {}): Page => ({
  ...decodePage({ _tag: "Page", rows: [], more, ...(reached === undefined ? {} : { reached }), ...(range.since === undefined && range.covered === undefined ? {} : { coverage: coverage(range) }) }),
  rows,
});

export const batch = (changes: ReadonlyArray<Change>, { source = "live", request, checkpoint }: { readonly source?: "live" | "repair" | "history"; readonly request?: string; readonly checkpoint?: Checkpoint } = {}): BridgeNews => {
  const empty = news({ _tag: "Batch", source, changes: [], ...(request === undefined ? {} : { request }), ...(checkpoint === undefined ? {} : { checkpoint }) });
  return empty._tag === "Batch" ? { ...empty, changes } : empty;
};

export const step = (after: string | null, value: string, { epoch = "first", scope = "all" }: { readonly epoch?: string; readonly scope?: string } = {}): Checkpoint => ({ scope, epoch, after, value });

export const joined = (...named: Parameters<typeof alias>): BridgeNews => ({ _tag: "AliasFound", alias: alias(...named) });

export const gap = ({ chat, kinds = ["MessageCreated"], range, source = "live" }: { readonly chat?: string; readonly kinds?: ReadonlyArray<string>; readonly range?: { readonly from: string; readonly to: string }; readonly source?: string } = {}) =>
  news({ _tag: "SyncGap", source, changeKinds: kinds, ...(chat === undefined ? {} : { thread: address(chat) }), ...(range === undefined ? {} : { range }) });

const Body = Schema.fromJsonString(
  Schema.Struct({
    contentState: Schema.optionalKey(Schema.String),
    text: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
    row: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
    reactions: Schema.optionalKey(Schema.Array(Schema.Struct({ userId: Schema.NullOr(Schema.String), emoji: Schema.String }))),
  }),
);

const decodeBody = Schema.decodeUnknownSync(Body);

const lineOf = ({ kind, id, body }: { readonly kind: string; readonly id: string; readonly body: string }) => {
  const { contentState, text, name, row, reactions = [] } = decodeBody(body);
  if (kind !== "message") return `${kind} ${id}: ${row?.name ?? name}`;
  const [message, chat] = JSON.parse(id);
  return `${message}@${chat} ${contentState === "normal" ? `"${text}"` : contentState}${reactions.map(({ userId, emoji }) => ` ${userId}${emoji}`).join("")}`;
};

const clockOf = (time: number) => new Date(time).toISOString().slice(11, 23).replace(":00.000", "");

export const inspected = (sql: SqlClient.SqlClient) => {
  const held = Effect.map(sql<{ readonly kind: string; readonly id: string; readonly body: string }>`SELECT kind, id, body FROM entity WHERE removed_at IS NULL`, (rows) => rows.map(lineOf).toSorted());
  const lost = Effect.map(
    sql<{ readonly scope: string | null; readonly epoch: string; readonly start: string | null; readonly end: string | null; readonly kinds: string }>`SELECT scope, epoch, start, end, kinds FROM change_gap ORDER BY seq`,
    (rows) => rows.map(({ scope, epoch, start, end, kinds }) => [scope ?? "everywhere", JSON.parse(kinds).join("+"), ...(epoch === "" ? [] : [epoch]), ...(start === null && end === null ? [] : [`${start ?? "?"}-${end ?? "?"}`])].join(" ")),
  );
  const ranges = Effect.map(sql<{ readonly scope: string; readonly start: number; readonly end: number }>`SELECT scope, start, end FROM coverage ORDER BY scope, start`, (rows) => rows.map(({ scope, start, end }) => `${scope} ${clockOf(start)}-${clockOf(end)}`));
  const checkpoints = Effect.map(sql<{ readonly scope: string; readonly epoch: string; readonly token: string }>`SELECT scope, epoch, token FROM change_checkpoint ORDER BY scope`, (rows) => rows.map(({ scope, epoch, token }) => `${scope} ${epoch} ${token}`));
  const occurrences = Effect.map(sql<{ readonly occurrence: string; readonly kind: string; readonly id: string; readonly body: string | null }>`SELECT occurrence, kind, id, body FROM change_occurrence ORDER BY seq`, (rows) =>
    rows.map(({ occurrence, kind, id, body }) => `${occurrence} ${body === null ? `${kind} removed` : lineOf({ kind, id, body })}`),
  );
  const left = Effect.map(sql<{ readonly occurrence: string }>`SELECT occurrence FROM intake_left ORDER BY occurrence`, (rows) => rows.map(({ occurrence }) => occurrence));
  const questions = Effect.map(sql<{ readonly request: string; readonly reached: string | null; readonly more: string | null; readonly done: number }>`SELECT request, reached, more, done FROM intake_history ORDER BY request`, (rows) =>
    rows.map(({ request, reached, more, done }) => `${request} ${done === 1 ? "closed" : "open"} ${reached ?? "-"} ${more ?? "-"}`),
  );
  const sequence = Effect.map(sql<{ readonly sequence: number }>`SELECT sequence FROM change_log`, ([row]) => row?.sequence);
  const tables = Effect.gen(function* () {
    const names = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'intake_%' OR name LIKE 'change_%' OR name IN ('entity', 'coverage')) ORDER BY name`;
    return yield* Effect.forEach(names, ({ name }) => Effect.map(sql`SELECT * FROM ${sql(name)}`, (rows) => JSON.stringify([name, rows])));
  });
  return { held, lost, ranges, checkpoints, occurrences, left, questions, sequence, tables, columns: (text: string) => columnsWith(sql, text) };
};

export interface Life extends ReturnType<typeof inspected> {
  readonly intake: Intake;
  readonly mirror: Mirror;
  readonly sql: SqlClient.SqlClient;
  readonly read: SqlClient.SqlClient;
  readonly hints: ReadonlyArray<number>;
  readonly begun: ReadonlyArray<Checkpoint>;
  readonly takes: (...events: ReadonlyArray<BridgeNews>) => Effect.Effect<void, unknown>;
  readonly live: (...changes: ReadonlyArray<Change>) => Effect.Effect<void, unknown>;
  readonly refusal: (event: BridgeNews) => Effect.Effect<string | undefined, unknown>;
  readonly asks: (id: string, chat?: string) => Effect.Effect<void, unknown>;
  readonly answers: (id: string, answer: HistoryAnswer, chat?: string) => Effect.Effect<ReadonlyArray<string>, unknown>;
  readonly covers: (chat: string, from: string, to: string) => Effect.Effect<boolean, unknown>;
}

export interface LifeOptions extends Partial<Pick<IntakeOptions, "account" | "journal" | "partSize" | "betweenParts">> {
  readonly around?: (mirror: Mirror, sql: SqlClient.SqlClient) => Mirror;
  readonly carrier?: Carrier["Service"];
}

type Services = Effect.Services<ReturnType<typeof loggedAt>>;

export const current = () => true;

const shownBy = (message: Message) => (message.contentState === "normal" ? `${message.id} "${message.text}"` : `${message.id} ${message.contentState}`);

export const refusalOf = (work: Effect.Effect<unknown, unknown>) =>
  Effect.map(Effect.result(work), (outcome) => {
    if (Result.isSuccess(outcome)) return undefined;
    const { failure } = outcome;
    return typeof failure === "object" && failure !== null && "reason" in failure ? `${failure.reason}` : `${failure}`;
  });

const lived = <A>(file: string, generation: "fresh" | "retained", { around = (mirror) => mirror, carrier: own = carrier, ...options }: LifeOptions, use: (life: Life) => Effect.Effect<A, unknown, Services>) =>
  Effect.gen(function* () {
    const { mirror, sql, read, hints } = yield* Effect.provideService(loggedAt(file, generation), Carrier, own);
    const intake = makeIntake({ account, journal: { fenceOf: () => Effect.succeed(0) }, ...options, mirror: around(mirror, sql), sql });
    const begun = yield* intake.begins;
    const takes: Life["takes"] = (...events) => Effect.forEach(events, (event) => intake.takes(event, current), { discard: true });
    return yield* use({
      intake,
      mirror,
      sql,
      read,
      hints,
      begun,
      ...inspected(sql),
      takes,
      live: (...changes) => takes(batch(changes)),
      refusal: (event) => refusalOf(intake.takes(event, current)),
      asks: (id, chat) => intake.asks(question(id, chat), current),
      answers: (id, answer, chat) => Effect.map(intake.answers(question(id, chat), answer, current), (shown) => (shown?._tag === "Page" ? shown.rows.map(shownBy) : [])),
      covers: (chat, from, to) => mirror.covers(messageScope(chat), millis(from), millis(to), { kinds: ["message"] }),
    });
  }).pipe(Effect.scoped);

export type Starts = <A>(use: (life: Life) => Effect.Effect<A, unknown, Services>, options?: LifeOptions) => Effect.Effect<A, unknown, Services>;

export const onStore = <A>(use: (starts: Starts) => Effect.Effect<A, unknown, Services>) =>
  scratch((directory) => {
    let generation: "fresh" | "retained" = "fresh";
    const starts: Starts = (work, options = {}) =>
      Effect.suspend(() => {
        const own = generation;
        generation = "retained";
        return lived(path.join(directory, "a.db"), own, options, work);
      });
    return runMirror(Effect.andThen(TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(now))), use(starts)));
  });

export const inOneLife = <A>(use: (life: Life) => Effect.Effect<A, unknown, Services>, options?: LifeOptions) => onStore((starts) => starts(use, options));
