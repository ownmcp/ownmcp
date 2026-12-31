import { dataFile, libraryFile } from "@ownmcp.dev/icu/build";
import { type Clock, Effect, Layer, type Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, type SqlError } from "effect/sql";
import { TestClock } from "effect/testing";
import { Carrier } from "../carrier.ts";
import type { Journal } from "../../core/journal.ts";
import { rowFenceOf } from "../../core/mirror-answers.ts";
import { type FenceCheck, type FenceRow, makeMirror, type Mirror, type MirrorOptions, mirrorMigrations, type Observation, type Retention, type Verdict } from "../mirror.ts";
import { type Migrations, open } from "../store.ts";
import { Unicode, unicodeAt } from "../unicode.ts";
import { carrier, keyOf } from "./support.ts";

export const unicode = Effect.runSync(unicodeAt({ library: libraryFile(), data: dataFile() }));

export const mirrorAt = (file: string, generation: "fresh" | "retained", migrations: Migrations = mirrorMigrations, options: MirrorOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* open({ path: file, key: keyOf(5), identity: "account", generation, migrations });
    const mirror = yield* makeMirror(options).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    return { mirror, sql };
  });

export const runMirror = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Carrier | Unicode | Reactivity.Reactivity>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provideService(Carrier, carrier), Effect.provideService(Unicode, unicode), Effect.provide(Layer.merge(Reactivity.layer, TestClock.layer()))));

export const logOf = (sql: SqlClient.SqlClient) =>
  Effect.map(sql<{ readonly generation: number | null; readonly sequence: number }>`SELECT generation, sequence FROM change_log`, ([row]) => row);

export const columnsWith = (sql: SqlClient.SqlClient, token: string) =>
  Effect.gen(function* () {
    const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`;
    const found = yield* Effect.forEach(tables, ({ name }) =>
      Effect.map(sql<Record<string, unknown>>`SELECT * FROM ${sql(name)}`, (rows) =>
        rows.flatMap((row) => Object.entries(row).flatMap(([column, value]) => ((value instanceof Uint8Array ? Buffer.from(value) : Buffer.from(String(value))).includes(Buffer.from(token)) ? [`${name}.${column}`] : []))),
      ),
    );
    return [...new Set(found.flat())];
  });

export const observation = (id: string, body: string, overrides: Partial<Observation> = {}): Observation => ({
  kind: "message",
  id,
  scope: "granted",
  retention: { class: "log" },
  readAt: 0,
  attribution: { author: { id: "author-1", name: null } },
  body,
  revision: 1,
  ...overrides,
});

export const cache = (maxAgeMs: number): Retention => ({ class: "cache", maxAgeMs });

export const nameOf = (row: FenceRow) => ("scope" in row ? row.scope : row.id);

export const ledger =
  (journal: Journal, asked?: Array<ReadonlyArray<string>>): FenceCheck =>
  (rows) =>
    Effect.gen(function* () {
      asked?.push(rows.map((one) => `${one.account}:${nameOf(one)}`));
      const states = yield* Effect.orDie(journal.fences(rows.map((one) => ({ account: one.account, entity: rowFenceOf(one) }))));
      return rows.map((one, at): Verdict => (states[at]?.open === false && states[at]?.epoch === one.fenceEpoch ? "eligible" : "stale"));
    });

export const ticking = (step: number): Clock.Clock => {
  let now = 0;
  const millis = () => (now += step);
  return {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    sleep: () => Effect.void,
  };
};

export const wall: Clock.Clock = {
  currentTimeMillisUnsafe: () => Date.now(),
  currentTimeMillis: Effect.sync(() => Date.now()),
  currentTimeNanosUnsafe: () => process.hrtime.bigint(),
  currentTimeNanos: Effect.sync(() => process.hrtime.bigint()),
  monotonicTimeNanosUnsafe: () => process.hrtime.bigint(),
  monotonicTimeNanos: Effect.sync(() => process.hrtime.bigint()),
  sleep: () => Effect.void,
};

export const beforeFirstBody = (mirror: Mirror, write: Effect.Effect<unknown, SqlError.SqlError>): Mirror => {
  let pending = true;
  return {
    ...mirror,
    body: (candidate, scopes) =>
      Effect.suspend(() => {
        const first = pending;
        pending = false;
        return first ? Effect.andThen(write, mirror.body(candidate, scopes)) : mirror.body(candidate, scopes);
      }),
  };
};
