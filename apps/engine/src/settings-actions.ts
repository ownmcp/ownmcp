import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { ActivityList, LimitChange, LimitSet, LimitShown, ScheduleChange, ScheduleSet, ScheduleShow, ScheduleShown } from "@ownmcp.dev/contracts/settings";
import { grantDenied, managesAccount, registrationOf, type Resource, scopeOf } from "@ownmcp.dev/core/grant";
import { admit, type Classes, type OutsideSchedule, type Open, type Rule, type Schedule, windows } from "@ownmcp.dev/core/schedule";
import { type Actor, localOwner, type Off } from "@ownmcp.dev/core/schedule-store";
import { dataVersion, offsetAt, offsetChanges, supportedRange, type TimeOutOfRange, type TimeZone } from "@ownmcp.dev/core/time";
import { Clock, DateTime, Effect, Option, Result } from "effect";
import type { SqlError } from "effect/sql";
import { accountsRead } from "./accounts.ts";
import { Accounts } from "./admission.ts";
import { grantOf, hasSwitch } from "./policy.ts";
import { type Assistant, Principal } from "./profiles.ts";
import { SettingsStores, type Stores } from "./settings.ts";

export const unknownAccount = (account: string, path = "/account"): CatalogError => ({
  _tag: "InputInvalid",
  details: [{ origin: "core", text: "No account of this name is connected on this device." }, { origin: "caller", text: account }],
  paths: [path],
});

const actorOf = (caller: Assistant): Effect.Effect<Actor, CatalogError> => {
  switch (caller._tag) {
    case "Profile":
      return Effect.succeed({ principal: caller.profile, entry: "stdio" });
    case "Registration":
      return Effect.map(Effect.fromResult(registrationOf(caller)), (registration) => ({ principal: scopeOf(registration), entry: "tailscale" }));
  }
};

export const authorizedAmong = <E>(resources: Effect.Effect<ReadonlyArray<Resource>, E>, account: string) =>
  Effect.gen(function* () {
    const principal = yield* Principal;
    if (principal._tag === "Owner") {
      if (!(yield* resources).some((held) => held.kind === "account" && held.account === account)) return yield* Effect.fail(unknownAccount(account));
      return localOwner;
    }
    if (!(yield* hasSwitch(principal, "desktopControl")) || !managesAccount(yield* grantOf(principal), yield* resources, account)) return yield* Effect.fail(grantDenied);
    return yield* actorOf(principal);
  });

const authorized = (account: string) =>
  Effect.gen(function* () {
    yield* accountsRead;
    return yield* authorizedAmong((yield* Accounts).current, account);
  });

const readerOf = (account: string) =>
  Effect.gen(function* () {
    const known = yield* accountsRead;
    const { current } = yield* Accounts;
    if ((yield* Principal)._tag !== "Owner") return yield* authorizedAmong(current, account);
    const kept = known.map((held): Resource => ({ kind: "account", account: held.account, integration: held.integration }));
    return yield* authorizedAmong(Effect.map(current, (held) => [...held, ...kept]), account);
  });

export const settled = <A>(change: Effect.Effect<A, CatalogError | SqlError.SqlError>) => Effect.catchTag(change, "SqlError", (error) => Effect.die(error));

const notSaved: CatalogError = { _tag: "NotSaved" };

const unlessHeld = <A>(change: Effect.Effect<A, CatalogError | SqlError.SqlError>) =>
  Effect.catchTag(change, "SqlError", (error) => Effect.fail(error.reason._tag === "LockTimeoutError" ? notSaved : error));

