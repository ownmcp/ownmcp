import { mirrorScope } from "@ownmcp.dev/core/mirror-pages";
import { DateTime, Effect, Redacted, Schema } from "effect";
import type { SqlClient, SqlError } from "effect/sql";
import type { Checkpoint } from "./changelog.ts";
import { messageTime } from "./leaving.ts";

export type Time = DateTime.Utc | null;

export type AliasKind = "message" | "person" | "thread";

export interface SavedAlias {
  readonly kind: AliasKind;
  readonly id: string;
  readonly group: string;
}

export interface Marker {
  readonly kind: string;
  readonly id: string;
  readonly removedAt: Time;
  readonly isUnsure: boolean;
  readonly through: Time;
}

export interface Trace {
  readonly what: "deleted" | "missed" | "reaction";
  readonly id: string;
  readonly thread: string;
  readonly author: string;
  readonly editedAt: Time;
  readonly filesAt: Time;
}

export interface SavedEntity {
  readonly kind: string;
  readonly id: string;
  readonly number: number;
  readonly body: string | null;
  readonly source?: string | null;
  readonly savedAt?: number;
}

export interface OpenPost {
  readonly request: string;
  readonly thread: string;
  readonly content: string;
  readonly askedAt: number;
}

export interface EndedPost {
  readonly thread: string;
  readonly isGapKnown: boolean;
}

export type Recorded = "committed" | "left";

export type Note =
  | { readonly _tag: "AliasSaved"; readonly alias: SavedAlias }
  | { readonly _tag: "MarkerSaved"; readonly marker: Marker }
  | { readonly _tag: "BoundBegun" | "BoundApplied"; readonly thread: string; readonly through: DateTime.Utc }
  | { readonly _tag: "TraceSaved" | "TraceTaken"; readonly trace: Trace }
  | { readonly _tag: "OccurrenceLeft" | "OccurrenceCommitted"; readonly occurrence: string };

export interface EndedClaim {
  readonly threads: ReadonlyArray<string> | null;
  readonly at: Time;
}

export interface Named {
  readonly messages?: ReadonlyArray<string>;
  readonly threads?: ReadonlyArray<string>;
  readonly people?: ReadonlyArray<string>;
  readonly rows?: ReadonlyArray<{ readonly kind: string; readonly id: string }>;
}

export interface Around {
  readonly entities: ReadonlyArray<SavedEntity>;
  readonly markers: ReadonlyArray<Marker>;
  readonly traces: ReadonlyArray<Trace>;
  readonly aliases: ReadonlyArray<SavedAlias>;
}

export interface Asked {
  readonly request: string;
  readonly thread: string;
  readonly direction: string;
}

export interface Answered {
  readonly reached: string | null;
  readonly more: string | null;
  readonly isDone: boolean;
}

export interface HeldMessage {
  readonly id: string;
  readonly scope: string;
  readonly isReadable: boolean;
}

interface EntityName {
  readonly kind: string;
  readonly id: string;
}

type MarkerRow = Omit<Marker, "removedAt" | "isUnsure" | "through"> & { readonly removedAt: number | null; readonly unsure: number; readonly through: number | null };

type TraceRow = Omit<Trace, "editedAt" | "filesAt"> & { readonly editedAt: number | null; readonly filesAt: number | null };

export const messageEntity = (id: string, thread: string) => JSON.stringify([id, thread]);

export const messageScope = (thread: string) => mirrorScope("message", { thread });

const decodePlace = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])));

const placeOf = (entity: string) => {
  const [id, thread] = decodePlace(entity);
  return { id, thread };
};

const entitiesNamed = (id: string) => {
  const start = `[${JSON.stringify(id)}`;
  return [`${start},`, `${start}-`];
};

const sortable = (time: DateTime.Utc) => DateTime.formatIso(time).replace("+", "~");

const timeOf = (millis: number | null): Time => (millis === null ? null : DateTime.makeUnsafe(millis));

