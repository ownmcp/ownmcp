import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";
import { isEmptying } from "./generation.ts";
import { index, slots } from "./slot.ts";
import { applicationId, keyBytes } from "./store.ts";

export class ExportIoFailed extends Schema.TaggedError<ExportIoFailed>()("ExportIoFailed", { code: Schema.String }) {}

const codeOf = (cause: unknown) => (typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string" ? cause.code : "unknown");

const digits = new TextEncoder().encode("0123456789abcdef");
const [ex, quote] = new TextEncoder().encode("x'");

const keyLiteral = (key: Uint8Array) => {
  const literal = new Uint8Array(keyBytes * 2 + 3);
  literal[0] = ex ?? 0;
  literal[1] = quote ?? 0;
  key.forEach((byte, index) => {
    literal[2 + index * 2] = digits[byte >> 4] ?? 0;
    literal[3 + index * 2] = digits[byte & 15] ?? 0;
  });
  literal[literal.length - 1] = quote ?? 0;
  return literal;
};

export const exported = (sql: SqlClient.SqlClient, file: string, key: Uint8Array) =>
  Effect.gen(function* () {
    yield* Effect.try({
      try: () => {
        mkdirSync(path.dirname(file), { recursive: true });
        closeSync(openSync(file, "wx", 0o600));
      },
      catch: (cause) => new ExportIoFailed({ code: codeOf(cause) }),
    });
    const literal = keyLiteral(key);
    yield* sql.unsafe("ATTACH DATABASE ? AS staged KEY ?", [file, literal]).unprepared.pipe(Effect.ensuring(Effect.sync(() => literal.fill(0))));
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql.unsafe("SELECT sqlcipher_export('staged')").unprepared;
          const [version] = yield* sql.unsafe<{ readonly user_version: number }>("PRAGMA main.user_version").unprepared;
          yield* sql.unsafe(`PRAGMA staged.application_id = ${applicationId}`).unprepared;
          yield* sql.unsafe(`PRAGMA staged.user_version = ${version?.user_version ?? 0}`).unprepared;
        }),
      )
      .pipe(Effect.ensuring(Effect.orDie(sql.unsafe("DETACH DATABASE staged").unprepared)));
  });

const valueText = (value: unknown) => (value instanceof Uint8Array ? Buffer.from(value).toString("hex") : JSON.stringify(value));

export const digestOf = (sql: SqlClient.SqlClient, skip: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const hash = createHash("sha256");
    const schema = yield* sql<{ readonly type: string; readonly name: string; readonly sql: string | null }>`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`;
    for (const entry of schema) {
      if (skip.includes(entry.name)) continue;
      hash.update(JSON.stringify(entry));
      if (entry.type !== "table" || entry.sql?.startsWith("CREATE VIRTUAL TABLE")) continue;
      const rows = yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${entry.name}"`);
      for (const line of rows.map((row) => createHash("sha256").update(Object.values(row).map(valueText).join("\u0000")).digest("hex")).toSorted()) hash.update(line);
    }
    return hash.digest("hex");
  });

export const searchChecked = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%USING fts5%' ORDER BY name`;
    const emptying = yield* Effect.filter(slots, (slot) => isEmptying(sql, slot));
    for (const { name } of tables.filter((table) => !emptying.some((slot) => index(slot) === table.name))) yield* sql.unsafe(`INSERT INTO "${name}" ("${name}", rank) VALUES ('integrity-check', 1)`);
    return tables.length;
  });

export const engineOf = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const [cipher] = yield* sql.unsafe<{ readonly cipher_version: string }>("PRAGMA cipher_version");
    const [sqlite] = yield* sql<{ readonly version: string }>`SELECT sqlite_version() AS version`;
    return { cipher: cipher?.cipher_version, sqlite: sqlite?.version };
  });
