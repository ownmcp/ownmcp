import path from "node:path";
import { makeLimitStore } from "@ownmcp.dev/core/limit-store";
import { Rule, Schedule } from "@ownmcp.dev/core/schedule";
import { makeScheduleStore } from "@ownmcp.dev/core/schedule-store";
import { Carrier, carrierAt } from "@ownmcp.dev/mirror/carrier";
import { open } from "@ownmcp.dev/mirror/store";
import { Effect, Option } from "effect";
import { Reactivity } from "effect/reactivity";
import { settingsMigrations } from "../src/daemon.ts";
import { boundsIn, makeSettings, type RecipeLimits, type Settings, type Stores } from "../src/settings.ts";

const addon = process.env["OWNMCP_TEST_ADDON"] ?? path.join(import.meta.dir, "..", "..", "..", "packages", "sqlcipher", "build", `${process.platform}-${process.arch}`, "sqlcipher.node");

const native = Effect.runSync(carrierAt(addon));

const key = new Uint8Array(32).map((_, index) => (0x51 + index * 5) & 0xff);

export const classMaximum = 12;

const limits: RecipeLimits = {
  classes: { message: { window: "utcWeek", recommended: 6, maximum: classMaximum }, read: { window: "utcDay", recommended: 100, maximum: 200 } },
  routes: { send: { perMinute: 30 }, api: { perMinute: 30 } },
  accountPerDay: 100,
};

export const withStores = <A, E>(file: string, use: (stores: Stores, settings: Settings) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open({ path: file, key, identity: "settings", generation: "fresh", migrations: settingsMigrations });
      const settings = yield* makeSettings({ use: (work) => work(sql) }, () => Effect.succeed(Option.some(limits)), "Etc/UTC");
      return yield* use({ schedule: makeScheduleStore(sql, { rule: Rule, closedDates: Schedule.fields.closedDates }, { pairLimit: 32 }), limits: makeLimitStore(sql, { pairLimit: 32, boundsOf: boundsIn(limits) }) }, settings);
    }),
  ).pipe(Effect.provideService(Carrier, native), Effect.provide(Reactivity.layer));