const millisOf = (time: Time) => (time === null ? null : DateTime.toEpochMillis(time));

const markerOf = ({ removedAt, unsure, through, ...name }: MarkerRow): Marker => ({ ...name, removedAt: timeOf(removedAt), isUnsure: unsure === 1, through: timeOf(through) });

const traceOf = ({ editedAt, filesAt, ...name }: TraceRow): Trace => ({ ...name, editedAt: timeOf(editedAt), filesAt: timeOf(filesAt) });

const unique = (ids: Iterable<string>) => [...new Set(ids)];

const withGroups = (ids: Iterable<string>, aliases: ReadonlyArray<SavedAlias>) => unique([...ids, ...aliases.map(({ id }) => id)]);

const groupsIn = (aliases: ReadonlyArray<SavedAlias>) => {
  const groups = new Map(aliases.map(({ id, group }) => [id, group]));
  return (id: string) => groups.get(id) ?? id;
};

const endedPosts = (rows: ReadonlyArray<{ readonly thread: string; readonly sent: number }>) => rows.map(({ thread, sent }): EndedPost => ({ thread, isGapKnown: sent === 2 }));

const traceKinds = "('deleted', 'missed', 'reaction')";

export const makeIntakeStore = (sql: SqlClient.SqlClient) => {
  const each = (values: ReadonlyArray<unknown>) => sql`json_each(${JSON.stringify(values)})`;

  const listed = (values: ReadonlyArray<string>) => sql`(SELECT value FROM ${each(values)})`;

  const groupsOf = (kind: AliasKind, ids: Iterable<string>) =>
    Effect.map(
      sql<SavedAlias>`SELECT a.kind, a.id, a.saved AS "group" FROM ${each(unique(ids))} n CROSS JOIN intake_alias o ON o.kind = ${kind} AND o.id = n.value CROSS JOIN intake_alias a ON a.kind = o.kind AND a.saved = o.saved`,
      (rows) => [...new Map(rows.map((alias) => [alias.id, alias])).values()],
    );

  const saved = sql.literal("e.kind, e.id, coalesce(e.source_revision, 0) AS number, e.source, e.revision AS savedAt, CASE WHEN e.removed_at IS NULL THEN e.body END AS body");

  const author = sql.literal("e.attribution ->> '$.author.id'");

  const isShown = sql.literal("e.kind = 'message' AND e.class = 'log' AND e.removed_at IS NULL");

  const messagesNamed = (ids: ReadonlyArray<string>) =>
    sql<SavedEntity & { readonly author: string | null }>`SELECT ${saved}, ${author} AS author FROM ${each(ids.map(entitiesNamed))} n CROSS JOIN entity e ON e.kind = 'message' AND e.id >= n.value ->> 0 AND e.id < n.value ->> 1`;

  const tracesOf = (ids: ReadonlyArray<string>) =>
    Effect.map(
      sql<TraceRow>`SELECT t.what, t.id, t.thread, t.author, t.edited_at AS editedAt, t.files_at AS filesAt FROM ${each(ids)} n CROSS JOIN intake_trace t ON t.what IN ${sql.literal(traceKinds)} AND t.id = n.value`,
      (rows) => rows.map(traceOf),
    );

  const around = ({ messages = [], threads = [], people = [], rows: named = [] }: Named) =>
    Effect.gen(function* () {
      const sameMessages = yield* groupsOf("message", messages);
      const ids = withGroups(messages, sameMessages);
      const rows = yield* messagesNamed(ids);
      const traces = yield* tracesOf(ids);
      const chats = [...threads, ...rows.map(({ id }) => placeOf(id).thread), ...traces.map(({ thread }) => thread)].filter((id) => id !== "");
      const authors = [...people, ...rows.map((row) => row.author ?? ""), ...traces.map((trace) => trace.author)].filter((id) => id !== "");
      const sameThreads = yield* groupsOf("thread", chats);
      const samePeople = yield* groupsOf("person", authors);
      const things = [...withGroups(chats, sameThreads).map((id) => ["thread", id]), ...withGroups(authors, samePeople).map((id) => ["person", id]), ...named.map(({ kind, id }) => [kind, id])];
      const others = yield* sql<SavedEntity>`SELECT DISTINCT ${saved} FROM ${each(things)} n CROSS JOIN entity e ON e.kind = n.value ->> 0 AND e.id = n.value ->> 1`;
      const markers = yield* sql<MarkerRow>`SELECT DISTINCT m.kind, m.id, m.removed_at AS removedAt, m.unsure, m.through FROM ${each(things)} n CROSS JOIN intake_marker m ON m.kind = n.value ->> 0 AND m.id = n.value ->> 1`;
      return { entities: [...rows.map(({ author: _, ...row }) => row), ...others], markers: markers.map(markerOf), traces, aliases: [...sameMessages, ...sameThreads, ...samePeople] } satisfies Around;
    });

  const inScopes = (threads: ReadonlyArray<string>) => sql`${each(threads.map(messageScope))} n CROSS JOIN entity e ON e.scope = n.value AND ${isShown}`;

  const time = sql.literal(messageTime);

  const within = ({ since, until }: { readonly since: Time; readonly until: DateTime.Utc }) => sql`${time} >= ${since === null ? "" : sortable(since)} AND ${time} <= ${sortable(until)}`;

  const messagesIn = ({ thread, since = null, until, limit }: { readonly thread: string; readonly since?: Time; readonly until: DateTime.Utc; readonly limit: number }) =>
    Effect.gen(function* () {
      const threads = withGroups([thread], yield* groupsOf("thread", [thread]));
      return yield* sql<SavedEntity>`SELECT ${saved} FROM ${inScopes(threads)} WHERE ${within({ since, until })} LIMIT ${limit}`;
    });

  const heldIn = (threads: ReadonlyArray<string>, times: { readonly since: DateTime.Utc; readonly until: DateTime.Utc }) =>
    Effect.map(
      sql<Omit<HeldMessage, "isReadable"> & { readonly readable: number }>`SELECT e.id, e.scope, e.body ->> '$.contentState' = 'normal' AS readable FROM ${inScopes(threads)} WHERE ${within(times)}`,
      (rows): ReadonlyArray<HeldMessage> => rows.map(({ readable, ...row }) => ({ ...row, isReadable: readable === 1 })),
    );

  const byAuthors = (people: ReadonlyArray<string>) => sql`${each(people)} n CROSS JOIN entity e ON ${author} = n.value AND ${isShown}`;

  const inSmallerSides = (sides: ReadonlyArray<ReturnType<typeof inScopes>>) =>
    Effect.gen(function* () {
      const counted = yield* Effect.forEach(sides, (side) => Effect.map(sql<{ readonly held: number }>`SELECT count(*) AS held FROM ${side}`, ([row]) => ({ side, held: row?.held ?? 0 })));
      const smaller = counted.filter(({ held }) => held > 0).toSorted((left, right) => right.held - left.held).slice(1);
      const rows = yield* Effect.forEach(smaller, ({ side }) => sql<{ readonly id: string }>`SELECT e.id FROM ${side}`);
      return rows.flat().map(({ id }) => placeOf(id).id);
    });

  const heldTwice = (messages: ReadonlyArray<string>, isThreadJoined: (thread: string) => boolean) =>
    Effect.gen(function* () {
      const aliases = yield* groupsOf("message", messages);
      const rows = yield* sql<{ readonly id: string }>`SELECT e.id FROM ${each(withGroups(messages, aliases).map(entitiesNamed))} n CROSS JOIN entity e ON e.kind = 'message' AND e.id >= n.value ->> 0 AND e.id < n.value ->> 1`;
      const places = rows.map(({ id }) => placeOf(id));
      const messageOf = groupsIn(aliases);
      const threadOf = groupsIn(yield* groupsOf("thread", places.map(({ thread }) => thread)));
      const held = Map.groupBy(places, ({ id, thread }) => JSON.stringify([messageOf(id), isThreadJoined(thread) ? null : threadOf(thread)]));
      return unique([...held.values()].filter((same) => same.length > 1).flatMap((same) => same.map(({ id }) => id)));
    });

  const tracedIn = (column: "author" | "thread", ids: ReadonlyArray<string>) =>
    Effect.map(sql<{ readonly id: string }>`SELECT DISTINCT id FROM intake_trace WHERE what IN ${sql.literal(traceKinds)} AND ${sql(column)} IN ${listed(ids)}`, (rows) => rows.map(({ id }) => id));

  const joinedBy = ({ kind, from, to }: { readonly kind: AliasKind; readonly from: string; readonly to: string }) =>
    Effect.gen(function* () {
      const ids = withGroups([from, to], yield* groupsOf(kind, [from, to]));
      if (kind === "message") return ids;
      if (kind === "person") {
        const sides = yield* Effect.forEach([from, to], (id) => Effect.map(groupsOf(kind, [id]), (aliases) => byAuthors(withGroups([id], aliases))));
        return unique([...(yield* tracedIn("author", ids)), ...(yield* heldTwice(yield* inSmallerSides(sides), () => false))]);
      }
      const removed = yield* sql<{ readonly id: string }>`SELECT DISTINCT t.id FROM intake_trace t CROSS JOIN intake_alias a ON a.kind = 'message' AND a.id = t.id WHERE t.what = 'deleted' AND t.thread = ''`;
      const messages = [...removed.map(({ id }) => id), ...(yield* inSmallerSides(ids.map((id) => inScopes([id]))))];
      return unique([...(yield* tracedIn("thread", ids)), ...(yield* heldTwice(messages, (thread) => ids.includes(thread)))]);
    });

  const recorded = (source: string, occurrences: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const left = yield* sql<{ readonly occurrence: string }>`SELECT l.occurrence FROM ${each(occurrences)} n CROSS JOIN intake_left l ON l.occurrence = n.value`;
      const committed = yield* sql<{ readonly occurrence: string }>`SELECT o.occurrence FROM ${each(occurrences)} n CROSS JOIN change_occurrence o ON o.source = ${source} AND o.occurrence = n.value`;
      return new Map<string, Recorded>([...left.map(({ occurrence }): [string, Recorded] => [occurrence, "left"]), ...committed.map(({ occurrence }): [string, Recorded] => [occurrence, "committed"])]);
    });

  const unfinishedBounds = Effect.map(sql<MarkerRow>`SELECT kind, id, removed_at AS removedAt, unsure, through FROM intake_marker WHERE kind = 'thread' AND through IS NOT NULL AND (applied IS NULL OR applied < through)`, (rows) => rows.map(markerOf));

  const scopesOf = (thread: string) => Effect.map(groupsOf("thread", [thread]), (aliases) => withGroups([thread], aliases).map(messageScope));

  const noted = (note: Note): Effect.Effect<unknown, SqlError.SqlError> => {
    switch (note._tag) {
      case "AliasSaved": {
        const { kind, id, group } = note.alias;
        return sql`INSERT INTO intake_alias (kind, id, saved) VALUES (${kind}, ${id}, ${group}) ON CONFLICT (kind, id) DO UPDATE SET saved = excluded.saved`;
      }
      case "MarkerSaved": {
        const { kind, id, removedAt, isUnsure, through } = note.marker;
        return sql`INSERT INTO intake_marker (kind, id, removed_at, unsure, through) VALUES (${kind}, ${id}, ${millisOf(removedAt)}, ${isUnsure ? 1 : 0}, ${millisOf(through)})
          ON CONFLICT (kind, id) DO UPDATE SET removed_at = excluded.removed_at, unsure = excluded.unsure, through = max(coalesce(through, excluded.through), coalesce(excluded.through, through))`;
      }
      case "BoundBegun":
        return Effect.flatMap(scopesOf(note.thread), (scopes) => sql`INSERT INTO entity_leaving (scope, until) SELECT value, ${sortable(note.through)} FROM ${each(scopes)} WHERE true ON CONFLICT (scope) DO UPDATE SET until = max(until, excluded.until)`);
      case "BoundApplied":
        return Effect.andThen(
          sql`UPDATE intake_marker SET applied = max(coalesce(applied, ${millisOf(note.through)}), ${millisOf(note.through)}) WHERE kind = 'thread' AND id = ${note.thread}`,
          Effect.flatMap(scopesOf(note.thread), (scopes) => sql`DELETE FROM entity_leaving WHERE scope IN ${listed(scopes)} AND until <= ${sortable(note.through)}`),
        );
      case "TraceSaved": {
        const { what, id, thread, author: by, editedAt, filesAt } = note.trace;
        return sql`INSERT INTO intake_trace (what, id, thread, author, edited_at, files_at) VALUES (${what}, ${id}, ${thread}, ${by}, ${millisOf(editedAt)}, ${millisOf(filesAt)})
          ON CONFLICT (what, id, thread, author) DO UPDATE SET edited_at = excluded.edited_at, files_at = excluded.files_at`;
      }
      case "TraceTaken": {
        const { what, id, thread, author: by } = note.trace;
        return sql`DELETE FROM intake_trace WHERE what = ${what} AND id = ${id} AND thread = ${thread} AND author = ${by}`;
      }
      case "OccurrenceLeft":
        return sql`INSERT INTO intake_left (occurrence) VALUES (${note.occurrence}) ON CONFLICT DO NOTHING`;
      case "OccurrenceCommitted":
        return sql`DELETE FROM intake_left WHERE occurrence = ${note.occurrence}`;
    }
  };

  const keep = (notes: ReadonlyArray<Note>) => Effect.forEach(notes, noted, { discard: true });

  const end = ({ threads, at }: EndedClaim) => {
    const inThreads = threads === null ? sql`` : sql`AND scope IN ${listed(threads.map(messageScope))}`;
    const millis = millisOf(at);
    const around = millis === null ? sql`` : sql`AND start <= ${millis} AND end > ${millis}`;
    return Effect.asVoid(sql`DELETE FROM coverage WHERE kind = 'searchable' AND entity = 'message' ${inThreads} ${around}`);
  };

  const asked = ({ request, thread, direction }: Asked) => Effect.asVoid(sql`INSERT INTO intake_history (request, thread, direction, done) VALUES (${request}, ${thread}, ${direction}, 0)`);

  const answered = (request: string, { reached, more, isDone }: Answered) =>
    Effect.asVoid(sql`UPDATE intake_history SET reached = coalesce(${reached}, reached), more = coalesce(${more}, more), done = max(done, ${isDone ? 1 : 0}) WHERE request = ${request}`);

  const question = (request: string) =>
    Effect.map(
      sql<Asked & Omit<Answered, "isDone"> & { readonly done: number }>`SELECT request, thread, direction, reached, more, done FROM intake_history WHERE request = ${request}`,
      ([row]): (Asked & Answered) | undefined => {
        if (row === undefined) return undefined;
        const { done, ...rest } = row;
        return { ...rest, isDone: done === 1 };
      },
    );

  const checkpoints = (source: string) => sql<Checkpoint & { readonly scope: string }>`SELECT scope, epoch, token FROM change_checkpoint WHERE source = ${source} ORDER BY scope`;

  const markOpen = Effect.map(sql`INSERT INTO intake_open (id) VALUES (1) ON CONFLICT DO NOTHING RETURNING id`, (added) => ({ wasOpen: added.length === 0 }));

  const unmarkOpen = Effect.asVoid(sql`DELETE FROM intake_open`);

  const saveFiles = ({ kind, id }: EntityName, files: ReadonlyArray<{ readonly id: string; readonly locator?: Redacted.Redacted | undefined }>) =>
    Effect.gen(function* () {
      yield* sql`DELETE FROM intake_file WHERE entry = (SELECT entry FROM entity WHERE kind = ${kind} AND id = ${id}) AND attachment NOT IN ${listed(files.map((file) => file.id))}`;
      for (const { id: attachment, locator } of files) {
        if (locator === undefined) continue;
        yield* sql`INSERT INTO intake_file (entry, attachment, locator) SELECT entry, ${attachment}, ${Redacted.value(locator)} FROM entity WHERE kind = ${kind} AND id = ${id} AND removed_at IS NULL
          ON CONFLICT (entry, attachment) DO UPDATE SET locator = excluded.locator`;
      }
    });

  const locatorOf = ({ kind, id }: EntityName, attachment: string) =>
    Effect.map(
      sql<{ readonly locator: string }>`SELECT f.locator FROM entity e CROSS JOIN intake_file f ON f.entry = e.entry AND f.attachment = ${attachment} WHERE e.kind = ${kind} AND e.id = ${id}`,
      ([row]) => (row === undefined ? undefined : Redacted.make(row.locator, { label: "locator" })),
    );

  const openPost = ({ request, thread, content, askedAt }: OpenPost) => Effect.asVoid(sql`INSERT INTO intake_post (request, thread, content, asked_at) VALUES (${request}, ${thread}, ${content}, ${askedAt})`);

  const postContent = (request: string, after: number) => Effect.map(sql<{ readonly content: string }>`SELECT content FROM intake_post WHERE request = ${request} AND asked_at > ${after}`, ([row]) => row?.content);

  const closePost = (request: string) => Effect.asVoid(sql`DELETE FROM intake_post WHERE request = ${request}`);

  const postSent = (request: string) => Effect.asVoid(sql`UPDATE intake_post SET sent = 1 WHERE request = ${request} AND sent = 0`);

  const closePostsUntil = (until: number) => Effect.map(sql<{ readonly thread: string; readonly sent: number }>`DELETE FROM intake_post WHERE asked_at <= ${until} RETURNING thread, sent`, endedPosts);

  const closePostsIn = (threads: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const closed = yield* sql<{ readonly thread: string; readonly sent: number }>`DELETE FROM intake_post WHERE thread IN ${listed(threads)} RETURNING thread, sent`;
      yield* sql`UPDATE intake_post SET emptied = (SELECT json_group_array(value) FROM (SELECT value FROM json_each(emptied) UNION SELECT value FROM ${each(threads)}))`;
      return endedPosts(closed);
    });

  const closePostsJoined = (threads: ReadonlyArray<string>) =>
    Effect.map(
      sql<{ readonly thread: string; readonly sent: number }>`DELETE FROM intake_post WHERE thread IN ${listed(threads)} AND EXISTS (SELECT 1 FROM json_each(emptied) WHERE value IN ${listed(threads)}) RETURNING thread, sent`,
      endedPosts,
    );

  const postsWithoutLink = Effect.map(sql<{ readonly thread: string }>`UPDATE intake_post SET sent = 2 WHERE sent = 1 RETURNING thread`, (rows) => rows.map(({ thread }) => thread));

  return { openPost, postContent, closePost, postSent, closePostsUntil, closePostsIn, closePostsJoined, postsWithoutLink, around, joinedBy, messagesIn, heldIn, checkpoints, unfinishedBounds, recorded, keep, end, asked, answered, question, markOpen, unmarkOpen, saveFiles, locatorOf };
};

export type IntakeStore = ReturnType<typeof makeIntakeStore>;
