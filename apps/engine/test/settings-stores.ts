import path from "node:path";
import { type Bounds, type LimitTarget, limitMigrations, makeLimitStore } from "@ownmcp/core/limit-store";
import { Rule, Schedule } from "@ownmcp/core/schedule";
import { makeScheduleStore, scheduleMigrations } from "@ownmcp/core/schedule-store";
import { Carrier, carrierAt } from "@ownmcp/mirror/carrier";
import { open } from "@ownmcp/mirror/store";
import { Effect } from "effect";
import { Reactivity } from "effect/reactivity";
import type { Stores } from "../src/settings-actions.ts";

const addon = process.env["OWNMCP_TEST_ADDON"] ?? path.join(import.meta.dir, "..", "..", "..", "packages", "sqlcipher", "build", `${process.platform}-${process.arch}`, "sqlcipher.node");

const native = Effect.runSync(carrierAt(addon));

const key = new Uint8Array(32).map((_, index) => (0x51 + index * 5) & 0xff);

export const classMaximum = 12;

export const boundsOf = (target: LimitTarget): Bounds => (target.key === "class" ? { initial: 6, maximum: classMaximum } : target.key === "route" ? { initial: 30, maximum: 60 } : { initial: 100, maximum: 200 });

export const withStores = <A, E>(file: string, use: (stores: Stores) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open({ path: file, key, identity: "settings", generation: "fresh", migrations: { ...scheduleMigrations, ...limitMigrations } });
      return yield* use({ schedule: makeScheduleStore(sql, { rule: Rule, closedDates: Schedule.fields.closedDates }, { pairLimit: 32 }), limits: makeLimitStore(sql, { pairLimit: 32, boundsOf }) });
    }),
  ).pipe(Effect.provideService(Carrier, native), Effect.provide(Reactivity.layer));