const managed = <A>(account: string, change: (stores: Stores, actor: Actor) => Effect.Effect<A, CatalogError | SqlError.SqlError>) =>
  Effect.gen(function* () {
    const actor = yield* authorized(account);
    const settings = yield* SettingsStores;
    return yield* settings.permitted(account, settled(settings.use(account, (stores) => unlessHeld(change(stores, actor)))));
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

const reader = { dataVersion, offsetAt, offsetChanges };

const spanLimit = 366 * 86_400_000;

const refusedAt = (path: string, text: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: [path] });

const digits = (value: number) => String(value).padStart(2, "0");

const offsetText = (seconds: number) => {
  const magnitude = Math.abs(seconds);
  const rest = magnitude % 60;
  return `${seconds < 0 ? "-" : "+"}${digits(Math.floor(magnitude / 3600))}:${digits(Math.floor((magnitude % 3600) / 60))}${rest === 0 ? "" : `:${digits(rest)}`}`;
};

const localOf = (zone: TimeZone, instant: DateTime.Utc) => {
  const at = DateTime.toEpochMillis(instant);
  const offset = Result.getOrThrow(offsetAt(zone, at));
  return { at: instant, local: new Date(at + offset * 1000).toISOString().slice(0, 16), offset: offsetText(offset) };
};

const closingOf = (zone: TimeZone, open: Open) => Option.getOrNull(Option.map(open.closesAt, (at) => localOf(zone, at)));

const nextOf = (rule: Rule, closedDates: ReadonlyArray<string>, from: DateTime.Utc) => {
  const alone: Schedule = { on: true, closedDates, rules: [rule] };
  const classes: Classes = [rule.classes?.[0] ?? "any"];
  const now = admit(reader, alone, classes, from);
  if (Result.isSuccess(now)) {
    const closesAt = now.success.closesAt;
    if (Option.isNone(closesAt)) return { opensAt: null, closesAt: null };
    const after = admit(reader, alone, classes, closesAt.value);
    const reopens = Result.isFailure(after) && after.failure._tag === "OutsideSchedule" && "opensAt" in after.failure ? localOf(rule.zone, after.failure.opensAt.until) : null;
    return { opensAt: reopens, closesAt: closingOf(rule.zone, now.success) };
  }
  if (now.failure._tag !== "OutsideSchedule" || !("opensAt" in now.failure)) return null;
  const opensAt = now.failure.opensAt.until;
  const then = admit(reader, alone, classes, opensAt);
  return { opensAt: localOf(rule.zone, opensAt), closesAt: Result.isSuccess(then) ? closingOf(rule.zone, then.success) : null };
};

const admissionOf = (decided: Result.Result<Open, OutsideSchedule | TimeOutOfRange>): Effect.Effect<NonNullable<ScheduleShown["admission"]>> => {
  if (Result.isSuccess(decided)) return Effect.succeed({ open: true, closesAt: Option.getOrNull(decided.success.closesAt) });
  const failure = decided.failure;
  if (failure._tag === "TimeOutOfRange") return Effect.die(failure);
  return Effect.succeed("opensAt" in failure ? { open: false, opensAt: failure.opensAt.until } : { open: false, reason: failure.reason });
};

const spanned = (from: DateTime.Utc, until: DateTime.Utc) => {
  const start = DateTime.toEpochMillis(from);
  const end = DateTime.toEpochMillis(until);
  if (start < supportedRange.from || start >= supportedRange.until) return Effect.fail(refusedAt("/from", "from lies outside 1800-01-01 to 2901-01-01."));
  if (end > supportedRange.until) return Effect.fail(refusedAt("/until", "until lies after 2901-01-01."));
  if (end <= start) return Effect.fail(refusedAt("/until", "until must come after from."));
  if (end - start > spanLimit) return Effect.fail(refusedAt("/until", "from and until span at most 366 days."));
  return Effect.void;
};

export const showSchedule = (request: ScheduleShow) =>
  Effect.gen(function* () {
    yield* authorized(request.account);
    const from = request.from ?? DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
    const until = request.until ?? DateTime.add(from, { days: 7 });
    yield* spanned(from, until);
    const settings = yield* SettingsStores;
    const view = yield* settled(settings.use(request.account, ({ schedule }) => schedule.show(request.account)));
    const schedule: Schedule = { on: view.on, closedDates: view.closedDates, rules: view.rules.map(({ rule }) => rule) };
    const shown: ScheduleShown = { ...view, rules: view.rules.map((entry) => ({ ...entry, next: nextOf(entry.rule, view.closedDates, from) })), from, until };
    if (request.classes === undefined) return shown;
    const joint = yield* Effect.orDie(Effect.fromResult(windows(reader, schedule, request.classes, from, until)));
    return { ...shown, windows: joint.map(([start, end]) => ({ from: start, until: end })), admission: yield* admissionOf(admit(reader, schedule, request.classes, from)) };
  });

const shareExpired: CatalogError = { _tag: "RateLimited", reason: "shareExpired" };

export const showLimit = ({ account }: { readonly account: string }) =>
  Effect.gen(function* () {
    yield* readerOf(account);
    const settings = yield* SettingsStores;
    const limits = yield* settings.limits(account).pipe(
      Effect.catchTag("SqlError", (error) => Effect.die(error)),
      Effect.catchTag("ShareExpired", () => Effect.fail(shareExpired)),
    );
    const shown: LimitShown = { account, limits };
    return shown;
  });

const activityPage = 20;

export const listActivity = ({ account, limit = activityPage, cursor }: ActivityList) =>
  Effect.gen(function* () {
    const reader = yield* readerOf(account);
    const settings = yield* SettingsStores;
    const page = yield* settled(settings.activity({ account, limit, ...(cursor === undefined ? {} : { cursor }) }, reader));
    yield* readerOf(account);
    return page;
  });
