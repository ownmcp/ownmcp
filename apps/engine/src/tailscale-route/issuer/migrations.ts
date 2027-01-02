import { renewalTable } from "@ownmcp.dev/core/journal";
import type { Migrations } from "@ownmcp.dev/mirror/store";
import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";

export const issuerMigrations = {
  "1_issuer": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE owner_binding (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      device TEXT NOT NULL,
      node TEXT NOT NULL,
      user TEXT NOT NULL,
      login TEXT NOT NULL,
      issuer TEXT NOT NULL,
      resource TEXT NOT NULL
    )`;
    yield* sql`CREATE TABLE registration (
      client TEXT PRIMARY KEY,
      issuer TEXT NOT NULL,
      name TEXT NOT NULL,
      redirects TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation > 0),
      family TEXT,
      signed_in_at INTEGER,
      fenced INTEGER NOT NULL CHECK (fenced IN (0, 1)),
      registered_at INTEGER NOT NULL,
      used_at INTEGER,
      answered_at INTEGER,
      CHECK ((family IS NULL) = (signed_in_at IS NULL))
    )`;
    yield* sql`CREATE TABLE registration_grant (
      client TEXT PRIMARY KEY REFERENCES registration (client),
      value TEXT NOT NULL,
      desktop_control INTEGER NOT NULL CHECK (desktop_control IN (0, 1)),
      recording INTEGER NOT NULL CHECK (recording IN (0, 1))
    )`;
    yield* sql`CREATE TABLE token (
      digest TEXT PRIMARY KEY,
      client TEXT NOT NULL REFERENCES registration (client),
      generation INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
      expires_at INTEGER NOT NULL,
      spent_at INTEGER,
      CHECK (kind = 'refresh' OR spent_at IS NULL)
    )`;
    yield* sql`CREATE INDEX token_client ON token (client, kind)`;
    yield* sql`CREATE UNIQUE INDEX token_current ON token (client, generation) WHERE kind = 'refresh' AND spent_at IS NULL`;
    yield* sql`CREATE TABLE receipt (
      code TEXT PRIMARY KEY,
      client TEXT NOT NULL REFERENCES registration (client),
      family TEXT NOT NULL,
      bindings TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`;
  }),
  "2_renewal": renewalTable,
  "3_grant_generation": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE grant_counter (id INTEGER PRIMARY KEY CHECK (id = 1), value INTEGER NOT NULL)`;
    yield* sql`INSERT INTO grant_counter (id, value) VALUES (1, ${yield* Clock.currentTimeMillis})`;
    yield* sql`ALTER TABLE registration_grant ADD COLUMN grant_generation INTEGER NOT NULL DEFAULT 0`;
    yield* sql`UPDATE registration_grant SET grant_generation = (SELECT value FROM grant_counter)`;
  }),
  "4_recording": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE registration_grant SET recording = 1 WHERE client IN (SELECT client FROM registration WHERE fenced = 0)`;
  }),
} satisfies Migrations;
