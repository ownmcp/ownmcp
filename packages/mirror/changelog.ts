import { Effect, Equal, PubSub, Stream } from "effect";
import type { SqlClient, SqlError } from "effect/sql";
import { stays, staysIn } from "./leaving.ts";
import type { Handles } from "./lifetime.ts";
import type { Attribution, Verified } from "./mirror.ts";

export interface Head {
  readonly generation: number | null;
  readonly sequence: number;
}

export interface SourceRevision {
  readonly epoch: string;
  readonly number: number;
}

export type Change = {
  readonly occurrence?: string;
  readonly kind: string;
  readonly id: string;
  readonly scope: string;
  readonly arrivedAt: number;
  readonly revision?: SourceRevision;
} & ({ readonly removed: true } | { readonly removed: false; readonly body: string; readonly attribution: Attribution; readonly digest?: string; readonly text?: string });

export interface SourceGap {
  readonly scope: string | null;
  readonly epoch: string;
  readonly start: string | null;
  readonly end: string | null;
  readonly noticedAt: number;
  readonly kinds: ReadonlyArray<string>;
}

export interface Checkpoint {
  readonly epoch: string;
  readonly token: string;
}

export interface Batch {
  readonly source: string;
  readonly changes: ReadonlyArray<Change>;
  readonly gaps?: ReadonlyArray<SourceGap>;
  readonly coverage?: ReadonlyArray<Verified>;
  readonly checkpoint?: Checkpoint & { readonly scope: string; readonly predecessor: string | null };
}

export type Projection = "applied" | "kept";

export type Committed =
  | { readonly _tag: "Committed"; readonly changes: ReadonlyArray<Projection | "known">; readonly coverage: ReadonlyArray<boolean> }
  | { readonly _tag: "Stale"; readonly checkpoint: Checkpoint | null };

interface Entity {
  readonly kind: string;
  readonly id: string;
  readonly removed: boolean;
  readonly body: string | null;
  readonly digest: string | null;
}

export interface EntityItem extends Entity {
  readonly sequence: number;
}

export type ChangeItem =
  | ({ readonly _tag: "event"; readonly source: string; readonly occurrence: string; readonly projection: Projection; readonly time: number } & EntityItem)
  | ({ readonly _tag: "updated"; readonly time: number } & EntityItem)
  | ({ readonly _tag: "gap"; readonly sequence: number; readonly source: string } & SourceGap);

export interface Changes {
  readonly head: Head;
  readonly items: ReadonlyArray<ChangeItem>;
  readonly complete: number;
}

export interface EntityCursor {
  readonly id: string;
  readonly kind: string;
}

export interface Entities {
  readonly head: Head;
  readonly items: ReadonlyArray<EntityItem>;
  readonly examined: EntityCursor | undefined;
  readonly done: boolean;
}

export interface Known {
  readonly retentionClass: "log" | "cache";
  readonly body: string;
  readonly digest: string | null;
  readonly revision: number;
  readonly removedAt: number | null;
  readonly clearedAt: number | null;
  readonly conflict: number;
  readonly seq: number;
  readonly source: string | null;
  readonly sourceEpoch: string | null;
  readonly sourceRevision: number | null;
  readonly sourceAt: number | null;
}

export interface Shown {
  readonly kind: string;
  readonly id: string;
  readonly scope: string;
  readonly attribution: Attribution;
  readonly body: string;
  readonly digest: string | null;
  readonly text: string | null;
  readonly time: number;
  readonly conflict: number;
  readonly seq: number;
}

export interface Hidden {
  readonly kind: string;
  readonly id: string;
  readonly scope: string;
  readonly removedAt: number;
  readonly revision: number;
  readonly seq: number;
}

export interface EntityRows<Row extends Known> {
  readonly existing: (kind: string, id: string) => Effect.Effect<Row | undefined, SqlError.SqlError>;
  readonly shown: (row: Shown) => Effect.Effect<void, SqlError.SqlError>;
  readonly hidden: (known: Row | undefined, row: Hidden) => Effect.Effect<void, SqlError.SqlError>;
  readonly contradicted: (row: Row) => Effect.Effect<void, SqlError.SqlError>;
  readonly proved: (range: Verified) => Effect.Effect<boolean, SqlError.SqlError>;
}

const makeHints = (sql: SqlClient.SqlClient, wake: Effect.Effect<void>) => {
  let taken = 0;
  const announced = new WeakMap<object, number>();
  return Effect.suspend(() => {
    const ticket = ++taken;
    return sql.afterCommit(
      Effect.withFiber((fiber) => {
        if (ticket <= (announced.get(fiber) ?? 0)) return Effect.void;
        announced.set(fiber, taken);
        return wake;
      }),
    );
  });
};

