import type { CatalogError } from "@ownmcp/contracts/errors";
import type { LimitChange, LimitSet, ScheduleChange, ScheduleSet } from "@ownmcp/contracts/settings";
import { grantDenied, managesAccount } from "@ownmcp/core/grant";
import type { Actor, Off } from "@ownmcp/core/schedule-store";
import { Effect, Option } from "effect";
import type { SqlError } from "effect/sql";
import { Accounts } from "./admission.ts";
import { Principal, Profiles, stdio } from "./profiles.ts";
import { SettingsStores, type Stores } from "./settings.ts";

const unknownAccount = (account: string): CatalogError => ({
  _tag: "InputInvalid",
  details: [{ origin: "core", text: "No account of this name is connected on this device." }, { origin: "caller", text: account }],
  paths: ["/account"],
});

const authorized = (account: string) =>
  Effect.gen(function* () {
    const accounts = yield* (yield* Accounts).current;
    const principal = yield* Principal;
    if (principal._tag === "Owner") {
      if (!accounts.some((held) => held.kind === "account" && held.account === account)) return yield* Effect.fail(unknownAccount(account));
      const owner: Actor = { principal: "local-user", entry: "local" };
      return owner;
    }
    const profiles = yield* Profiles;
    const profile = yield* profiles.find(principal.profile);
    const grant = yield* profiles.grant(stdio(principal.profile));
    if (Option.isNone(profile) || !profile.value.desktopControl || !managesAccount(grant, accounts, account)) return yield* Effect.fail(grantDenied);
    const client: Actor = { principal: principal.profile, entry: "stdio" };
    return client;
  });

const settled = <A>(change: Effect.Effect<A, CatalogError | SqlError.SqlError>) => Effect.catchTag(change, "SqlError", (error) => Effect.die(error));

const managed = <A>(account: string, change: (stores: Stores, actor: Actor) => Effect.Effect<A, CatalogError | SqlError.SqlError>) =>
  Effect.gen(function* () {
    const actor = yield* authorized(account);
    const settings = yield* SettingsStores;
    return yield* settings.permitted(account, settled(settings.use(account, (stores) => change(stores, actor))));
  });

export const setSchedule = (request: ScheduleSet) =>
  managed(request.account, ({ schedule }, actor): Effect.Effect<ScheduleChange, CatalogError | SqlError.SqlError> => {
    if ("reverses" in request) return schedule.restore(request, actor);
    if ("rules" in request) return schedule.replace(request, actor);
    return schedule.setRule(request, actor);
  });

export const scheduleOff = (request: Off) => managed(request.account, ({ schedule }, actor): Effect.Effect<ScheduleChange, CatalogError | SqlError.SqlError> => schedule.off(request, actor));

export const setLimit = (request: LimitSet) =>
  managed(request.account, ({ limits }, actor): Effect.Effect<LimitChange, CatalogError | SqlError.SqlError> => {
    const target = { account: request.account, key: request.key, name: request.name ?? null };
    if ("reverses" in request) return limits.restore({ ...target, expectedRevision: request.expectedRevision, reverses: request.reverses, ...(request.limit === undefined ? {} : { limit: request.limit }) }, actor);
    return limits.set({ ...target, limit: request.limit, expectedRevision: request.expectedRevision }, actor);
  });
