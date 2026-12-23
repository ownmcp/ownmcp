import { Carrier } from "../../mirror/carrier.ts";
import { type Migrations, open } from "../../mirror/store.ts";
import { Effect } from "effect";
import { Reactivity } from "effect/reactivity";
import type { SqlClient } from "effect/sql";
import { type Bounds, type LimitStore, type LimitTarget, limitMigrations, makeLimitStore } from "../limit-store.ts";
import { carrier } from "./journal-store.ts";
import { scheduleMigrations } from "../schedule-store.ts";
import { settingsKey } from "./schedule-store.ts";

export interface LimitSession {
  readonly generation?: "fresh" | "retained";
  readonly pairLimit?: number;
  readonly maximum?: number;
  readonly afterRead?: Effect.Effect<void>;
}

export const boundsOf =
  (maximum: number) =>
  (target: LimitTarget): Bounds =>
    target.key === "class" ? { initial: 6, maximum } : target.key === "route" ? { initial: 30, maximum: 60 } : { initial: 100, maximum: 200 };

const pausedAfterReads = (sql: SqlClient.SqlClient, pause: Effect.Effect<void>): SqlClient.SqlClient =>
  new Proxy(sql, {
    apply: (target, self, args: Parameters<SqlClient.SqlClient>) => {
      const statement: unknown = Reflect.apply(target, self, args);
      const [strings] = args;
      if (!Array.isArray(strings) || !strings.join("").includes("FROM limit_setting") || !Effect.isEffect(statement)) return statement;
      return Effect.tap(statement, () => pause);
    },
  });

export const limitsOf = (sql: SqlClient.SqlClient, session: LimitSession = {}) =>
  makeLimitStore(session.afterRead === undefined ? sql : pausedAfterReads(sql, session.afterRead), { pairLimit: session.pairLimit ?? 32, boundsOf: boundsOf(session.maximum ?? 12) });

export const withSettings = <A, E, R>(file: string, migrations: Migrations, generation: "fresh" | "retained", use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.flatMap(open({ path: file, key: settingsKey, identity: "settings", generation, migrations }), use)).pipe(Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer));

export const settingsMigrations = { ...scheduleMigrations, ...limitMigrations };

export const withLimits = <A, E, R>(file: string, use: (store: LimitStore) => Effect.Effect<A, E, R>, session: LimitSession = {}) =>
  withSettings(file, settingsMigrations, session.generation ?? "retained", (sql) => use(limitsOf(sql, session)));
