import { randomBytes, randomInt } from "node:crypto";
import type { RedactedText } from "@ownmcp.dev/core/redact";
import { Effect, Schema } from "effect";
import type { SqlClient, SqlError } from "effect/sql";

export const RecordingEnd = Schema.Literals(["done", "notDone", "interrupted"]);
export type RecordingEnd = typeof RecordingEnd.Type;

export const EndCause = Schema.Literals(["noStep", "offline", "stopped", "recordingOff", "accessLost", "accountPaused", "accountDisconnected", "closed"]);
export type EndCause = typeof EndCause.Type;

const StepAction = Schema.Literals(["snapshot", "navigate", "click", "type", "press", "wait"]);

const RecordingState = Schema.Union([Schema.Literal("open"), RecordingEnd]);
export type RecordingState = typeof RecordingState.Type;

export const stoppedReason = "OwnMCP stopped.";

export interface RecordingStart {
  readonly id: string;
  readonly profile: string;
  readonly website: string;
  readonly tasks: ReadonlyArray<string>;
}

export type RecordingEnding = { readonly reason?: RedactedText; readonly unsent?: true } & ({ readonly state: Exclude<RecordingEnd, "interrupted"> } | { readonly state: "interrupted"; readonly cause: EndCause });

export interface RecordingStep {
  readonly action: typeof StepAction.Type;
  readonly target?: RedactedText;
  readonly step: RedactedText;
  readonly answer: RedactedText;
}

export interface PageAsked {
  readonly at: number;
  readonly origin: RedactedText;
}

export interface RecordingSummary {
  readonly id: string;
  readonly profile: string;
  readonly website: string;
  readonly tasks: ReadonlyArray<string>;
  readonly state: RecordingState;
  readonly cause?: EndCause;
  readonly reason?: string;
  readonly unsent?: true;
  readonly opened: number;
  readonly ended?: number;
  readonly last?: { readonly at: number; readonly action: typeof StepAction.Type; readonly target?: string; readonly step?: string; readonly answer?: string };
  readonly asked?: ReadonlyArray<{ readonly at: number; readonly origin: string }>;
  readonly captures: number;
  readonly entries: number;
  readonly bytes: number;
}

export interface MarkKey {
  readonly label: string;
  readonly key: Uint8Array;
}

type Sql = SqlClient.SqlClient;
type Ran<A = void> = Effect.Effect<A, SqlError.SqlError>;

const Row = Schema.Struct({
  id: Schema.String,
  profile: Schema.String,
  website: Schema.String,
  tasks: Schema.fromJsonString(Schema.Array(Schema.String)),
  state: RecordingState,
  cause: Schema.NullOr(EndCause),
  reason: Schema.NullOr(Schema.String),
  unsent: Schema.Literals([0, 1]),
  opened: Schema.Number,
  ended: Schema.NullOr(Schema.Number),
  stepped: Schema.NullOr(Schema.Number),
  action: Schema.NullOr(StepAction),
  target: Schema.NullOr(Schema.String),
  step: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(Schema.String),
  asked: Schema.fromJsonString(Schema.Array(Schema.Struct({ at: Schema.Number, origin: Schema.String }))),
  captures: Schema.Number,
  entries: Schema.Number,
  bytes: Schema.Number,
});
const decodeRow = Schema.decodeUnknownSync(Row);

const summaryOf = (row: object): RecordingSummary => {
  const { cause, reason, unsent, ended, stepped, action, target, step, answer, asked, ...kept } = decodeRow(row);
  return {
    ...kept,
    ...(cause === null ? {} : { cause }),
    ...(reason === null ? {} : { reason }),
    ...(unsent === 0 ? {} : { unsent: true }),
    ...(ended === null ? {} : { ended }),
    ...(stepped === null || action === null ? {} : { last: { at: stepped, action, ...(target === null ? {} : { target }), ...(step === null ? {} : { step }), ...(answer === null ? {} : { answer }) } }),
    ...(asked.length === 0 ? {} : { asked }),
  };
};