export const makeNumbers = (sql: SqlClient.SqlClient, wake: Effect.Effect<void> = Effect.void) => {
  const hinted = makeHints(sql, wake);
  const next = Effect.flatMap(sql<{ readonly sequence: number }>`UPDATE change_log SET sequence = sequence + 1 RETURNING sequence`, ([row]) =>
    row === undefined ? Effect.die(new Error("the store holds no change log")) : Effect.as(hinted, row.sequence),
  );

  const started = (generation: number) => Effect.asVoid(sql`UPDATE change_log SET generation = ${generation} WHERE generation IS NULL`);

  return { next, started };
};

type Numbers = ReturnType<typeof makeNumbers>;

const objectOf = (body: string): Readonly<Record<string, unknown>> | undefined => {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : undefined;
  } catch {
    return undefined;
  }
};

const holds = (whole: Readonly<Record<string, unknown>>, part: Readonly<Record<string, unknown>>) =>
  Object.entries(part).every(([name, value]) => Object.hasOwn(whole, name) && Equal.equals(whole[name], value));

type Outcome = "replaced" | "filled" | "same" | "older" | "contradicted";

const filled = (known: Known, change: { readonly body: string; readonly digest?: string }): Outcome => {
  const [saved, brought] = [objectOf(known.body), objectOf(change.body)];
  if (known.digest !== (change.digest ?? null) || saved === undefined || brought === undefined) return "contradicted";
  if (holds(saved, brought)) return "older";
  return holds(brought, saved) ? "filled" : "contradicted";
};

const orderOf = (known: Known, source: string, revision: SourceRevision | undefined) =>
  revision === undefined || known.sourceRevision === null || known.source !== source || known.sourceEpoch !== revision.epoch ? undefined : revision.number - known.sourceRevision;

const sameContent = (known: Known, change: Change) =>
  change.removed ? known.removedAt !== null : known.removedAt === null && known.body === change.body && known.digest === (change.digest ?? null);

const outcomeOf = (known: Known | undefined, source: string, change: Change): Outcome => {
  if (known === undefined) return "replaced";
  const order = orderOf(known, source, change.revision);
  if (order === undefined ? change.removed || (known.removedAt === null && change.arrivedAt >= known.revision) : order > 0) return "replaced";
  if (sameContent(known, change)) return "same";
  if (order !== 0 || known.removedAt !== null || known.sourceAt !== known.revision) return "older";
  return change.removed ? "contradicted" : filled(known, change);
};

const follows = (saved: Checkpoint | null, next: NonNullable<Batch["checkpoint"]>, gaps: ReadonlyArray<SourceGap>) =>
  saved === null ? next.predecessor === null : next.predecessor === saved.token && (next.epoch === saved.epoch || gaps.some(({ start }) => start === null || start === saved.token));

export const checkpoint = (read: SqlClient.SqlClient, { source, scope }: { readonly source: string; readonly scope: string }): Effect.Effect<Checkpoint | null, SqlError.SqlError> =>
  Effect.map(read<Checkpoint>`SELECT epoch, token FROM change_checkpoint WHERE source = ${source} AND scope = ${scope}`, ([saved]) => saved ?? null);

