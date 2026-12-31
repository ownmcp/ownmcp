import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { mirrorMigrations } from "../mirror.ts";
import type { Migrations } from "../store.ts";

const run = (...lines: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const line of lines) yield* sql.unsafe(line);
  });

export const pinned = run("ALTER TABLE entity ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");

export const folded = run(
  "DROP TABLE search_a",
  "CREATE VIRTUAL TABLE search_a USING fts5(text, content='search_text_a', content_rowid='entry', tokenize='trigram case_sensitive 0', detail=full)",
);

const idOf = (name: string) => Number.parseInt(name, 10);

const chosen = (set: Migrations, holds: (id: number) => boolean): Migrations => Object.fromEntries(Object.entries(set).filter(([name]) => holds(idOf(name))));

export const idsOf = (set: Migrations) =>
  Object.keys(set)
    .map(idOf)
    .toSorted((left, right) => left - right);

export const before = <Known extends Migrations>(set: Known, name: keyof Known & string) => chosen(set, (id) => id < idOf(name));

export const through = <Known extends Migrations>(set: Known, name: keyof Known & string) => chosen(set, (id) => id <= idOf(name));

export const after = <Known extends Migrations>(set: Known, name: keyof Known & string) => chosen(set, (id) => id > idOf(name));

export const alreadyApplied = (set: Migrations): Migrations => Object.fromEntries(Object.keys(set).map((name) => [name, Effect.void]));

export const following = (steps: number, name: string) => `${String(Math.max(...idsOf(mirrorMigrations)) + steps).padStart(4, "0")}_${name}`;

export const baseSet: Migrations = mirrorMigrations;
export const nextSet: Migrations = { ...mirrorMigrations, [following(1, "pinned")]: pinned };
export const chainSet = (inside: Effect.Effect<void> = Effect.void): Migrations => ({ ...nextSet, [following(2, "folded")]: Effect.andThen(folded, inside) });
export const directSet: Migrations = { ...mirrorMigrations, [following(2, "pinned_folded")]: Effect.andThen(pinned, folded) };

export const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: number }>`SELECT migration_id AS id FROM effect_sql_migrations ORDER BY migration_id`;
  return rows.map(({ id }) => id);
});

export const foldedHits = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: number }>`SELECT rowid AS id FROM search_a WHERE search_a MATCH '"ZEBRA"' ORDER BY rowid`;
  return rows.length;
});