export const recordingTables = (sql: Sql): Ran =>
  Effect.gen(function* () {
    yield* sql`CREATE TABLE recording (number INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, profile TEXT NOT NULL, website TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'done', 'notDone', 'interrupted')), cause TEXT, reason TEXT, unsent INTEGER NOT NULL DEFAULT 0 CHECK (unsent IN (0, 1)), opened INTEGER NOT NULL, ended INTEGER, stepped INTEGER, action TEXT, target TEXT, step TEXT, answer TEXT, CHECK ((state = 'open') = (ended IS NULL)), CHECK ((state = 'interrupted') = (cause IS NOT NULL)))`;
    yield* sql`CREATE TABLE recording_task (recording INTEGER NOT NULL REFERENCES recording (number), place INTEGER NOT NULL, task TEXT NOT NULL, PRIMARY KEY (recording, task)) WITHOUT ROWID`;
    yield* sql`CREATE TABLE page_asked (number INTEGER PRIMARY KEY, recording INTEGER NOT NULL REFERENCES recording (number), at INTEGER NOT NULL, origin TEXT NOT NULL)`;
    yield* sql`CREATE INDEX page_asked_recording ON page_asked (recording, at)`;
    yield* sql`CREATE TABLE mark_key (id INTEGER PRIMARY KEY CHECK (id = 1), label TEXT NOT NULL, key BLOB NOT NULL)`;
    yield* sql`CREATE TABLE draft (id TEXT PRIMARY KEY, task TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID`;
    yield* sql`CREATE TABLE readable (place TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID`;
    yield* sql`ALTER TABLE capture ADD COLUMN recording INTEGER REFERENCES recording (number)`;
    yield* sql`ALTER TABLE capture ADD COLUMN form TEXT NOT NULL DEFAULT 'whole' CHECK (form IN ('whole', 'torn', 'names'))`;
    yield* sql`CREATE INDEX capture_recording ON capture (recording)`;
  });