export const makeCommit = <Row extends Known>(sql: SqlClient.SqlClient, numbers: Numbers, rows: EntityRows<Row>) => {
  const lost = (source: string, gap: SourceGap) =>
    Effect.gen(function* () {
      const kinds = JSON.stringify([...new Set(gap.kinds)].toSorted());
      const added = yield* sql`
        INSERT INTO change_gap (seq, source, scope, epoch, start, end, noticed_at, kinds)
        SELECT sequence + 1, ${source}, ${gap.scope}, ${gap.epoch}, ${gap.start}, ${gap.end}, ${gap.noticedAt}, ${kinds} FROM change_log WHERE true
        ON CONFLICT DO NOTHING RETURNING seq`;
      if (added.length > 0) yield* numbers.next;
    });

  const traced = (source: string, { kind, id }: Change, revision: SourceRevision | undefined, at: number) =>
    sql`UPDATE entity SET source = ${revision === undefined ? null : source}, source_epoch = ${revision?.epoch ?? null}, source_revision = ${revision?.number ?? null}, source_at = ${revision === undefined ? null : at} WHERE kind = ${kind} AND id = ${id}`;

  const changed = (source: string, change: Change) =>
    Effect.gen(function* () {
      const { kind, id, scope, occurrence, revision } = change;
      if (occurrence !== undefined && (yield* sql`SELECT seq FROM change_occurrence WHERE source = ${source} AND occurrence = ${occurrence}`).length > 0) return "known";
      const row = yield* rows.existing(kind, id);
      const known = row?.retentionClass === "log" ? row : undefined;
      const outcome = outcomeOf(known, source, change);
      const written = outcome === "replaced" || outcome === "filled";
      const news = written && (known === undefined || !sameContent(known, change));
      const taken = occurrence !== undefined || news ? yield* numbers.next : 0;
      const seq = news ? taken : (known?.seq ?? 0);
      const projection: Projection = written || outcome === "same" ? "applied" : "kept";
      if (written) {
        const time = Math.max(change.arrivedAt, known?.revision ?? change.arrivedAt);
        if (change.removed) yield* rows.hidden(row, { kind, id, scope, removedAt: time, revision: time, seq });
        else yield* rows.shown({ kind, id, scope, attribution: change.attribution, body: change.body, digest: change.digest ?? null, text: change.text ?? null, time, conflict: outcome === "filled" ? (known?.conflict ?? 0) : 0, seq });
        const unordered = change.removed && known !== undefined && known.removedAt !== null && orderOf(known, source, revision) === undefined;
        yield* traced(source, change, unordered ? undefined : revision, time);
      } else if (outcome === "same" && known?.sourceRevision === null && revision !== undefined) yield* traced(source, change, revision, known.revision);
      if (outcome === "contradicted" && row !== undefined) yield* rows.contradicted(row);
      if (occurrence !== undefined) {
        const gone = change.removed || (projection === "kept" && outcome !== "contradicted" && known !== undefined && known.clearedAt !== null);
        yield* sql`INSERT INTO change_occurrence (seq, source, occurrence, arrived_at, kind, id, removed, body, digest, projection)
          VALUES (${taken}, ${source}, ${occurrence}, ${change.arrivedAt}, ${kind}, ${id}, ${change.removed ? 1 : 0}, ${gone ? null : change.body}, ${gone ? null : (change.digest ?? null)}, ${projection})`;
      }
      return projection;
    });

  const proved = (range: Verified) =>
    Effect.gen(function* () {
      if (range.kind === "searchable") {
        const other = yield* sql`SELECT entity FROM coverage WHERE scope = ${range.scope} AND kind = 'searchable' AND entity <> ${range.entity} LIMIT 1`;
        if (other.length > 0) return false;
      }
      return yield* rows.proved(range);
    });

  return ({ source, changes, gaps = [], coverage = [], checkpoint: next }: Batch): Effect.Effect<Committed, SqlError.SqlError> =>
    Effect.gen(function* () {
      if (next !== undefined) {
        const saved = yield* checkpoint(sql, { source, scope: next.scope });
        if (!follows(saved, next, gaps)) return { _tag: "Stale", checkpoint: saved };
      }
      yield* Effect.forEach(gaps, (gap) => lost(source, gap), { discard: true });
      const projections = yield* Effect.forEach(changes, (change) => changed(source, change));
      const covered = yield* Effect.forEach(coverage, proved);
      if (next !== undefined)
        yield* sql`INSERT INTO change_checkpoint (source, scope, epoch, token) VALUES (${source}, ${next.scope}, ${next.epoch}, ${next.token})
          ON CONFLICT (source, scope) DO UPDATE SET epoch = excluded.epoch, token = excluded.token`;
      return { _tag: "Committed", changes: projections, coverage: covered };
    });
};

export const head = (read: SqlClient.SqlClient): Effect.Effect<Head, SqlError.SqlError> =>
  Effect.flatMap(read<Head>`SELECT generation, sequence FROM change_log`, ([row]) => (row === undefined ? Effect.die(new Error("the store holds no change log")) : Effect.succeed(row)));

type EntityRow = Omit<EntityItem, "removed"> & { readonly removed: number };

const itemOf = ({ removed, body, digest, ...row }: EntityRow): EntityItem => {
  const gone = removed === 1 || body === null;
  return { ...row, removed: gone, body: gone ? null : body, digest: gone ? null : digest };
};

const among = (kinds: ReadonlyArray<string> | undefined) => {
  const open = kinds === undefined ? undefined : new Set(kinds);
  return (kind: string) => open === undefined || open.has(kind);
};

