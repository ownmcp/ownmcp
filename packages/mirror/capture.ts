import { randomBytes, randomInt } from "node:crypto";
import { existsSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";
import { AuthorCause, AuthorOutcome, DispatchState } from "@ownmcp.dev/contracts/authoring";
import { type RedactedJson, type RedactedText, serialized } from "@ownmcp.dev/core/redact";
import { Clock, Effect, Exit, Latch, Option, Predicate, Result, Schema, Scope, Semaphore } from "effect";
import type { Reactivity } from "effect/reactivity";
import { SqlClient, type SqlError } from "effect/sql";
import type { Carrier } from "./carrier.ts";
import { type CredentialRef, Credentials, isMalformed, keyFor, removedWith } from "./credential.ts";
import { ClassHeld, heldBy, removedFiles } from "./erase.ts";
import type { CaptureOwner, CaptureRow, Fence } from "./fence.ts";
import { StoreLocked } from "./gate.ts";
import type { Growth, Purpose } from "./storage-authority.ts";
import { creationLimitOf, diagnosed } from "./storage-limit.ts";
import { create, type Migrations, open as openStore, storeBytes, StoreRefused, syncedDirectory } from "./store.ts";

const mebibyte = 1024 * 1024;

export const captureLimits = {
  store: 1024 * mebibyte,
  capture: 16 * mebibyte,
  bodies: 15 * mebibyte,
  disk: 40 * mebibyte,
  row: 64,
  outcome: 512,
  shownFor: 30 * 24 * 60 * 60 * 1000,
} as const;

export const captureMigrations = {
  "0001_captures": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE held (id INTEGER PRIMARY KEY CHECK (id = 1), bytes INTEGER NOT NULL CHECK (bytes >= 0))`;
    yield* sql`INSERT INTO held (id, bytes) VALUES (1, 0)`;
    yield* sql`CREATE TABLE capture (number INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, opened INTEGER NOT NULL, ended INTEGER, uncounted INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL)`;
    yield* sql`CREATE TABLE entry (number INTEGER PRIMARY KEY, capture INTEGER NOT NULL REFERENCES capture (number), at INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, sent_state TEXT, sent TEXT, received_state TEXT, received TEXT)`;
    yield* sql`CREATE INDEX entry_capture ON entry (capture)`;
  }),
} satisfies Migrations;

export const CaptureCause = Schema.Literals(["locked", "keyMissing", "unreadable", "storeFull", "diskFull"]);
export type CaptureCause = typeof CaptureCause.Type;

export class CaptureRefused extends Schema.TaggedError<CaptureRefused>()("CaptureRefused", { cause: CaptureCause }) {}

export class CaptureLost extends Schema.TaggedError<CaptureLost>()("CaptureLost", { cause: Schema.Literals(["closed", "unreadable", "diskFull"]) }) {}

const WithheldState = Schema.Literals(["absent", "overLimit", "unsupported", "invalid", "unavailable", "incomplete"]);
type WithheldState = typeof WithheldState.Type;

export type RecordedBody = { readonly state: "complete" | "cut" | "outline"; readonly text: RedactedText } | { readonly state: WithheldState };

const Evidence = Schema.Literals(["batch", "body-unavailable", "listener", "navigation-traffic", "unlinked"]);
export type RecordedEvidence = typeof Evidence.Type;

const Closed = Schema.Literals(["ended", "lost"]);

const Compared = Schema.Literals(["compared", "unread"]);

const Failed = Schema.Struct({ error: Schema.optionalKey(Schema.String), blocked: Schema.optionalKey(Schema.String), cors: Schema.optionalKey(Schema.String), canceled: Schema.optionalKey(Schema.Literal(true)) });
type RecordedFailure = typeof Failed.Type;

const CookieChanger = Schema.Literals(["reply", "browser", "expiry", "unheard"]);
const CookieChange = Schema.Literals(["set", "deleted", "refused", "withheld"]);

export type RecordedAction =
  | { readonly kind: "navigate"; readonly address: RedactedText }
  | { readonly kind: "type"; readonly role: RedactedText; readonly number: number }
  | { readonly kind: "click" | "press" | "wait" | "snapshot"; readonly target: RedactedJson };

const RecordedSource = Schema.Literals(["ownChrome"]);
export type RecordedSource = typeof RecordedSource.Type;

export interface Opening {
  readonly purpose: Extract<Purpose, "externalMutation" | "observation">;
  readonly source?: RecordedSource;
}

export interface RecordedRequest {
  readonly reference: number;
  readonly at: number;
  readonly until?: number;
  readonly kind?: string;
  readonly size?: number;
  readonly sentSize?: number;
  readonly streamed?: true;
  readonly redirectedFrom?: number;
  readonly failed?: RecordedFailure;
  readonly evidence: RecordedEvidence;
  readonly positions?: number;
  readonly method: RedactedText;
  readonly address: RedactedText | null;
  readonly status: number | null;
  readonly headers: RedactedJson | null;
  readonly cookies?: ReadonlyArray<RedactedText>;
  readonly sent: RecordedBody;
  readonly received: RecordedBody;
}

export interface RecordedCookie {
  readonly at: number;
  readonly by: typeof CookieChanger.Type;
  readonly change: typeof CookieChange.Type;
  readonly request?: number;
  readonly name: RedactedText;
  readonly value?: RedactedText;
  readonly domain?: RedactedText;
  readonly path?: RedactedText;
  readonly expires?: number;
  readonly httpOnly: boolean;
  readonly reasons: ReadonlyArray<string>;
}

export interface RecordedMessage {
  readonly socket: number;
  readonly at: number;
  readonly size?: number;
  readonly sent?: RecordedBody;
  readonly received?: RecordedBody;
}

export interface RecordedObserved {
  readonly sockets: { readonly sent: number; readonly received: number };
  readonly excluded: number;
  readonly closed: typeof Closed.Type;
  readonly cookies?: typeof Compared.Type;
}

export type KeptBody = { readonly state: "complete" | "cut" | "outline"; readonly text: string } | { readonly state: WithheldState };

export interface CaptureEntry {
  readonly at: number;
  readonly kind: string;
  readonly detail: unknown;
  readonly sent?: KeptBody;
  readonly received?: KeptBody;
}

export interface CaptureSummary {
  readonly id: string;
  readonly opened: number;
  readonly ended: number | null;
  readonly bytes: number;
  readonly uncounted: number;
}

export interface SettledCapture {
  readonly ended: boolean;
  readonly closed?: RecordedObserved["closed"];
  readonly hops?: number;
  readonly sockets?: RecordedObserved["sockets"];
}

export interface Recording {
  readonly id: string;
  readonly action: (action: RecordedAction) => Effect.Effect<void, CaptureLost>;
  readonly request: (request: RecordedRequest) => Effect.Effect<void, CaptureLost>;
  readonly cookie: (cookie: RecordedCookie) => Effect.Effect<void, CaptureLost>;
  readonly message: (message: RecordedMessage) => Effect.Effect<void, CaptureLost>;
  readonly observed: (observed: RecordedObserved) => Effect.Effect<void, CaptureLost>;
  readonly outcome: (outcome: RecordedOutcome) => Effect.Effect<void, CaptureLost>;
  readonly stopped: Effect.Effect<void>;
  readonly end: Effect.Effect<void, CaptureLost>;
}

export interface OwnerSummary {
  readonly owner: CaptureOwner;
  readonly bytes: number;
  readonly opens: boolean;
}

export interface CaptureOptions {
  readonly directory: string;
  readonly fence: Fence;
  readonly growth: Growth;
  readonly ceiling?: number;
}

interface Live {
  readonly name: string;
  readonly file: string;
  readonly sql: SqlClient.SqlClient;
  readonly scope: Scope.Closeable;
  readonly turn: Semaphore.Semaphore;
  readonly recordings: Set<Scope.Closeable>;
  users: number;
  closed: boolean;
}

interface Room {
  left: number;
}

const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
const freshId = () => Array.from({ length: 12 }, () => alphabet[randomInt(alphabet.length)]).join("");
const freshGeneration = () => randomBytes(6).toString("hex");

const accountOf = ({ kind, id }: CaptureRow) => `${kind}/${id}`;
const refOf = (row: CaptureRow): CredentialRef => ({ purpose: "capture", account: accountOf(row), generation: row.generation });
const nameOf = (row: CaptureRow) => `${accountOf(row)}/${row.generation}`;

const ownerOf = ({ id, site }: CaptureRow): CaptureOwner => (site === null ? { _tag: "Account", account: id } : { _tag: "Site", site });

const actionDetail = (action: RecordedAction) => {
  if (action.kind === "navigate") return JSON.stringify({ address: action.address });
  return action.kind === "type" ? JSON.stringify({ role: action.role, text: `[typed:${action.number}]` }) : serialized(action.target);
};

const sizeOf = (text: string) => Buffer.byteLength(text);

const bodySize = (body: RecordedBody) => ("text" in body ? sizeOf(body.text) : 0);

type Written = { readonly state: KeptBody["state"]; readonly text: string | null };

const whole = (body: RecordedBody): Written => ({ state: body.state, text: "text" in body ? body.text : null });

const refusedBy = (error: unknown): CaptureCause | undefined => {
  if (error instanceof CaptureLost) return error.cause === "diskFull" ? "diskFull" : "unreadable";
  if (Predicate.isTagged(error, "StorageFull")) return "diskFull";
  if (error instanceof StoreLocked) return isMalformed(error) ? "unreadable" : "locked";
  if (error instanceof StoreRefused) return error.reason === "KeyMissing" ? "keyMissing" : "unreadable";
  return undefined;
};

const BodyState = Schema.Union([Schema.Literals(["complete", "cut", "outline"]), WithheldState]);

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const RequestDetail = Schema.Struct({
  reference: Count,
  evidence: Evidence,
  positions: Schema.optionalKey(Count),
  until: Schema.optionalKey(Count),
  kind: Schema.optionalKey(Schema.String),
  size: Schema.optionalKey(Count),
  sentSize: Schema.optionalKey(Count),
  streamed: Schema.optionalKey(Schema.Literal(true)),
  redirectedFrom: Schema.optionalKey(Count),
  failed: Schema.optionalKey(Failed),
  method: Schema.String,
  address: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.Number),
  headers: Schema.Unknown,
  cookies: Schema.optionalKey(Schema.Array(Schema.String)),
});

const CookieDetail = Schema.Struct({
  by: CookieChanger,
  change: CookieChange,
  request: Schema.optionalKey(Count),
  name: Schema.String,
  value: Schema.optionalKey(Schema.String),
  domain: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  expires: Schema.optionalKey(Schema.Number),
  httpOnly: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
});

const MessageDetail = Schema.Struct({ socket: Count, size: Schema.optionalKey(Count) });

const ObservedDetail = Schema.Struct({ sockets: Schema.Struct({ sent: Count, received: Count }), excluded: Count, closed: Closed, cookies: Schema.optionalKey(Compared) });

const SourceDetail = Schema.Struct({ browser: RecordedSource });

const OutcomeDetail = Schema.Struct({ dispatch: DispatchState, outcome: Schema.optionalKey(AuthorOutcome), cause: Schema.optionalKey(AuthorCause) });
export type RecordedOutcome = typeof OutcomeDetail.Type;

const outcomeDetail = Schema.encodeSync(Schema.fromJsonString(OutcomeDetail));

const storedObserved = Schema.decodeUnknownOption(Schema.fromJsonString(ObservedDetail));

const details: { readonly [kind: string]: (detail: unknown) => unknown } = {
  source: Schema.decodeUnknownSync(SourceDetail),
  request: Schema.decodeUnknownSync(RequestDetail),
  cookie: Schema.decodeUnknownSync(CookieDetail),
  message: Schema.decodeUnknownSync(MessageDetail),
  observed: Schema.decodeUnknownSync(ObservedDetail),
  outcome: Schema.decodeUnknownSync(OutcomeDetail),
};

const EntryRow = Schema.Struct({
  at: Schema.Number,
  kind: Schema.String,
  detail: Schema.fromJsonString(Schema.Unknown),
  sentState: Schema.NullOr(BodyState),
  sent: Schema.NullOr(Schema.String),
  receivedState: Schema.NullOr(BodyState),
  received: Schema.NullOr(Schema.String),
});
const decodeEntry = Schema.decodeUnknownSync(EntryRow);

const kept = (state: KeptBody["state"], text: string | null): KeptBody => (state === "complete" || state === "cut" || state === "outline" ? { state, text: text ?? "" } : { state });

const entryOf = (row: object): CaptureEntry => {
  const { at, kind, detail, sentState, sent, receivedState, received } = decodeEntry(row);
  return { at, kind, detail: details[kind]?.(detail) ?? detail, ...(sentState === null ? {} : { sent: kept(sentState, sent) }), ...(receivedState === null ? {} : { received: kept(receivedState, received) }) };
};

export const makeCaptures = (options: CaptureOptions) =>
  Effect.gen(function* () {
    const { directory, fence, growth, ceiling = captureLimits.store } = options;
    const context = yield* Effect.context<Carrier | Credentials | Reactivity.Reactivity>();
    const removeKey = removedWith(yield* Credentials);
    const one = yield* Semaphore.make(1);
    const left = yield* Latch.make(false);
    const lives = new Map<string, Live>();
    const known = new Map<string, number>();
    const rooms = new Set<Room>();
    const running = new Set<string>();

    const alone = <A, E, R>(work: Effect.Effect<A, E, R>) => one.withPermits(1)(Effect.uninterruptible(work));
    const directoryOf = (row: CaptureRow) => path.join(directory, row.kind, row.id, row.generation);
    const fileOf = (row: CaptureRow) => path.join(directoryOf(row), "captures.db");
    const storeOf = (row: CaptureRow) => ({ path: fileOf(row), identity: accountOf(row), migrations: captureMigrations });

    const refused = (error: unknown) =>
      Effect.gen(function* () {
        if (error instanceof CaptureRefused) return error;
        const cause = refusedBy(error) ?? ((yield* creationLimitOf(directory, error)) === undefined ? "unreadable" : "diskFull");
        return new CaptureRefused({ cause });
      });
    const refusing = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.catch(work, (error) => Effect.flatMap(refused(error), (refusal) => Effect.fail(refusal)));

    const connected = (row: CaptureRow) =>
      Effect.gen(function* () {
        const held = lives.get(nameOf(row));
        if (held !== undefined) return held;
        const scope = yield* Scope.make();
        const opening = Effect.gen(function* () {
          const sql = yield* openStore({ ...storeOf(row), key: yield* keyFor(refOf(row), "retained"), generation: "retained" });
          const [sum] = yield* sql<{ readonly bytes: number }>`SELECT bytes FROM held`;
          known.set(nameOf(row), sum?.bytes ?? 0);
          return { name: nameOf(row), file: fileOf(row), sql, scope, turn: yield* Semaphore.make(1), recordings: new Set(), users: 0, closed: false } satisfies Live as Live;
        });
        const live = yield* opening.pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideContext(context),
          Effect.onError(() => Scope.close(scope, Exit.void)),
        );
        lives.set(live.name, live);
        return live;
      });

    const using = (row: CaptureRow) =>
      Effect.acquireRelease(
        Effect.tap(connected(row), (live) => Effect.sync(() => void live.users++)),
        (live) =>
          Effect.suspend(() => {
            live.users--;
            if (live.users > 0 || live.closed) return Effect.void;
            live.closed = true;
            lives.delete(nameOf(row));
            return Scope.close(live.scope, Exit.void);
          }),
      );

    const closed = (row: CaptureRow) =>
      Effect.suspend(() => {
        const live = lives.get(nameOf(row));
        if (live === undefined) return Effect.void;
        return live.turn.withPermits(1)(
          Effect.gen(function* () {
            live.closed = true;
            lives.delete(nameOf(row));
            yield* Scope.close(live.scope, Exit.void);
            yield* Effect.forEach([...live.recordings], (recording) => Scope.close(recording, Exit.void), { discard: true });
          }),
        );
      });

    const measured = (row: CaptureRow) =>
      Effect.gen(function* () {
        const name = nameOf(row);
        if (row.state === "open" && !known.has(name)) yield* Effect.ignore(Effect.scoped(using(row)));
        return () => (row.state === "open" ? known.get(name) : undefined) ?? storeBytes(fileOf(row));
      });

    const roomFor = Effect.gen(function* () {
      const sizes = yield* Effect.forEach(yield* fence.captures, measured);
      return yield* Effect.acquireRelease(
        Effect.suspend(() => {
          const held = sizes.reduce((total, size) => total + size(), 0) + [...rooms].reduce((total, { left }) => total + left, 0);
          if (held + captureLimits.capture > ceiling) return Effect.fail(new CaptureRefused({ cause: "storeFull" }));
          const room: Room = { left: captureLimits.capture };
          rooms.add(room);
          return Effect.succeed(room);
        }),
        (room) => Effect.sync(() => void rooms.delete(room)),
      );
    });

    const kept = (owner: CaptureOwner) =>
      Effect.gen(function* () {
        const row = yield* fence.captureProposed(owner, { id: freshId(), generation: freshGeneration() });
        if (row.state === "open") return row;
        const made = Effect.gen(function* () {
          yield* create({ ...storeOf(row), key: yield* keyFor(refOf(row), "fresh") });
          yield* fence.captureOpened(row);
          return { ...row, state: "open" } satisfies CaptureRow;
        });
        return yield* made.pipe(Effect.provideContext(context), Effect.onError(() => Effect.ignore(fence.capturesDeleting(owner))), Effect.ensuring(left.open));
      });

    const stored = ({ sql, name }: Live, cost: number, statement: Effect.Effect<unknown, SqlError.SqlError>) =>
      Effect.andThen(
        sql.withTransaction(Effect.andThen(statement, sql`UPDATE held SET bytes = bytes + ${cost}`)),
        Effect.sync(() => void known.set(name, (known.get(name) ?? 0) + cost)),
      );

    const recording = (live: Live, room: Room, own: Scope.Closeable, grew: (bytes: number) => Effect.Effect<void>, source: RecordedSource | undefined) =>
      Effect.gen(function* () {
        const { sql, file } = live;
        const id = freshId();
        let uncounted = 0;
        let reserved: number = captureLimits.outcome;
        let ended = false;

        const written = (cost: number, statement: Effect.Effect<unknown, SqlError.SqlError>) =>
          Effect.gen(function* () {
            const before = storeBytes(file);
            yield* stored(live, cost, statement);
            room.left -= cost;
            yield* grew(Math.max(0, storeBytes(file) - before));
          });

        const lost = (error: unknown) => Effect.map(diagnosed(sql, file, error), (limit) => new CaptureLost({ cause: limit === undefined ? "unreadable" : "diskFull" }));

        const inTurn = (work: Effect.Effect<void, SqlError.SqlError>) =>
          live.turn.withPermits(1)(
            Effect.uninterruptible(
              Effect.suspend(() => (live.closed || ended ? Effect.fail(new CaptureLost({ cause: "closed" })) : Effect.catch(work, (error) => Effect.flatMap(lost(error), (loss) => Effect.fail(loss))))),
            ),
          );

        const entry = (at: number, kind: string, detail: string, bodies: { readonly sent?: RecordedBody | undefined; readonly received?: RecordedBody | undefined } = {}) =>
          Effect.suspend(() => {
            let cost = captureLimits.row + sizeOf(detail);
            if (cost > room.left - reserved) return Effect.sync(() => void uncounted++);
            const placed = (body: RecordedBody): Written => {
              const size = bodySize(body);
              if (captureLimits.capture - room.left + cost + size > captureLimits.bodies) return "text" in body ? { state: "cut", text: null } : whole(body);
              cost += size;
              return whole(body);
            };
            const sent = bodies.sent === undefined ? undefined : placed(bodies.sent);
            const received = bodies.received === undefined ? undefined : placed(bodies.received);
            const insert = sql`INSERT INTO entry (capture, at, kind, detail, sent_state, sent, received_state, received) SELECT number, ${at}, ${kind}, ${detail}, ${sent?.state ?? null}, ${sent?.text ?? null}, ${received?.state ?? null}, ${received?.text ?? null} FROM capture WHERE id = ${id}`;
            return written(cost, Effect.andThen(insert, sql`UPDATE capture SET bytes = bytes + ${cost} WHERE id = ${id}`));
          });

        const stopped = yield* Latch.make(false);
        yield* Scope.addFinalizer(own, Effect.andThen(Effect.sync(() => running.delete(id)), stopped.open));
        running.add(id);
        const opened = yield* Clock.currentTimeMillis;
        const named = source === undefined ? undefined : JSON.stringify({ browser: source });
        const cost = captureLimits.row + (named === undefined ? 0 : captureLimits.row + sizeOf(named));
        const begun = sql`INSERT INTO capture (id, opened, bytes) VALUES (${id}, ${opened}, ${cost})`;
        yield* inTurn(written(cost, named === undefined ? begun : Effect.andThen(begun, sql`INSERT INTO entry (capture, at, kind, detail) SELECT number, ${opened}, 'source', ${named} FROM capture WHERE id = ${id}`)));

        return {
          id,
          action: (action) => Effect.flatMap(Clock.currentTimeMillis, (at) => inTurn(entry(at, action.kind, actionDetail(action)))),
          request: ({ sent, received, at, until, kind, size, sentSize, streamed, reference, evidence, positions, redirectedFrom, failed, method, address, status, headers, cookies }) =>
            inTurn(entry(at, "request", JSON.stringify({ reference, until, kind, size, sentSize, streamed, evidence, positions, redirectedFrom, failed, method, address, status, headers, cookies }), { sent, received })),
          cookie: ({ at, by, change, request, name, value, domain, path: of, expires, httpOnly, reasons }) =>
            inTurn(entry(at, "cookie", JSON.stringify({ by, change, request, name, value, domain, path: of, expires, httpOnly, reasons }))),
          message: ({ socket, at, size, sent, received }) => inTurn(entry(at, "message", JSON.stringify({ socket, size }), { sent, received })),
          observed: ({ sockets: { sent, received }, excluded, closed, cookies }) =>
            Effect.flatMap(Clock.currentTimeMillis, (at) => inTurn(entry(at, "observed", JSON.stringify({ sockets: { sent, received }, excluded, closed, cookies })))),
          outcome: (outcome) =>
            Effect.flatMap(Clock.currentTimeMillis, (at) =>
              inTurn(
                Effect.suspend(() => {
                  reserved = 0;
                  return entry(at, "outcome", outcomeDetail(outcome));
                }),
              ),
            ),
          stopped: stopped.await,
          end: Effect.flatMap(Clock.currentTimeMillis, (at) =>
            Effect.andThen(
              inTurn(Effect.andThen(written(0, sql`UPDATE capture SET ended = ${at}, uncounted = ${uncounted} WHERE id = ${id}`), Effect.sync(() => void (ended = true)))),
              Scope.close(own, Exit.void),
            ),
          ),
        } satisfies Recording as Recording;
      });

    const open = (owner: CaptureOwner, { purpose, source }: Opening = { purpose: "observation" }): Effect.Effect<Recording, CaptureRefused, Scope.Scope> =>
      Effect.flatMap(Effect.scope, (outer) =>
        refusing(
          alone(
            Effect.gen(function* () {
              const own = yield* Scope.fork(outer);
              const opening = Effect.gen(function* () {
                const pool = growth.poolOf(directory);
                const room = yield* roomFor;
                const reservation = yield* growth.reserve({ operation: "recording", purpose, peak: [{ pool, bytes: captureLimits.disk }] });
                const live = yield* using(yield* kept(owner));
                live.recordings.add(own);
                yield* Scope.addFinalizer(own, Effect.sync(() => void live.recordings.delete(own)));
                return yield* recording(live, room, own, (bytes) => Effect.ignore(reservation.grew(pool, bytes)), source);
              });
              return yield* opening.pipe(Effect.provideService(Scope.Scope, own), Effect.onError(() => Scope.close(own, Exit.void)));
            }),
          ),
        ),
      );

    const reading = <A>(owner: CaptureOwner, none: A, read: (live: Live, since: number) => Effect.Effect<A, SqlError.SqlError | CaptureRefused>) =>
      refusing(
        Effect.scoped(
          Effect.gen(function* () {
            const live = yield* alone(Effect.flatMap(fence.capturesOf(owner), (rows) => Effect.forEach(rows.filter(({ state }) => state === "open"), using)));
            const since = (yield* Clock.currentTimeMillis) - captureLimits.shownFor;
            const [first] = live;
            return first === undefined ? none : yield* first.turn.withPermits(1)(Effect.suspend(() => (first.closed ? Effect.succeed(none) : read(first, since))));
          }),
        ),
      );

    const list = (owner: CaptureOwner) =>
      reading<ReadonlyArray<CaptureSummary>>(owner, [], ({ sql }, since) => sql<CaptureSummary>`SELECT id, opened, ended, bytes, uncounted FROM capture WHERE opened > ${since} ORDER BY number`);

    const read = (owner: CaptureOwner, id: string) =>
      reading<ReadonlyArray<CaptureEntry> | undefined>(owner, undefined, ({ sql }, since) =>
        Effect.gen(function* () {
          const [found] = yield* sql<{ readonly number: number }>`SELECT number FROM capture WHERE id = ${id} AND opened > ${since}`;
          if (found === undefined) return undefined;
          const rows = yield* sql<object>`SELECT at, kind, detail, sent_state AS sentState, sent, received_state AS receivedState, received FROM entry WHERE capture = ${found.number} ORDER BY number`;
          return yield* Effect.try({ try: () => rows.map(entryOf), catch: () => new CaptureRefused({ cause: "unreadable" }) });
        }),
      );

    const settled = (owner: CaptureOwner, id: string, outcome: RecordedOutcome) =>
      reading<SettledCapture | undefined>(owner, undefined, (live) =>
        Effect.gen(function* () {
          const { sql } = live;
          const [found] = yield* sql<{ readonly number: number; readonly ended: number | null; readonly uncounted: number }>`SELECT number, ended, uncounted FROM capture WHERE id = ${id}`;
          if (found === undefined) return undefined;
          const { number, ended, uncounted } = found;
          const entries = yield* sql<{ readonly kind: string; readonly detail: string | null }>`SELECT kind, CASE kind WHEN 'observed' THEN detail END AS detail FROM entry WHERE capture = ${number} AND kind IN ('request', 'observed', 'outcome')`;
          if (!entries.some(({ kind }) => kind === "outcome")) {
            const detail = outcomeDetail(outcome);
            const cost = captureLimits.row + sizeOf(detail);
            const insert = sql`INSERT INTO entry (capture, at, kind, detail) VALUES (${number}, ${yield* Clock.currentTimeMillis}, 'outcome', ${detail})`;
            yield* Effect.uninterruptible(stored(live, cost, Effect.andThen(insert, sql`UPDATE capture SET bytes = bytes + ${cost} WHERE number = ${number}`)));
          }
          const observed = Option.getOrUndefined(storedObserved(entries.find(({ kind }) => kind === "observed")?.detail));
          return {
            ended: ended !== null,
            ...(observed === undefined ? {} : { closed: observed.closed, sockets: observed.sockets }),
            ...(observed === undefined || ended === null || uncounted > 0 ? {} : { hops: entries.filter(({ kind }) => kind === "request").length }),
          };
        }),
      );

    const removedOf = (file: string) => (existsSync(file) ? removedFiles(() => [file]) : Effect.succeed(0));

    const removedRow = (row: CaptureRow) =>
      Effect.gen(function* () {
        const removed = yield* removedOf(fileOf(row));
        yield* Effect.try({
          try: () => {
            const owned = path.dirname(directoryOf(row));
            rmSync(directoryOf(row), { recursive: true, force: true });
            if (!existsSync(owned)) return;
            syncedDirectory(owned);
          },
          catch: heldBy,
        });
        yield* Effect.ignore(Effect.try(() => rmdirSync(path.dirname(directoryOf(row)))));
        const key = yield* Effect.mapError(removeKey(refOf(row)), () => new ClassHeld({ cause: "locked" }));
        yield* Effect.mapError(fence.captureGone(row), () => new ClassHeld({ cause: "fileError" }));
        known.delete(nameOf(row));
        return removed + (key ? 1 : 0);
      });

    const removedRows = (rows: ReadonlyArray<CaptureRow>) =>
      Effect.flatMap(
        Effect.forEach(rows, (row) => Effect.result(removedRow(row))),
        (results) => Effect.fromResult(Result.map(Result.all(results), (counts) => counts.reduce((total, count) => total + count, 0))),
      );

    const erase = (owner: CaptureOwner) =>
      alone(
        Effect.gen(function* () {
          const rows = yield* fence.capturesOf(owner);
          if (rows.length === 0) return 0;
          const saved = yield* Effect.result(fence.capturesDeleting(owner));
          yield* Effect.forEach(rows, closed, { discard: true });
          if (Result.isSuccess(saved)) return yield* removedRows(rows);
          const mains = yield* Effect.forEach(rows, (row) => Effect.orElseSucceed(removedOf(fileOf(row)), () => 0));
          yield* fence.capturesDeleting(owner);
          return (yield* removedRows(rows)) + mains.reduce((total, count) => total + count, 0);
        }),
      );

    const finish = alone(Effect.andThen(left.close, Effect.flatMap(fence.captures, (rows) => Effect.isSuccess(removedRows(rows.filter(({ state }) => state === "deleting"))))));

    const recover = Effect.andThen(alone(fence.capturesAbandoned), finish);

    const opens = (row: CaptureRow) => Effect.scoped(Effect.match(using(row), { onSuccess: () => true, onFailure: () => false }));

    const owners = alone(
      Effect.gen(function* () {
        const found = new Map<string, OwnerSummary>();
        for (const row of yield* fence.captures) {
          const name = accountOf(row);
          const before = found.get(name);
          found.set(name, { owner: ownerOf(row), bytes: (before?.bytes ?? 0) + storeBytes(fileOf(row)), opens: (before?.opens ?? false) || (row.state === "open" && (yield* opens(row))) });
        }
        return [...found.values()];
      }),
    );

    return { open, isOpen: (id: string) => running.has(id), list, read, settled, erase, finish, recover, owners, unfinished: left.await };
  });

export type Captures = Effect.Success<ReturnType<typeof makeCaptures>>;
