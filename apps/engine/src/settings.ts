import type { Limits, Snapshot } from "@ownmcp/core/dispatcher";
import { type Bounds, type LimitTarget, makeLimitStore, type LimitStore } from "@ownmcp/core/limit-store";
import { Rule, Schedule } from "@ownmcp/core/schedule";
import { makeScheduleStore, type ScheduleStore } from "@ownmcp/core/schedule-store";
import { type TimeZone, timeZoneNames } from "@ownmcp/core/time";
import type { RecipeDocument } from "@ownmcp/format/document";
import { Context, Effect, Layer, Option, Semaphore } from "effect";
import type { SqlClient, SqlError } from "effect/sql";
import { AccountSource, Recipes } from "./accounts.ts";
import { SettingsFile } from "./platform.ts";

export type RecipeLimits = RecipeDocument["limits"];

export interface Stores {
  readonly schedule: ScheduleStore<Rule, typeof Rule.Encoded>;
  readonly limits: LimitStore;
}

export type StoreLocked = { readonly _tag: "StoreLocked" };

const storeLocked: StoreLocked = { _tag: "StoreLocked" };

export interface SettingsDevice {
  readonly use: <A, E, R>(work: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | StoreLocked, R>;
}

export interface Settings {
  readonly use: <A, E, R>(account: string, work: (stores: Stores) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | StoreLocked, R>;
  readonly permitted: <A, E, R>(account: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly snapshot: (account: string) => Effect.Effect<Snapshot, StoreLocked | SqlError.SqlError>;
}

export class SettingsStores extends Context.Reference<Settings>("ownmcp/engine/SettingsStores", {
  defaultValue: () => ({ use: () => Effect.fail(storeLocked), permitted: (_, work) => work, snapshot: () => Effect.fail(storeLocked) }),
}) {}

const pairLimit = 32;

const shape = { rule: Rule, closedDates: Schedule.fields.closedDates };

export const boundsIn =
  (limits: RecipeLimits) =>
  (target: LimitTarget): Bounds => {
    if (target.key === "day") return { initial: limits.accountPerDay, maximum: limits.accountPerDay };
    if (target.key === "route") {
      const route = target.name === null ? undefined : limits.routes[target.name];
      return route === undefined ? { initial: 1, maximum: 1 } : { initial: route.perMinute, maximum: route.perMinute };
    }
    const named = target.name === null ? undefined : limits.classes[target.name];
    return named === undefined ? { initial: 1, maximum: 1 } : { initial: named.recommended, maximum: named.maximum };
  };

export const accountZone = (host: string | undefined): TimeZone => timeZoneNames.find((zone) => zone === host) ?? "Etc/UTC";

export const hostZone = () => {
  try {
    return accountZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return accountZone(undefined);
  }
};

const configured = (stores: Stores, account: string, limits: RecipeLimits) =>
  Effect.gen(function* () {
    const limitOf = (key: LimitTarget["key"], name: string | null) => Effect.map(stores.limits.show({ account, key, name }), ({ limit }) => limit);
    const classes: { [name: string]: Limits["classes"][string] } = {};
    for (const [name, { window }] of Object.entries(limits.classes)) classes[name] = { window, limit: yield* limitOf("class", name) };
    const routes: { [name: string]: Limits["routes"][string] } = {};
    for (const name of Object.keys(limits.routes)) routes[name] = { perMinute: yield* limitOf("route", name) };
    const configured: Limits = { classes, routes, accountPerDay: yield* limitOf("day", null) };
    return configured;
  });

export const makeSettings = (device: SettingsDevice, limitsOf: (account: string) => Effect.Effect<Option.Option<RecipeLimits>>, zone: TimeZone): Effect.Effect<Settings> =>
  Effect.gen(function* () {
    const permits = new Map<string, Semaphore.Semaphore>();
    const permitOf = (account: string) => {
      const known = permits.get(account);
      if (known !== undefined) return known;
      const made = Semaphore.makeUnsafe(1);
      permits.set(account, made);
      return made;
    };
    const known = (account: string) =>
      Effect.flatMap(limitsOf(account), (limits) => (Option.isSome(limits) ? Effect.succeed(limits.value) : Effect.die(new Error(`No recipe holds the limits of the account ${account}.`))));
    const storesIn = (sql: SqlClient.SqlClient, limits: RecipeLimits): Stores => ({ schedule: makeScheduleStore(sql, shape, { pairLimit }), limits: makeLimitStore(sql, { pairLimit, boundsOf: boundsIn(limits) }) });
    const use = <A, E, R>(account: string, work: (stores: Stores) => Effect.Effect<A, E, R>) => Effect.flatMap(known(account), (limits) => device.use((sql) => work(storesIn(sql, limits))));
    const settings: Settings = {
      use,
      permitted: (account, work) => permitOf(account).withPermits(1)(work),
      snapshot: (account) =>
        Effect.flatMap(known(account), (limits) =>
          device.use((sql) =>
            Effect.gen(function* () {
              const stores = storesIn(sql, limits);
              const view = yield* stores.schedule.show(account);
              const snapshot: Snapshot = { limits: yield* configured(stores, account, limits), schedule: { on: view.on, closedDates: view.closedDates, rules: view.rules.map(({ rule }) => rule) }, zone };
              return snapshot;
            }),
          ),
        ),
    };
    return settings;
  });

export const layerSettings = Layer.effect(SettingsStores)(
  Effect.gen(function* () {
    const file = yield* SettingsFile;
    const source = yield* AccountSource;
    const recipes = yield* Recipes;
    const limitsOf = (account: string) =>
      Effect.map(source.current, (enrolled) =>
        Option.map(
          Option.flatMap(Option.fromUndefinedOr(enrolled.find((held) => held.account === account)), (held) => recipes.of(held.integration)),
          (recipe) => recipe.document.limits,
        ),
      );
    return yield* makeSettings(file, limitsOf, hostZone());
  }),
);