export const changes = (
  read: SqlClient.SqlClient,
  { after, through, kinds, limit }: { readonly after: number; readonly through?: number; readonly kinds?: ReadonlyArray<string>; readonly limit: number },
): Effect.Effect<Changes, SqlError.SqlError> =>
  read.withTransaction(
    Effect.gen(function* () {
      const now = yield* head(read);
      const last = Math.max(after, Math.min(through ?? now.sequence, now.sequence));
      const events = yield* read<EntityRow & { readonly source: string; readonly occurrence: string; readonly projection: Projection; readonly time: number }>`
        SELECT seq AS sequence, source, occurrence, arrived_at AS time, kind, id, removed, body, digest, projection FROM change_occurrence o WHERE seq > ${after} AND seq <= ${last} AND ${read.literal(staysIn("o"))} ORDER BY seq LIMIT ${limit}`;
      const gaps = yield* read<Omit<SourceGap, "kinds"> & { readonly sequence: number; readonly source: string; readonly kinds: string }>`
        SELECT seq AS sequence, source, scope, epoch, start, end, noticed_at AS noticedAt, kinds FROM change_gap WHERE seq > ${after} AND seq <= ${last} ORDER BY seq LIMIT ${limit}`;
      const updated = yield* read<EntityRow & { readonly time: number }>`
        SELECT seq AS sequence, revision AS time, kind, id, removed_at IS NOT NULL AS removed, body, digest FROM entity e WHERE seq > 0 AND seq > ${after} AND seq <= ${last} AND ${read.literal(stays)} ORDER BY seq LIMIT ${limit}`;
      const examined = Math.min(...[events, gaps, updated].map((side) => (side.length < limit ? last : (side.at(-1)?.sequence ?? after))));
      const own = new Set(events.map(({ sequence }) => sequence));
      const open = among(kinds);
      const found: ReadonlyArray<ChangeItem> = [
        ...events.filter(({ kind }) => open(kind)).map(({ source, occurrence, projection, time, ...row }): ChangeItem => ({ _tag: "event", source, occurrence, projection, time, ...itemOf(row) })),
        ...updated.filter(({ sequence, kind }) => !own.has(sequence) && open(kind)).map(({ time, ...row }): ChangeItem => ({ _tag: "updated", time, ...itemOf(row) })),
        ...gaps.flatMap((gap): ReadonlyArray<ChangeItem> => {
          const named: ReadonlyArray<string> = JSON.parse(gap.kinds);
          return named.length === 0 || named.some(open) ? [{ _tag: "gap", ...gap, kinds: named }] : [];
        }),
      ];
      const within = found.filter(({ sequence }) => sequence <= examined).toSorted((left, right) => left.sequence - right.sequence);
      const items = within.slice(0, limit);
      return { head: now, items, complete: within.length > limit ? (items.at(-1)?.sequence ?? after) : examined };
    }),
  );

export const entities = (
  read: SqlClient.SqlClient,
  { after, kinds, limit }: { readonly after?: EntityCursor | undefined; readonly kinds?: ReadonlyArray<string>; readonly limit: number },
): Effect.Effect<Entities, SqlError.SqlError> =>
  read.withTransaction(
    Effect.gen(function* () {
      const now = yield* head(read);
      const beyond = after === undefined ? read`` : read`AND (id, kind) > (${after.id}, ${after.kind})`;
      const rows = yield* read<EntityRow>`SELECT seq AS sequence, kind, id, removed_at IS NOT NULL AS removed, body, digest FROM entity e WHERE class = 'log' AND ${read.literal(stays)} ${beyond} ORDER BY id, kind LIMIT ${limit}`;
      const open = among(kinds);
      const last = rows.at(-1);
      return { head: now, items: rows.filter(({ kind }) => open(kind)).map(itemOf), examined: last === undefined ? after : { id: last.id, kind: last.kind }, done: rows.length < limit };
    }),
  );

export const wakeCapacity = 256;

export const makeWakes = PubSub.sliding<string>(wakeCapacity);

export const idleRead = "15 seconds";

export const follow = ({ handles, wakes }: { readonly handles: Pick<Handles, "borrow">; readonly wakes: PubSub.PubSub<string> }, account: string): Stream.Stream<Head, unknown> =>
  Stream.unwrap(
    Effect.map(PubSub.subscribe(wakes), (hints) => {
      const seen = handles.borrow(account, ({ read }) => head(read));
      const hinted = PubSub.takeAll(hints).pipe(Effect.repeat({ until: (named) => named.includes(account) }), Effect.timeoutOption(idleRead));
      return Stream.fromEffect(seen).pipe(
        Stream.concat(Stream.fromEffectRepeat(Effect.andThen(hinted, seen))),
        Stream.changesWith((left, right) => left.sequence === right.sequence && left.generation === right.generation),
      );
    }),
  );
