import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Migrations } from "./store.ts";

export const fenceMigrations = {
  "0001_fence": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE lifetime (account TEXT PRIMARY KEY, generation TEXT NOT NULL, epoch INTEGER NOT NULL CHECK (epoch > 0), state TEXT NOT NULL CHECK (state IN ('open', 'fenced')))`;
    yield* sql`CREATE TABLE receipt (account TEXT NOT NULL, marker TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('acknowledged', 'reconciled')), PRIMARY KEY (account, marker))`;
    yield* sql`CREATE TABLE erasure (account TEXT NOT NULL, generation TEXT NOT NULL, selection TEXT NOT NULL, removed INTEGER, PRIMARY KEY (account, generation))`;
  }),
  "0002_rotation": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE rotation (account TEXT PRIMARY KEY, source TEXT NOT NULL, target TEXT NOT NULL)`;
  }),
} satisfies Migrations;

export const Erasable = Schema.Literals(["store", "wal", "shm", "migrationCopy", "selector", "stagedSelector", "credential"]);
export type Erasable = typeof Erasable.Type;
const Selection = Schema.fromJsonString(Schema.Array(Erasable));
const decodeSelection = Schema.decodeUnknownSync(Selection);
const encodeSelection = Schema.encodeSync(Selection);

const LifetimeRow = Schema.Struct({ account: Schema.String, generation: Schema.String, epoch: Schema.Number, state: Schema.Literals(["open", "fenced"]) });
export type LifetimeRow = typeof LifetimeRow.Type;
const decodeLifetime = Schema.decodeUnknownSync(LifetimeRow);

export interface Erasure {
  readonly account: string;
  readonly generation: string;
  readonly selection: ReadonlyArray<Erasable>;
  readonly removed: number | null;
}

export interface Rotation {
  readonly account: string;
  readonly source: string;
  readonly target: string;
}

export const makeFence = (sql: SqlClient.SqlClient) => {
  const lifetimes = Effect.map(sql<object>`SELECT account, generation, epoch, state FROM lifetime ORDER BY account`, (rows) => rows.map((row) => decodeLifetime(row)));

  const registered = (account: string, generation: string) =>
    Effect.flatMap(
      sql`INSERT INTO lifetime (account, generation, epoch, state) VALUES (${account}, ${generation}, 1, 'open') ON CONFLICT (account) DO NOTHING`,
      () => Effect.map(sql<object>`SELECT account, generation, epoch, state FROM lifetime WHERE account = ${account}`, (rows) => decodeLifetime(rows[0])),
    );

  const fenced = (account: string, epoch: number) => Effect.asVoid(sql`UPDATE lifetime SET state = 'fenced', epoch = ${epoch} WHERE account = ${account}`);

  const opened = (account: string, generation: string, epoch: number) => Effect.asVoid(sql`UPDATE lifetime SET state = 'open', generation = ${generation}, epoch = ${epoch} WHERE account = ${account}`);

  const received = (account: string, marker: string, source: "acknowledged" | "reconciled") =>
    Effect.asVoid(sql`INSERT INTO receipt (account, marker, source) VALUES (${account}, ${marker}, ${source}) ON CONFLICT (account, marker) DO NOTHING`);

  const receipts = (account: string) => sql<{ readonly marker: string; readonly source: string }>`SELECT marker, source FROM receipt WHERE account = ${account} ORDER BY marker`;

  const erasureOf = (row: { readonly account: string; readonly generation: string; readonly selection: string; readonly removed: number | null }): Erasure => ({ ...row, selection: decodeSelection(row.selection) });

  const erasure = (account: string, generation: string) =>
    Effect.map(sql<{ readonly account: string; readonly generation: string; readonly selection: string; readonly removed: number | null }>`SELECT account, generation, selection, removed FROM erasure WHERE account = ${account} AND generation = ${generation}`, (rows) =>
      rows[0] === undefined ? undefined : erasureOf(rows[0]),
    );

  const pending = Effect.map(sql<{ readonly account: string; readonly generation: string; readonly selection: string; readonly removed: number | null }>`SELECT account, generation, selection, removed FROM erasure WHERE removed IS NULL ORDER BY account, generation`, (rows) =>
    rows.map(erasureOf),
  );

  const intended = (account: string, generation: string, selection: ReadonlyArray<Erasable>) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const known = yield* erasure(account, generation);
        if (known !== undefined) return known;
        yield* sql`INSERT INTO erasure (account, generation, selection, removed) VALUES (${account}, ${generation}, ${encodeSelection(selection)}, NULL)`;
        yield* sql`UPDATE lifetime SET state = 'fenced' WHERE account = ${account} AND generation = ${generation}`;
        return { account, generation, selection, removed: null } satisfies Erasure;
      }),
    );

  const erased = (account: string, generation: string, removed: number) => Effect.asVoid(sql`UPDATE erasure SET removed = ${removed} WHERE account = ${account} AND generation = ${generation} AND removed IS NULL`);

  const rotating = (account: string, source: string, target: string) => Effect.asVoid(sql`INSERT INTO rotation (account, source, target) VALUES (${account}, ${source}, ${target})`);

  const rotations = sql<Rotation>`SELECT account, source, target FROM rotation ORDER BY account`;

  const rotated = (account: string) => Effect.asVoid(sql`DELETE FROM rotation WHERE account = ${account}`);

  return { lifetimes, registered, fenced, opened, received, receipts, erasure, pending, intended, erased, rotating, rotations, rotated };
};

export type Fence = ReturnType<typeof makeFence>;