export const begun = (sql: Sql, { id, profile, website, tasks }: RecordingStart, at: number): Ran =>
  sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT INTO recording (id, profile, website, state, opened) VALUES (${id}, ${profile}, ${website}, 'open', ${at})`;
      for (const [place, task] of [...new Set(tasks)].entries()) yield* sql`INSERT INTO recording_task (recording, place, task) SELECT number, ${place}, ${task} FROM recording WHERE id = ${id}`;
    }),
  );

export const stepped = (sql: Sql, id: string, { action, target, step, answer }: RecordingStep, at: number): Ran =>
  Effect.asVoid(sql`UPDATE recording SET stepped = ${at}, action = ${action}, target = ${target ?? null}, step = ${step}, answer = ${answer} WHERE id = ${id} AND state = 'open'`);

export const pageAsked = (sql: Sql, id: string, { at, origin }: PageAsked): Ran => Effect.asVoid(sql`INSERT INTO page_asked (recording, at, origin) SELECT number, ${at}, ${origin} FROM recording WHERE id = ${id} AND state = 'open'`);

export const ended = (sql: Sql, id: string, { reason, unsent, ...end }: RecordingEnding, at: number): Ran =>
  Effect.asVoid(sql`UPDATE recording SET state = ${end.state}, cause = ${end.state === "interrupted" ? end.cause : null}, reason = ${reason ?? null}, unsent = ${unsent === true ? 1 : 0}, ended = ${at} WHERE id = ${id} AND state = 'open'`);

export const torn = (sql: Sql, id: string): Ran =>
  sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`UPDATE capture SET form = 'torn' WHERE form = 'whole' AND recording = (SELECT number FROM recording WHERE id = ${id})`;
      yield* sql`UPDATE recording SET target = NULL, step = NULL, answer = NULL WHERE id = ${id}`;
    }),
  );

const isCutOff = (sql: Sql, id: string): Ran<boolean> =>
  Effect.map(
    sql`SELECT 1 FROM capture JOIN recording ON recording.number = capture.recording WHERE recording.id = ${id} AND capture.ended IS NULL AND EXISTS (SELECT 1 FROM entry WHERE entry.capture = capture.number AND kind IN ('type', 'request', 'cookie', 'observed'))`,
    (rows) => rows.length > 0,
  );

export const interrupted = (sql: Sql, isRunning: (id: string) => boolean): Ran =>
  Effect.gen(function* () {
    for (const { id } of yield* sql<{ readonly id: string }>`SELECT id FROM recording WHERE state = 'open'`)
      if (!isRunning(id)) {
        if (yield* isCutOff(sql, id)) yield* torn(sql, id);
        yield* sql`UPDATE recording SET state = 'interrupted', cause = 'stopped', reason = ${stoppedReason}, ended = COALESCE(stepped, opened) WHERE id = ${id}`;
      }
  });

export const summaries = (sql: Sql): Ran<ReadonlyArray<RecordingSummary>> =>
  Effect.map(
    sql<object>`SELECT id, profile, website, state, cause, reason, unsent, recording.opened, recording.ended, stepped, action, target, step, answer,
        (SELECT json_group_array(task) FROM (SELECT task FROM recording_task WHERE recording = recording.number ORDER BY place)) AS tasks,
        (SELECT json_group_array(json_object('at', at, 'origin', origin)) FROM (SELECT at, origin FROM page_asked WHERE recording = recording.number ORDER BY at, number)) AS asked,
        (SELECT COUNT(*) FROM capture WHERE capture.recording = recording.number) AS captures,
        (SELECT COUNT(*) FROM capture JOIN entry ON entry.capture = capture.number WHERE capture.recording = recording.number) AS entries,
        (SELECT COALESCE(SUM(bytes), 0) FROM capture WHERE capture.recording = recording.number) AS bytes
      FROM recording ORDER BY recording.number`,
    (rows) => rows.map(summaryOf),
  );

export const stateOf = (sql: Sql, id: string): Ran<RecordingState | undefined> => Effect.map(sql<{ readonly state: RecordingState }>`SELECT state FROM recording WHERE id = ${id}`, ([row]) => row?.state);

const letters = "bcdfghjklmnpqrstvwxz";

const freshKey = (): MarkKey => ({ label: Array.from({ length: 5 }, () => letters[randomInt(letters.length)]).join(""), key: randomBytes(32) });

export const markKey = (sql: Sql): Ran<MarkKey> =>
  sql.withTransaction(
    Effect.gen(function* () {
      const held = sql<MarkKey>`SELECT label, key FROM mark_key`;
      const [before] = yield* held;
      if (before !== undefined) return before;
      const made = freshKey();
      yield* sql`INSERT INTO mark_key (id, label, key) VALUES (1, ${made.label}, ${made.key})`;
      return made;
    }),
  );

const withoutKey = (sql: Sql): Ran => Effect.asVoid(sql`DELETE FROM mark_key WHERE NOT EXISTS (SELECT 1 FROM capture) AND NOT EXISTS (SELECT 1 FROM recording WHERE state = 'open')`);

const removedCaptures = (sql: Sql, captures: ReadonlyArray<{ readonly number: number; readonly bytes: number }>): Ran<number> =>
  Effect.gen(function* () {
    for (const { number } of captures) {
      yield* sql`DELETE FROM entry WHERE capture = ${number}`;
      yield* sql`DELETE FROM capture WHERE number = ${number}`;
    }
    const bytes = captures.reduce((total, capture) => total + capture.bytes, 0);
    yield* sql`UPDATE held SET bytes = bytes - ${bytes}`;
    return bytes;
  });

export const isLast = (sql: Sql, id: string): Ran<boolean> =>
  Effect.map(
    sql`SELECT 1 FROM recording WHERE id <> ${id} UNION ALL SELECT 1 FROM capture WHERE recording IS NULL UNION ALL SELECT 1 FROM draft UNION ALL SELECT 1 FROM readable LIMIT 1`,
    (rows) => rows.length === 0,
  );

export const deleted = (sql: Sql, id: string): Ran<number> =>
  sql.withTransaction(
    Effect.gen(function* () {
      const [found] = yield* sql<{ readonly number: number }>`SELECT number FROM recording WHERE id = ${id}`;
      if (found === undefined) return 0;
      const bytes = yield* removedCaptures(sql, yield* sql<{ readonly number: number; readonly bytes: number }>`SELECT number, bytes FROM capture WHERE recording = ${found.number}`);
      yield* sql`DELETE FROM recording_task WHERE recording = ${found.number}`;
      yield* sql`DELETE FROM page_asked WHERE recording = ${found.number}`;
      yield* sql`DELETE FROM recording WHERE number = ${found.number}`;
      yield* withoutKey(sql);
      return bytes;
    }),
  );

export interface OldCapture {
  readonly id: string;
  readonly number: number;
  readonly opened: number;
  readonly bytes: number;
}

export const oldest = (sql: Sql): Ran<ReadonlyArray<OldCapture>> => sql<OldCapture>`SELECT id, number, opened, bytes FROM capture WHERE form = 'names' ORDER BY opened, number`;

export const dropped = (sql: Sql, capture: OldCapture): Ran<number> => sql.withTransaction(Effect.tap(removedCaptures(sql, [capture]), () => withoutKey(sql)));

export const heaviest = (sql: Sql): Ran<ReadonlyArray<{ readonly task: string; readonly bytes: number }>> =>
  sql`SELECT task, SUM(capture.bytes) AS bytes FROM recording_task JOIN capture ON capture.recording = recording_task.recording GROUP BY task ORDER BY bytes DESC, task LIMIT 1`;

export const capturesIn = (sql: Sql, id: string): Ran<ReadonlyArray<OldCapture>> => sql<OldCapture>`SELECT capture.id, capture.number, capture.opened, bytes FROM capture JOIN recording ON recording.number = capture.recording WHERE recording.id = ${id} AND form = 'whole' ORDER BY capture.number`;

export interface StepWords {
  readonly target: string | null;
  readonly step: string | null;
  readonly answer: string | null;
}

export const wordsOf = (sql: Sql, id: string): Ran<ReadonlyArray<StepWords>> => sql<StepWords>`SELECT target, step, answer FROM recording WHERE id = ${id} AND step IS NOT NULL`;

export const reworded = (sql: Sql, id: string, { target, step, answer }: StepWords): Ran => Effect.asVoid(sql`UPDATE recording SET target = ${target}, step = ${step}, answer = ${answer} WHERE id = ${id}`);

export const wholeBefore = (sql: Sql, until: number): Ran<ReadonlyArray<OldCapture>> => sql<OldCapture>`SELECT id, number, opened, bytes FROM capture WHERE form = 'torn' OR (form = 'whole' AND opened <= ${until}) ORDER BY number`;

export const withoutWords = (sql: Sql, until: number): Ran =>
  Effect.andThen(sql`DELETE FROM page_asked WHERE at <= ${until}`, Effect.asVoid(sql`UPDATE recording SET reason = CASE reason WHEN ${stoppedReason} THEN reason END, target = NULL, step = NULL, answer = NULL WHERE COALESCE(stepped, ended, opened) <= ${until} AND (step IS NOT NULL OR answer IS NOT NULL OR reason IS NOT NULL)`));

export const draftsIn = (sql: Sql): Ran<ReadonlyArray<string>> => Effect.map(sql<{ readonly text: string }>`SELECT text FROM draft ORDER BY id`, (rows) => rows.map(({ text }) => text));

export const emptied = (sql: Sql): Ran => Effect.asVoid(sql`PRAGMA wal_checkpoint(TRUNCATE)`);
