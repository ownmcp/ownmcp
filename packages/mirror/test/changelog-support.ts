import path from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { type Batch, type Change, type ChangeItem, changes, type Checkpoint, entities, type EntityCursor, type EntityItem, head, type SourceGap, type SourceRevision } from "../changelog.ts";
import { type Mirror, mirrorMigrations, type MirrorOptions } from "../mirror.ts";
import { readOpened } from "../store.ts";
import { mirrorAt, runMirror } from "./mirror-support.ts";
import { keyOf, scratch } from "./support.ts";

type Details = { readonly id?: string; readonly kind?: string; readonly scope?: string; readonly at?: number; readonly revision?: SourceRevision | undefined; readonly digest?: string; readonly text?: string };

export const change = (body: string | null, { id = "m1", kind = "message", scope = "granted", at = 0, revision, digest, text }: Details = {}): Change => {
  const named = { kind, id, scope, arrivedAt: at, ...(revision === undefined ? {} : { revision }) };
  return body === null
    ? { ...named, removed: true }
    : { ...named, removed: false, body, attribution: { author: null }, ...(digest === undefined ? {} : { digest }), ...(text === undefined ? {} : { text }) };
};

export const event = (occurrence: string, body: string | null, details: Details = {}): Change => ({ ...change(body, details), occurrence });

export const revised = (number: number, epoch = "e1"): SourceRevision => ({ epoch, number });

export const gap = (start: string | null, end: string | null, overrides: Partial<SourceGap> = {}): SourceGap => ({ scope: null, epoch: "e1", start, end, noticedAt: 0, kinds: ["message"], ...overrides });

export const step = (predecessor: string | null, token: string, overrides: { readonly epoch?: string; readonly scope?: string } = {}): NonNullable<Batch["checkpoint"]> => ({ scope: "all", epoch: "e1", predecessor, token, ...overrides });

export const batch = (list: ReadonlyArray<Change>, rest: Partial<Batch> = {}): Batch => ({ source: "stream", changes: list, ...rest });

const contentOf = ({ removed, body, digest }: EntityItem) => (removed ? "removed" : `${body}${digest === null ? "" : ` (${digest})`}`);

export const lineOf = (item: ChangeItem) => {
  if (item._tag === "gap") return `${item.sequence} gap ${item.start ?? "?"}-${item.end ?? "?"} ${item.scope ?? "-"} ${item.kinds.join(",")}`;
  const entity = `${item.kind === "message" ? "" : `${item.kind}:`}${item.id} ${contentOf(item)}`;
  return item._tag === "updated" ? `${item.sequence} updated ${entity}` : `${item.sequence} ${item.source}/${item.occurrence} ${item.projection} ${entity}`;
};

export const newsOf = (read: SqlClient.SqlClient, after = 0, kinds?: ReadonlyArray<string>) => Effect.map(changes(read, { after, limit: 1_000, ...(kinds === undefined ? {} : { kinds }) }), ({ items }) => items.map(lineOf));

export const heldOf = (read: SqlClient.SqlClient) => Effect.map(entities(read, { limit: 1_000 }), ({ items }) => items.map((item) => `${item.id} ${contentOf(item)} ${item.sequence}`));

export const checkpointsOf = (read: SqlClient.SqlClient) =>
  Effect.map(read<Checkpoint & { readonly source: string; readonly scope: string }>`SELECT source, scope, epoch, token FROM change_checkpoint ORDER BY source, scope`, (rows) =>
    rows.map(({ source, scope, epoch, token }) => `${source}/${scope} ${epoch} ${token}`),
  );

export interface Logged {
  readonly file: string;
  readonly mirror: Mirror;
  readonly sql: SqlClient.SqlClient;
  readonly read: SqlClient.SqlClient;
  readonly hints: Array<number>;
  readonly news: Effect.Effect<ReadonlyArray<string>, unknown>;
  readonly held: Effect.Effect<ReadonlyArray<string>, unknown>;
}

export const readerAt = (file: string) => readOpened({ path: file, key: keyOf(5), identity: "account", generation: "retained", migrations: mirrorMigrations });

export const loggedAt = (file: string, generation: "fresh" | "retained", options: Partial<MirrorOptions> = {}) =>
  Effect.gen(function* () {
    const hints: Array<number> = [];
    let reader: SqlClient.SqlClient | undefined;
    const wake = Effect.suspend(() => (reader === undefined ? Effect.void : Effect.map(Effect.orDie(head(reader)), ({ sequence }) => void hints.push(sequence))));
    const { mirror, sql } = yield* mirrorAt(file, generation, mirrorMigrations, { wake, ...options });
    const read = yield* readerAt(file);
    reader = read;
    return { file, mirror, sql, read, hints, news: newsOf(read), held: heldOf(read) } satisfies Logged;
  });

export const onLog = <A, E>(use: (log: Logged) => Effect.Effect<A, E>, options: Partial<MirrorOptions> = {}) =>
  scratch((directory) => runMirror(Effect.flatMap(loggedAt(path.join(directory, "a.db"), "fresh", options), use)));

export const reader = () => {
  const known = new Map<string, EntityItem>();
  const occurrences: Array<string> = [];
  let backwards = 0;
  const applied = (item: EntityItem) => {
    const key = JSON.stringify([item.id, item.kind]);
    const last = known.get(key);
    if (last !== undefined && item.sequence <= last.sequence) return;
    known.set(key, item);
  };
  let position = 0;
  const took = (items: ReadonlyArray<ChangeItem>, complete: number) => {
    for (const item of items) {
      if (item.sequence <= position) backwards += 1;
      position = item.sequence;
      if (item._tag === "event") occurrences.push(`${item.source}/${item.occurrence}`);
      if (item._tag === "updated" || (item._tag === "event" && item.projection === "applied")) applied(item);
    }
    position = complete;
  };
  const from = (sequence: number) => {
    position = sequence;
  };
  const contents = () => [...known.values()].map((item) => `${item.id} ${item.kind} ${contentOf(item)}`).toSorted();
  return { applied, took, from, contents, occurrences, at: () => position, backwards: () => backwards };
};

export type Reader = ReturnType<typeof reader>;

export const storedOf = (read: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const found: Array<string> = [];
    let after: EntityCursor | undefined;
    while (true) {
      const page = yield* entities(read, { after, limit: 1_000 });
      found.push(...page.items.map((item) => `${item.id} ${item.kind} ${contentOf(item)}`));
      after = page.examined;
      if (page.done) return found.toSorted();
    }
  });

export const caughtUp = (read: SqlClient.SqlClient, client: Reader, limit: number, between: Effect.Effect<void, unknown> = Effect.void) =>
  Effect.gen(function* () {
    while (true) {
      const after = client.at();
      const page = yield* changes(read, { after, limit });
      client.took(page.items, page.complete);
      if (page.complete >= page.head.sequence || page.complete <= after) return;
      yield* between;
    }
  });

export const snapped = (read: SqlClient.SqlClient, client: Reader, limit: number, between: Effect.Effect<void, unknown> = Effect.void) =>
  Effect.gen(function* () {
    client.from((yield* head(read)).sequence);
    let after: EntityCursor | undefined;
    let pages = 0;
    while (true) {
      const page = yield* entities(read, { after, limit });
      pages += 1;
      for (const item of page.items) client.applied(item);
      after = page.examined;
      if (page.done) return pages;
      yield* between;
    }
  });
