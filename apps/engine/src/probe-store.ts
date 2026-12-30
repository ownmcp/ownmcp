import { existsSync } from "node:fs";
import { Carrier, CarrierUnavailable, layerInstalled } from "@ownmcp.dev/mirror/carrier";
import { type CredentialRef, Credentials, keyFor, layerFor } from "@ownmcp.dev/mirror/credential";
import { type Migrations, open, StoreRefused, type StoreOptions } from "@ownmcp.dev/mirror/store";
import { Console, Effect, Layer, Schema } from "effect";
import { Argument, Command } from "effect/cli";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { build } from "./version.ts";

type Journal = "wal" | "delete";

class Rollback extends Schema.TaggedError<Rollback>()("Rollback", {}) {}

const keyOf = (seed: number) => new Uint8Array(32).map((_, index) => (seed * 31 + index * 7) & 0xff);

const migrations: Migrations = {
  "1_messages": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE messages (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;
    yield* sql`CREATE VIRTUAL TABLE search USING fts5(body, tokenize='trigram')`;
  }),
};

const optionsOf = (file: string, journal: Journal, overrides: Partial<StoreOptions> = {}): StoreOptions => ({
  path: file,
  key: keyOf(1),
  identity: "probe",
  generation: "retained",
  journal,
  migrations,
  ...overrides,
});

const emit = (value: object) => Console.log(JSON.stringify(value));

const withStore = <A, E>(options: StoreOptions, use: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.scoped(Effect.flatMap(open(options), (client) => Effect.provideService(use, SqlClient.SqlClient, client)));

const outcomeOf = (options: StoreOptions) =>
  Effect.scoped(open(options)).pipe(
    Effect.match({ onFailure: (error) => (error instanceof StoreRefused ? error.reason : error._tag), onSuccess: () => "Opened" }),
  );

const write = (body: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO messages (body) VALUES (${body})`;
    yield* sql`INSERT INTO search (rowid, body) VALUES (last_insert_rowid(), ${body})`;
  });

const bodies = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ readonly body: string }>`SELECT body FROM messages ORDER BY id`).map(({ body }) => body);
});

const hits = (term: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<{ readonly id: number }>`SELECT rowid AS id FROM search WHERE search MATCH ${term} ORDER BY rowid`).map(({ id }) => id);
  });

const tempStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ readonly temp_store: number }>`PRAGMA temp_store`)[0]?.temp_store;
});

const reportReady = (phase: string) => Effect.flatMap(tempStore, (value) => emit({ name: "writer", phase, tempStore: value }));

const committed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(write("checkpointed marker"));
  yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
  yield* sql.withTransaction(write("walonly marker"));
  yield* reportReady("commit");
  return yield* Effect.never;
});

const partial = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA cache_size = 8`;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      for (let index = 0; index < 400; index++) yield* write(`partial ${index} ${"x".repeat(200)}`);
      yield* reportReady("partial");
      return yield* Effect.never;
    }),
  );
});

const rolledBack = (body: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(Effect.andThen(write(body), new Rollback())).pipe(Effect.catchTag("Rollback", () => Effect.void));
  });

const nested = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* write("outer kept");
      yield* rolledBack("inner dropped");
      yield* sql.withTransaction(write("inner kept"));
    }),
  );
  yield* rolledBack("outer dropped");
  return yield* bodies;
});

const installed = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(Layer.merge(layerInstalled, Reactivity.layer)),
    Effect.tapError((error) => (error instanceof CarrierUnavailable ? emit({ name, unavailable: { reason: error.reason, path: error.path } }) : Effect.void)),
  );

const file = Argument.String("file");
const journal = Argument.Literals("journal", ["wal", "delete"]);

export const probeCarrier = Command.make("carrier", {}, () =>
  installed(
    "carrier",
    Effect.gen(function* () {
      const native = yield* Carrier;
      yield* emit({ name: "carrier", path: native.path, info: native.info() });
    }),
  ),
);

const writer = Command.make("write", { file, journal, phase: Argument.Literals("phase", ["commit", "partial"]) }, ({ file, journal, phase }) =>
  installed("write", withStore(optionsOf(file, journal, { generation: phase === "commit" ? "fresh" : "retained" }), phase === "commit" ? committed : partial)),
);

const check = Command.make("check", { file, journal }, ({ file, journal }) =>
  installed(
    "check",
    Effect.gen(function* () {
      const stored = yield* withStore(optionsOf(file, journal), Effect.all({ bodies, checkpointed: hits("eckpoint"), walonly: hits("lonly"), partial: hits("artial") }));
      const absent = `${file}.absent`;
      const refusals = {
        wrongKey: yield* outcomeOf(optionsOf(file, journal, { key: keyOf(2) })),
        missingKey: yield* outcomeOf(optionsOf(file, journal, { key: undefined })),
        absent: yield* outcomeOf(optionsOf(absent, journal)),
      };
      const transactions = yield* withStore(optionsOf(file, journal), nested);
      yield* emit({ name: "check", ...stored, ...refusals, absentCreated: existsSync(absent), transactions });
    }),
  ),
);

const fixtureSchema = [
  "CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)",
  "INSERT INTO t (id, body) VALUES (1, 'one'), (2, 'two')",
  "CREATE VIRTUAL TABLE f USING fts5(body)",
  "INSERT INTO f (rowid, body) SELECT id, body FROM t",
];

const fixture = Command.make("fixture", { file, mode: Argument.Literals("mode", ["create", "read"]) }, ({ file, mode }) =>
  installed(
    "fixture",
    Effect.gen(function* () {
      const native = yield* Carrier;
      const connection = mode === "create" ? native.create(file, keyOf(9)) : native.openExisting(file, keyOf(9));
      const values = (sql: string) => {
        const statement = native.prepare(connection, sql);
        try {
          return native.values(statement);
        } finally {
          native.finalize(statement);
        }
      };
      try {
        if (mode === "create") for (const statement of fixtureSchema) values(statement);
        yield* emit({ name: "fixture", mode, rows: values("SELECT id, body FROM t ORDER BY id"), hits: values("SELECT rowid FROM f WHERE f MATCH 'two'"), cipher: native.info().cipherVersion });
      } finally {
        native.close(connection);
      }
    }),
  ),
);

const systemRef: CredentialRef = { purpose: "mirror", account: "probe", generation: "system" };

const system = Command.make("system", { file, mode: Argument.Literals("mode", ["create", "read", "remove"]) }, ({ file, mode }) =>
  installed(
    "system",
    Effect.gen(function* () {
      const kept =
        mode === "remove"
          ? (yield* (yield* Credentials).remove(systemRef))._tag
          : yield* Effect.flatMap(keyFor(systemRef, mode === "create" ? "fresh" : "retained"), (key) =>
              withStore(optionsOf(file, "wal", { key, generation: mode === "create" ? "fresh" : "retained" }), Effect.andThen(mode === "create" ? write(`kept by ${build.id}`) : Effect.void, bodies)),
            );
      yield* emit({ name: "system", mode, build: build.id, kept });
    }).pipe(Effect.provide(layerFor())),
  ),
);

export const probeStore = Command.make("store").pipe(Command.withSubcommands([writer, check, fixture, system]));
