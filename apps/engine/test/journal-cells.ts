import { readFileSync } from "node:fs";
import { journalMigrations } from "@ownmcp.dev/core/journal";
import { Carrier } from "@ownmcp.dev/mirror/carrier";
import { open } from "@ownmcp.dev/mirror/store";
import { Effect } from "effect";
import { Reactivity } from "effect/reactivity";
import { journalFile } from "../src/platform.ts";
import { keyFile, nativeCarrier } from "./mirror-start.ts";

export const journalCellsWith = (root: string, words: ReadonlyArray<string>) => {
  const key = new Uint8Array(readFileSync(keyFile(root, { purpose: "journal", account: "dispatch", generation: "0" })));
  return Effect.gen(function* () {
    const sql = yield* open({ path: journalFile(root), key, identity: "dispatch", generation: "retained", migrations: journalMigrations });
    const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`;
    const cells = yield* Effect.forEach(tables, ({ name }) =>
      Effect.map(sql.unsafe<Readonly<Record<string, unknown>>>(`SELECT * FROM "${name}"`), (rows) => rows.flatMap((row) => Object.entries(row).flatMap(([column, value]) => (words.some((word) => String(value).includes(word)) ? [`${name}.${column}`] : [])))),
    );
    return [...new Set(cells.flat())].toSorted();
  }).pipe(Effect.scoped, Effect.provideService(Carrier, nativeCarrier), Effect.provide(Reactivity.layer));
};
