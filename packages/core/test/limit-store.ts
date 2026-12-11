import { Carrier } from "../../mirror/carrier.ts";
import { open } from "../../mirror/store.ts";
import { Effect } from "effect";
import { Reactivity } from "effect/reactivity";
import { type Bounds, type LimitStore, type LimitTarget, limitMigrations, makeLimitStore } from "../limit-store.ts";
import { carrier } from "./journal-store.ts";
import { settingsKey } from "./schedule-store.ts";

export interface LimitSession {
  readonly generation?: "fresh" | "retained";
  readonly pairLimit?: number;
  readonly maximum?: number;
}

export const boundsOf =
  (maximum: number) =>
  (target: LimitTarget): Bounds =>
    target.key === "class" ? { initial: 6, maximum } : target.key === "route" ? { initial: 30, maximum: 60 } : { initial: 100, maximum: 200 };

export const withLimits = <A, E, R>(file: string, use: (store: LimitStore) => Effect.Effect<A, E, R>, session: LimitSession = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open({ path: file, key: settingsKey, identity: "settings", generation: session.generation ?? "retained", migrations: limitMigrations });
      return yield* use(makeLimitStore(sql, { pairLimit: session.pairLimit ?? 32, boundsOf: boundsOf(session.maximum ?? 12) }));
    }),
  ).pipe(Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer));
