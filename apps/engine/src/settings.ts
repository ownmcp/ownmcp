import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { ActivityPage, LimitRow } from "@ownmcp.dev/contracts/settings";
import { type ActivityRequest, type CursorExpired, makeActivity } from "@ownmcp.dev/core/activity";
import type { Limits, Snapshot } from "@ownmcp.dev/core/dispatcher";
import { type Budget, heldAfterRenewal, type ShareExpired } from "@ownmcp.dev/core/journal";
import { type Bounds, type LimitTarget, makeLimitStore, type LimitStore } from "@ownmcp.dev/core/limit-store";
import type { Balance, Balances, Names } from "@ownmcp.dev/core/limits";
import { Rule, Schedule } from "@ownmcp.dev/core/schedule";
import { type Actor, type InputInvalid, makeScheduleStore, type ScheduleStore } from "@ownmcp.dev/core/schedule-store";
import { dataVersion, offsetAt, offsetChanges, type TimeZone, timeZoneNames } from "@ownmcp.dev/core/time";
import { dayWindowIn, periodWindow, zonedBudget } from "@ownmcp.dev/core/windows";
import type { RecipeDocument } from "@ownmcp.dev/format/document";
import type { StorageFull } from "@ownmcp.dev/mirror/storage-authority";
import { Clock, Context, DateTime, Effect, Layer, Option, Semaphore } from "effect";
import type { SqlClient, SqlError } from "effect/sql";
import { AccountSource, Recipes } from "./accounts.ts";
import type { StoreClosed } from "./daemon.ts";
import { InstalledBridges, installedIn } from "./offered.ts";
import { DispatchJournal, SettingsFile } from "./platform.ts";

export type RecipeLimits = RecipeDocument["limits"];

export interface Stores {
  readonly schedule: ScheduleStore<Rule, typeof Rule.Encoded>;
  readonly limits: LimitStore;
}

export type StoreLocked = Extract<CatalogError, { readonly _tag: "StoreLocked" }>;

type Unusable = StoreClosed | StorageFull;

const storeLocked: StoreLocked = { _tag: "StoreLocked" };

const recipeRemoved: CatalogError = { _tag: "RecipeRemoved" };

export interface SettingsDevice {
  readonly use: <A, E, R>(work: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | Unusable, R>;
}

export type BalancesOf = (account: string, budget: Budget, names: Names, at: number) => Effect.Effect<Balances, Unusable | SqlError.SqlError | ShareExpired>;

export interface Settings {
  readonly use: <A, E, R>(account: string, work: (stores: Stores) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | CatalogError, R>;
  readonly targets: (account: string) => Effect.Effect<Option.Option<ReadonlyArray<LimitTarget>>>;
  readonly permitted: <A, E, R>(account: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly snapshot: (account: string, limits: RecipeLimits) => Effect.Effect<Snapshot, CatalogError | SqlError.SqlError>;
  readonly limits: (account: string) => Effect.Effect<ReadonlyArray<LimitRow>, CatalogError | SqlError.SqlError | ShareExpired>;
  readonly activity: (request: ActivityRequest, reader: Actor) => Effect.Effect<ActivityPage, Unusable | SqlError.SqlError | InputInvalid | CursorExpired>;
}

export class SettingsStores extends Context.Reference<Settings>("ownmcp/engine/SettingsStores", {
  defaultValue: () => ({ use: () => Effect.fail(storeLocked), targets: () => Effect.succeedNone, permitted: (_, work) => work, snapshot: () => Effect.fail(storeLocked), limits: () => Effect.fail(storeLocked), activity: () => Effect.fail(storeLocked) }),
}) {}

const reader = { dataVersion, offsetAt, offsetChanges };

const unbalanced: BalancesOf = () => Effect.fail(storeLocked);

const pairLimit = 32;

const shape = { rule: Rule, closedDates: Schedule.fields.closedDates };

const own = <V>(held: { readonly [name: string]: V }, name: string | null) => (name !== null && Object.hasOwn(held, name) ? held[name] : undefined);

export const boundsIn =
  (limits: RecipeLimits) =>
  (target: LimitTarget): Bounds => {
    if (target.key === "day") return { initial: limits.accountPerDay, maximum: limits.accountPerDay };
    if (target.key === "route") {
      const route = own(limits.routes, target.name);
      return route === undefined ? { initial: 1, maximum: 1 } : { initial: route.perMinute, maximum: route.perMinute };
    }
    const named = own(limits.classes, target.name);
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

export const usedUpByRenewal = (limits: RecipeLimits, now: number) => {
  const windows = [
    ...Object.entries(limits.classes).map(([name, { window }]) => ({ key: "class" as const, name, window: periodWindow(window)(now) })),
    { key: "day" as const, name: null, window: dayWindowIn(reader, hostZone())(now) },
  ];
  return windows.map(({ key, name, window }) => ({ key, name, ...wordsIn(limits, { key, name }), until: DateTime.makeUnsafe(heldAfterRenewal(window, now, now) ?? window.end) }));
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

const targetsIn = (account: string, limits: RecipeLimits): ReadonlyArray<LimitTarget> => [
  ...Object.keys(limits.classes).map((name): LimitTarget => ({ account, key: "class", name })),
  ...Object.keys(limits.routes).map((name): LimitTarget => ({ account, key: "route", name })),
  { account, key: "day", name: null },
];

const wordsIn = (limits: RecipeLimits, { key, name }: Omit<LimitTarget, "account">): Pick<LimitRow, "label" | "window"> => {
  if (key === "day" || name === null) return { label: null, window: "day" };
  if (key === "route") return { label: limits.routes[name]?.label ?? name, window: "minute" };
  const named = limits.classes[name];
  return { label: named?.label ?? name, window: named?.window ?? "utcDay" };
};

export const makeSettings = (device: SettingsDevice, limitsOf: (account: string) => Effect.Effect<Option.Option<RecipeLimits>, CatalogError>, zone: TimeZone, balancesOf: BalancesOf = unbalanced): Effect.Effect<Settings> =>
  Effect.gen(function* () {
    const permits = new Map<string, Semaphore.Semaphore>();
    const permitOf = (account: string) => {
      const known = permits.get(account);
      if (known !== undefined) return known;
      const made = Semaphore.makeUnsafe(1);
      permits.set(account, made);
      return made;
    };
    const known = (account: string) => Effect.flatMap(limitsOf(account), (limits) => (Option.isSome(limits) ? Effect.succeed(limits.value) : Effect.fail(recipeRemoved)));
    const storesIn = (sql: SqlClient.SqlClient, limits: RecipeLimits): Stores => ({ schedule: makeScheduleStore(sql, shape, { pairLimit }), limits: makeLimitStore(sql, { pairLimit, boundsOf: boundsIn(limits) }) });
    const use = <A, E, R>(account: string, work: (stores: Stores) => Effect.Effect<A, E, R>) => Effect.flatMap(known(account), (limits) => device.use((sql) => work(storesIn(sql, limits))));
    const rowsOf = (account: string) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const recipe = yield* known(account);
        const shown = yield* device.use((sql) => {
          const stores = storesIn(sql, recipe);
          return Effect.forEach(targetsIn(account, recipe), (target) => Effect.map(stores.limits.show(target), (configured) => ({ target, configured, maximum: boundsIn(recipe)(target).maximum })));
        });
        const limitOf = (key: LimitTarget["key"], name: string | null) => shown.find(({ target }) => target.key === key && target.name === name)?.configured.limit ?? 0;
        const [firstClass = ""] = Object.keys(recipe.classes);
        const [firstRoute = ""] = Object.keys(recipe.routes);
        const budgetOf = (names: Names) =>
          zonedBudget(reader, zone, { classLimit: limitOf("class", names.class), classPeriod: recipe.classes[names.class]?.window ?? "utcDay", routeLimit: limitOf("route", names.route), dayLimit: limitOf("day", null) });
        const balanceOf = (target: LimitTarget) =>
          Effect.gen(function* () {
            const names: Names = { class: target.key === "class" && target.name !== null ? target.name : firstClass, route: target.key === "route" && target.name !== null ? target.name : firstRoute };
            const budget = budgetOf(names);
            const balances = yield* balancesOf(account, budget, names, now);
            if (target.key === "class") return { balance: balances.class, resetAt: Option.some(balances.class.renewedUntil ?? budget.classWindow(now).end) };
            if (target.key === "route") return { balance: balances.route, resetAt: Option.fromNullishOr(balances.route.resetAt) };
            return { balance: balances.day, resetAt: Option.some(balances.day.renewedUntil ?? budget.dayWindow(now).end) };
          });
        const rowOf = ({ target, configured, maximum }: (typeof shown)[number], balance: Balance, resetAt: Option.Option<number>): LimitRow => ({
          key: target.key,
          name: target.name,
          ...wordsIn(recipe, target),
          configured,
          maximum,
          effective: balance.effective,
          shared: balance.shared,
          spent: Math.min(balance.spent, maximum),
          ...(balance.renewedUntil !== undefined ? { spentReason: "journal_renewed" as const } : (balance.taken ?? 0) > 0 ? { spentReason: "deleted_account" as const } : {}),
          remaining: Math.max(0, balance.effective - balance.spent),
          scope: "install",
          resetAt: Option.getOrNull(Option.map(resetAt, DateTime.makeUnsafe)),
        });
        return yield* Effect.forEach(shown, (entry) => Effect.map(balanceOf(entry.target), ({ balance, resetAt }) => rowOf(entry, balance, resetAt)));
      });
    const settings: Settings = {
      use,
      targets: (account) => Effect.orElseSucceed(Effect.map(limitsOf(account), Option.map((limits) => targetsIn(account, limits))), () => Option.none()),
      limits: rowsOf,
      activity: (request, reader) => device.use((sql) => makeActivity(sql, Rule).page(request, reader)),
      permitted: (account, work) => permitOf(account).withPermits(1)(work),
      snapshot: (account, limits) =>
        device.use((sql) =>
          Effect.gen(function* () {
            const stores = storesIn(sql, limits);
            const view = yield* stores.schedule.show(account);
            const snapshot: Snapshot = { limits: yield* configured(stores, account, limits), schedule: { on: view.on, closedDates: view.closedDates, rules: view.rules.map(({ rule }) => rule) }, zone };
            return snapshot;
          }),
        ),
    };
    return settings;
  });

export const layerSettings = Layer.effect(SettingsStores)(
  Effect.gen(function* () {
    const file = yield* SettingsFile;
    const journals = yield* DispatchJournal;
    const source = yield* AccountSource;
    const recipes = yield* Recipes;
    const installed = installedIn(recipes, yield* InstalledBridges);
    const limitsOf = (account: string) =>
      Effect.flatMap(source.known, (known) => {
        const integration = known.find((held) => held.account === account)?.integration;
        if (integration === undefined) return Effect.succeedNone;
        return Option.match(installed(integration), { onNone: () => Effect.fail(recipes.missing(integration)), onSome: ({ limits }) => Effect.succeedSome(limits) });
      });
    return yield* makeSettings(file, limitsOf, hostZone(), (account, budget, names, at) => journals.use((journal) => journal.balances(account, budget, names, at)));
  }),
);
