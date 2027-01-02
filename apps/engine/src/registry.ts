import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import type { RegistryState } from "@ownmcp.dev/actions/control";
import { type CatalogError, isToolResultError, type ToolResultError } from "@ownmcp.dev/contracts/errors";
import type { CurrentTool } from "@ownmcp.dev/core/grant";
import { checkRecipe } from "@ownmcp.dev/core/recipe-check";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { canMeet, changingChecks, changingRequests, type ChangingRequest, limitsAbove, slashlessBeside, spansIn } from "@ownmcp.dev/format/limits";
import { compareVersions, type RecipeVersion, type Registry, type RegistryEntry, registryLine, type SavedSignIn, validateRegistry, type WithdrawnRange, withdrawnBy } from "@ownmcp.dev/format/registry";
import { Clock, Context, Duration, Effect, Exit, Fiber, FiberMap, Layer, Option, Queue, Result, Schedule, Semaphore, Stream, SubscriptionRef } from "effect";
import { AccountRegistry, type Integration, Recipes, toolsOf } from "./accounts.ts";
import { Bridges, type BridgeStops, type BridgeVersion } from "./bridge/stops.ts";
import { sharesChrome } from "./chrome-parts.ts";
import { DeviceStores, FenceStore } from "./platform.ts";
import type { RecipeFollower } from "./recipe-changes.ts";
import { type PrivateKept, type PrivateRead, type PrivateRecipe, type KeptVersion, type PrivateVersion, type PublicRead, readPrivate, type SwitchedOff, writePrivate } from "./private-recipe-file.ts";
import { readCopy, type RecipeCopy, type Site, writeCopy } from "./recipe-file.ts";
import { makeRecipes, named } from "./recipes.ts";
import { decide } from "./registry-decision.ts";
import { ShellControl } from "./supervised.ts";

export type RegistryFailure = NonNullable<RegistryState["failure"]> | "unanswered" | "invalid" | "newerRegistry";

type Auth = CompiledRecipe["document"]["auth"]["kind"];

export type RegistrySite = { readonly integration: string; readonly name: string; readonly version?: string; readonly needsNewerApp: boolean; readonly switchedOff: boolean; readonly logo?: string; readonly auth?: Auth };

export type RegistryRound = { readonly count: number; readonly checkedAt?: number; readonly failure?: RegistryFailure; readonly sites: ReadonlyArray<RegistrySite>; readonly stopped: ReadonlyMap<string, CatalogError>; readonly newer: ReadonlyMap<string, string> };

type RecipeEntry = Pick<RegistryEntry, "id" | "recipe" | "logo" | "sameId"> & { readonly isPrivate?: true; readonly changingChecks?: ReadonlyArray<string>; readonly slashless?: ReadonlyArray<string> };

export type Held = {
  readonly installation: string;
  readonly line: number;
  readonly asks: Queue.Queue<void>;
  readonly turnedOn: Queue.Queue<void>;
  readonly round: SubscriptionRef.SubscriptionRef<RegistryRound>;
  readonly compiled: (entry: RecipeEntry) => Result.Result<Integration, string>;
  readonly settles: Queue.Queue<string>;
  readonly keeping: Semaphore.Semaphore;
  readonly bridges: BridgeStops;
  copy: RecipeCopy;
  own: PrivateRead;
  withdrawn: ReadonlyArray<WithdrawnRange>;
  published: ReadonlyArray<RegistryEntry>;
  started: number;
  wanted: number;
  byPerson: boolean;
  endedAt: number;
};

type Unwritten = { readonly change: (copy: RecipeCopy) => RecipeCopy; exit?: Exit.Exit<void, CatalogError> };

type Unavailable = Extract<CatalogError, { readonly _tag: "IntegrationUnavailable" }>["reason"];

const privateFile = " private";

type Decided = { readonly next: Option.Option<Integration>; readonly renewed: ReadonlyArray<{ readonly account: string }> };

const nothing: Decided = { next: Option.none(), renewed: [] };

const loadWithin = Duration.seconds(30);

const pollEvery = Duration.millis(500);

const runWithin = Duration.minutes(5);

const checkEvery = Duration.hours(6);

const failedEvery = Duration.minutes(15);

const storeEvery = Schedule.spaced(Duration.seconds(30));

const settleWithin = Duration.seconds(5);

const encoder = new TextEncoder();

const makeCompiled = (offIn: (integration: string) => ReadonlyArray<SwitchedOff>) => {
  const known = new Map<string, Result.Result<Integration, string>>();
  return ({ id, recipe, logo, sameId, isPrivate, changingChecks = [], slashless = [] }: RecipeEntry): Result.Result<Integration, string> => {
    const entry = { id, recipe, logo, sameId, isPrivate, changingChecks, slashless };
    const ruled = (read: CompiledRecipe): CompiledRecipe => ({ ...read, isPrivate: true, changingChecks, takesNoSlash: (request) => slashless.includes(request) || spansIn(read.document, request, offIn(id).flatMap(({ requests }) => requests)) });
    const key = JSON.stringify(entry);
    const made =
      known.get(key) ??
      Result.match(checkRecipe({ recipe: encoder.encode(entry.recipe), logo: encoder.encode(entry.logo) }), {
        onFailure: (refusals): Result.Result<Integration, string> => Result.fail(named(refusals)),
        onSuccess: (recipe) => (recipe.document.id === entry.id ? Result.succeed({ recipe: isPrivate === true ? ruled(recipe) : recipe, logo: entry.logo, sameId: entry.sameId }) : Result.fail(`Its recipe names itself ${recipe.document.id}.`)),
      });
    known.set(key, made);
    return made;
  };
};

const siteOf = (copy: RecipeCopy, integration: string) => copy.sites.find(({ id }) => id === integration);

const withSite = (copy: RecipeCopy, line: number, site: Site): RecipeCopy => ({ ...copy, line: Math.max(copy.line, line), sites: [...copy.sites.filter(({ id }) => id !== site.id), site] });

const withRanges = (copy: RecipeCopy, { withdrawn }: Registry): RecipeCopy => {
  const ranges = withdrawn.map(({ id, from, through }) => ({ id, from, through }));
  return Bun.deepEquals(copy.withdrawn ?? [], ranges) ? copy : { ...copy, withdrawn: ranges };
};

const isOn = (copy: RecipeCopy, line: number, { held }: Site) => !held.withdrawn && held.line >= Math.max(copy.line, line);

type Choice = { readonly runs: "current" | "before"; readonly version: KeptVersion; readonly integration: Integration };

type Released = Pick<Held, "copy" | "compiled" | "own" | "published" | "withdrawn" | "line">;

const installedIn = ({ copy }: Pick<Held, "copy">, integration: string): ReadonlyArray<PublicRead> => copy.sites.flatMap(({ id, held }) => (id === integration ? [held] : []));

const readsOf = (held: Released, integration: string): ReadonlyArray<PublicRead> =>
  [...held.own.published, ...held.published.map((entry) => ({ line: held.line, entry }))].filter(({ entry }) => entry.id === integration && Result.isSuccess(held.compiled(entry)));

export const releasedIn = (held: Released, integration: string) => {
  const all = [...installedIn(held, integration), ...readsOf(held, integration)];
  const runnable = all.filter(({ entry }) => withdrawnBy(held, entry) === undefined);
  const [newest] = (runnable.length > 0 ? runnable : all).toSorted((one, other) => other.line - one.line || compareVersions(other.entry.version, one.entry.version));
  return newest && { ...newest, made: held.compiled(newest.entry) };
};

export const publicToolsIn = (held: Released, integration: string) =>
  [...installedIn(held, integration), ...readsOf(held, integration)].flatMap(({ entry }) => Result.match(held.compiled(entry), { onFailure: () => [], onSuccess: ({ recipe }) => Object.keys(recipe.document.tools) }));

const aboveTexts = {
  more: "This allows more than the public version, or than a new integration gets. Keep its limits, and the class, weight and route of each request it has too. A request that can reach more of its addresses counts in the class of each of them, with furtherClasses, and takes the slowest of their routes.",
  changes: "This request can change something on the website, so it counts in the class for changes.",
  writes: "The public version treats this request as one that changes something, so its effect stays write.",
  slash: "This address has an encoded slash in it, which a website may read as another address. Write it as the public version does, or without the encoded slash.",
  check: "The sign-in check of this website is no GET, so it may change something. Each request behind it counts in the class for changes too, with furtherClasses.",
};

type Unfit = { readonly at: ReadonlyArray<string>; readonly text: string; readonly released?: RecipeVersion };

export const fittingIn = (held: Released, integration: string, version: PrivateVersion & Pick<KeptVersion, "shared">): Result.Result<Integration, Unfit> =>
  Result.gen(function* () {
    const unread = (text: string): Unfit => ({ at: ["recipe"], text });
    const { document } = (yield* Result.mapError(held.compiled({ id: integration, ...version, isPrivate: true }), unread)).recipe;
    const newest = releasedIn(held, integration);
    const limiting = newest && { released: newest.entry.version };
    if (newest !== undefined && Result.isFailure(newest.made)) return yield* Result.fail<Unfit>({ at: ["integration"], text: "This version of OwnMCP cannot read the limits of the public version, so no private version runs. Update OwnMCP.", ...limiting });
    const released = newest !== undefined && Result.isSuccess(newest.made) ? newest.made.success.recipe.document : undefined;
    const [above] = limitsAbove(document, released, version.shared);
    if (above !== undefined) return yield* Result.fail<Unfit>({ at: ["recipe", ...above.at], text: aboveTexts[above.why], ...limiting });
    return yield* Result.mapError(held.compiled({ id: integration, ...version, isPrivate: true, changingChecks: changingChecks(document, released, version.shared), slashless: released === undefined ? [] : slashlessBeside(document, released, version.shared ?? {}) }), unread);
  });

export const toolOf = (recipe: CompiledRecipe | undefined, name: string) => (recipe !== undefined && Object.hasOwn(recipe.document.tools, name) ? recipe.document.tools[name] : undefined);

export const requestsIn = (recipe: CompiledRecipe | undefined, name: string) => {
  const tool = toolOf(recipe, name);
  return recipe === undefined || tool === undefined ? [] : changingRequests(recipe.document, tool);
};

export const sharing = (off: ReadonlyArray<SwitchedOff>, recipe: CompiledRecipe, earlier: ReadonlyArray<CompiledRecipe>): ReadonlyArray<SwitchedOff> =>
  Object.keys(recipe.document.tools).flatMap((tool) => {
    if (off.some((switched) => switched.tool === tool)) return [];
    const requests = requestsIn(recipe, tool);
    const reaches = (asked: ReadonlyArray<ChangingRequest>, request: ChangingRequest) => asked.some((one) => canMeet(one, request));
    const isNew = (request: ChangingRequest) => reaches(requests, request) && !earlier.some((former) => reaches(requestsIn(former, tool), request));
    return off.some((switched) => switched.requests.some(isNew)) ? [{ tool, requests }] : [];
  });

const authKindOf = ({ recipe }: PrivateVersion): unknown => Reflect.get(Object(Reflect.get(Object(Result.getOrUndefined(Result.try((): unknown => JSON.parse(recipe)))), "auth")), "kind");

export const chosenOf = (held: Released, { id, current, before }: PrivateRecipe): Choice | undefined => {
  const fitting = fittingIn(held, id, current);
  if (Result.isSuccess(fitting)) return { runs: "current", version: current, integration: fitting.success };
  const signsIn = authKindOf(current);
  if (before === undefined || (signsIn !== undefined && signsIn !== authKindOf(before))) return undefined;
  const made = Result.getOrUndefined(fittingIn(held, id, before));
  const latest = Result.getOrUndefined(held.compiled({ id, ...current, isPrivate: true }))?.recipe;
  const isHeld = made !== undefined && sharing(held.own.off[id] ?? [], made.recipe, latest === undefined ? [] : [latest]).some(({ tool }) => toolOf(latest, tool) !== undefined);
  return made === undefined || isHeld ? undefined : { runs: "before", version: before, integration: made };
};

export const ownOf = (held: Released, integration: string) => {
  const recipe = held.own.recipes.find(({ id }) => id === integration);
  return recipe === undefined || recipe.rests === true ? undefined : chosenOf(held, recipe);
};

const notSaved: CatalogError = { _tag: "NotSaved" };

const publishedFor = (held: Released, recipes: PrivateKept["recipes"]): ReadonlyArray<PublicRead> =>
  recipes.flatMap(({ id }) => {
    const newest = releasedIn(held, id);
    return newest === undefined || installedIn(held, id).some(({ entry }) => entry === newest.entry) ? [] : [{ line: newest.line, entry: newest.entry }];
  });

export const keptIn = (held: Held, change: (own: PrivateKept) => Result.Result<PrivateKept, CatalogError>): Effect.Effect<void, CatalogError> =>
  held.keeping.withPermit(
    Effect.suspend(() => {
      const { state, ...own } = held.own;
      if (state === "unreadable") return Effect.fail(notSaved);
      return Effect.flatMap(Effect.fromResult(change(own)), (changed) => {
        const next = { ...changed, published: publishedFor(held, changed.recipes) };
        return Effect.uninterruptible(Effect.andThen(writePrivate(held.installation, next), Effect.sync(() => void (held.own = { ...next, state: "whole" }))));
      });
    }),
  );

export const isBaseOff = ({ withdrawn }: Pick<Held, "withdrawn">, id: string, { base }: PrivateVersion) => base !== undefined && withdrawnBy({ withdrawn }, { id, version: base.version }) !== undefined;

export const publicOf = ({ copy, line, compiled, withdrawn }: Held, integration: string) => {
  const site = siteOf(copy, integration);
  return site === undefined || !isOn(copy, line, site) || withdrawnBy({ withdrawn }, site.held.entry) !== undefined ? Option.none() : Result.getSuccess(compiled(site.held.entry));
};

export const RegistryLine = Context.Reference<number>("ownmcp/engine/RegistryLine", { defaultValue: () => registryLine });

export class RecipeRegistry extends Context.Reference<{
  readonly round: Effect.Effect<Option.Option<RegistryRound>>;
  readonly refreshed: Effect.Effect<RegistryRound, CatalogError>;
  readonly turnedOn: Effect.Effect<void>;
  readonly loaded: (integration: string, by: "person" | "assistant") => Effect.Effect<void, CatalogError>;
  readonly held: Held | undefined;
}>("ownmcp/engine/RecipeRegistry", {
  defaultValue: () => ({ round: Effect.succeedNone, refreshed: Effect.fail({ _tag: "DesktopAppNotRunning" }), turnedOn: Effect.void, loaded: () => Effect.void, held: undefined }),
}) {}

const removed = { _tag: "RecipeRemoved" } as const;

const unavailable = (reason: Unavailable) => ({ _tag: "IntegrationUnavailable", reason }) as const;

const outdated = unavailable("app_outdated");

const notLoaded = unavailable("not_loaded");

const isUnwritten = ({ _tag }: CatalogError) => _tag === "NotSaved" || _tag === "StorageFull";

const errorIn = (integration: string, { count, failure, sites, stopped }: RegistryRound): ToolResultError | undefined => {
  if (sites.some((site) => site.integration === integration && site.needsNewerApp)) return outdated;
  const error = stopped.get(integration);
  if (error !== undefined && !isUnwritten(error)) return isToolResultError(error) ? error : notLoaded;
  if (failure === "storage") return unavailable("not_saved");
  return failure !== undefined || count === 0 ? notLoaded : undefined;
};

const looksOf = (entry: RecipeEntry, compiled: Held["compiled"]) => ({ logo: entry.logo, ...Result.match(compiled(entry), { onFailure: () => ({}), onSuccess: ({ recipe }) => ({ auth: recipe.document.auth.kind }) }) });

const sitesIn = (known: Released, { of }: Pick<Recipes["Service"], "of">, isOff: (entry: RegistryEntry) => boolean = () => false): ReadonlyArray<RegistrySite> =>
  known.copy.sites.map(({ id, name, held }) => {
    const choice = ownOf(known, id);
    const version = choice === undefined ? held.entry.version : choice.version.base?.version;
    return { integration: id, name, ...(Option.isSome(of(id)) && version !== undefined ? { version } : {}), needsNewerApp: false, switchedOff: choice === undefined && (held.withdrawn || isOff(held.entry)), ...looksOf(choice === undefined ? held.entry : { id, ...choice.version }, known.compiled) };
  });

export const layerRegistryRecipes = (installation: string) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const copy = yield* readCopy(installation);
      const own = yield* readPrivate(installation);
      const compiled = makeCompiled((integration) => held.own.off[integration] ?? []);
      const withdrawn = copy.withdrawn ?? [];
      const line = yield* RegistryLine;
      const known: Released = { copy, compiled, own, published: [], withdrawn, line };
      const bridges = yield* Bridges;
      bridges.set(bridges.versions.filter((bridge) => withdrawnBy({ withdrawn }, bridge) !== undefined).map(({ id }) => id));
      const needsNewer = (integration: string) => {
        const site = siteOf(held.copy, integration);
        return site !== undefined && isOn(held.copy, line, site) && Result.isFailure(compiled(site.held.entry));
      };
      const missing: Recipes["Service"]["missing"] = (integration) => {
        if (Option.isSome(recipes.of(integration))) return removed;
        const error = needsNewer(integration) ? outdated : errorIn(integration, SubscriptionRef.getUnsafe(round));
        const wasThere = !present || Option.isSome(recipes.known(integration));
        return error === undefined || (wasThere && error !== outdated) ? removed : error;
      };
      const isOff: Recipes["Service"]["isOff"] = (integration, tool) => held.own.off[integration]?.some((off) => off.tool === tool) === true && Option.exists(recipes.of(integration), ({ isPrivate }) => isPrivate === true);
      const made = yield* makeRecipes;
      const hasPublic: Recipes["Service"]["hasPublic"] = (integration, tool) => made.hasPublic(integration, tool) || publicToolsIn(held, integration).includes(tool);
      const recipes = Recipes.of({ ...made, missing, isOff, hasPublic });
      for (const site of copy.sites) {
        recipes.remember(site.id, { name: site.name, tools: Object.entries(site.tools).map(([name, effect]): CurrentTool => ({ name, effect, integration: site.id })) });
        if (ownOf(known, site.id) !== undefined || !isOn(copy, line, site)) continue;
        const integration = compiled(site.held.entry);
        if (Result.isSuccess(integration)) recipes.install(site.id, integration.success);
        else yield* Effect.logWarning(`The recipe of ${site.id} is refused, so its tools stay off. ${integration.failure}`);
      }
      for (const recipe of own.recipes) {
        const { id, name, tools } = recipe;
        recipes.remember(id, { name, tools: Object.entries(tools).map(([name, effect]): CurrentTool => ({ name, effect, integration: id })) });
        if (recipe.rests === true) continue;
        const choice = chosenOf(known, recipe);
        if (choice?.runs !== "current") yield* Effect.logWarning(`The private recipe of ${id} no longer loads. ${choice === undefined ? "The public one takes its place, if there is one" : "The one before it takes its place"}.`);
        if (choice === undefined) continue;
        if (isBaseOff({ withdrawn }, id, choice.version)) yield* Effect.logWarning(`The private recipe of ${id} stays off, because version ${choice.version.base?.version}, which it started from, was withdrawn.`);
        else recipes.install(id, choice.integration);
      }
      const settles = yield* Queue.unbounded<string>();
      const asks = yield* Queue.sliding<void>(1);
      const turnedOn = yield* Queue.sliding<void>(1);
      const round = yield* SubscriptionRef.make<RegistryRound>({ count: 0, sites: sitesIn(known, recipes), stopped: new Map(), newer: new Map() });
      const held: Held = { ...known, installation, asks, turnedOn, settles, keeping: yield* Semaphore.make(1), round, bridges, started: 0, wanted: 1, byPerson: false, endedAt: 0 };
      const { present } = yield* ShellControl;
      const roundAt = (wanted: number) =>
        Effect.flatMap(Stream.runHead(Stream.filter(SubscriptionRef.changes(round), ({ count }) => count >= wanted)), Option.match({ onNone: () => Effect.interrupt, onSome: Effect.succeed }));
      const asked = Effect.suspend(() => {
        held.wanted = held.started + 1;
        return Effect.andThen(Queue.offer(asks, undefined), roundAt(held.wanted));
      });
      const byPerson = Effect.suspend(() => {
        held.byPerson = true;
        return asked;
      });
      const refreshed = present ? byPerson : Effect.fail<CatalogError>({ _tag: "DesktopAppNotRunning" });
      const recent = Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const { count } = SubscriptionRef.getUnsafe(round);
        const coming = [held.started, held.wanted].find((wanted) => wanted > count);
        const isRecent = now >= held.endedAt && now - held.endedAt < Duration.toMillis(failedEvery);
        return coming === undefined && !isRecent ? asked : roundAt(coming ?? count);
      });
      const loaded = (integration: string, by: "person" | "assistant") =>
        Effect.gen(function* () {
          if (!present || Option.isSome(recipes.known(integration))) return;
          const arrived = Stream.runHead(Stream.filter(recipes.changes, () => Option.isSome(recipes.known(integration))));
          const seen = yield* Effect.timeoutOption(Effect.raceFirst(by === "person" ? asked : recent, Effect.andThen(arrived, SubscriptionRef.get(round))), loadWithin);
          if (Option.isSome(recipes.known(integration))) return;
          const error = Option.match(seen, { onNone: () => notLoaded, onSome: (ended) => errorIn(integration, ended) });
          if (error !== undefined) return yield* Effect.fail(error);
        });
      return Context.make(Recipes, recipes).pipe(Context.add(RecipeRegistry, { round: Effect.map(SubscriptionRef.get(round), Option.liftPredicate(({ sites }) => present || sites.length > 0)), refreshed, turnedOn: Effect.asVoid(Queue.offer(turnedOn, undefined)), loaded, held }));
    }),
  );

export const unmarkedIn = (registry: AccountRegistry) => (accounts: ReadonlyArray<{ readonly account: string }>) => Effect.forEach(accounts, ({ account }) => registry.apply(account, { _tag: "RecipeReplaced" }), { discard: true });

const decodedFile = ({ path, sha256, length }: NonNullable<RegistryState["file"]>) =>
  Effect.map(
    Effect.option(Effect.tryPromise(() => fs.readFile(path))),
    Option.filter((bytes) => bytes.byteLength === length && createHash("sha256").update(bytes).digest("hex") === sha256),
  );

export const followRegistry: RecipeFollower = (changes) =>
  Effect.gen(function* () {
    const { held } = yield* RecipeRegistry;
    const shell = yield* ShellControl;
    if (held === undefined || !shell.present) return;
    const recipes = yield* Recipes;
    const registry = yield* AccountRegistry;
    const fence = yield* FenceStore;
    const stores = yield* DeviceStores;
    const { installation, line, asks, turnedOn, settles, round, compiled, bridges } = held;
    const storing = yield* Semaphore.make(1);
    const unwritten = new Set<Unwritten>();
    const settling = yield* FiberMap.make<string>();
    const ran = new Map<CompiledRecipe, RegistryEntry>();
    const waiting = new Set<string>();
    const newer = new Map<string, string>();
    const accepted = new Map<string, string>();
    const reported = new Set<string>();
    const stopped = new Map<string, CatalogError>();
    let current: Registry | undefined;
    let isStored = true;
    let lastFailure: RegistryFailure | undefined;

    const runningNoted = () => {
      for (const site of held.copy.sites) {
        const integration = compiled(site.held.entry);
        if (Result.isSuccess(integration) && Option.contains(recipes.of(site.id), integration.success.recipe)) ran.set(integration.success.recipe, site.held.entry);
      }
    };
    runningNoted();

    const isOff = (entry: BridgeVersion) => current !== undefined && withdrawnBy(current, entry) !== undefined;

    const once = (text: string) => Effect.suspend(() => (reported.has(text) ? Effect.void : Effect.andThen(Effect.sync(() => reported.add(text)), Effect.logWarning(text))));

    const written = Effect.suspend(() => {
      const together = [...unwritten];
      unwritten.clear();
      const next = together.reduce((copy, { change }) => change(copy), held.copy);
      const isSame = next === held.copy && isStored;
      isStored = isSame;
      return Effect.flatMap(Effect.exit(isSame ? Effect.void : writeCopy(installation, next)), (exit) => {
        for (const each of together) each.exit = exit;
        if (Exit.isSuccess(exit)) {
          held.copy = next;
          isStored = true;
        }
        return exit;
      });
    });

    const stored = (change: Unwritten["change"]) =>
      Effect.suspend(() => {
        const own: Unwritten = { change };
        unwritten.add(own);
        return Effect.ensuring(
          storing.withPermit(Effect.uninterruptible(Effect.suspend(() => own.exit ?? written))),
          Effect.sync(() => unwritten.delete(own)),
        );
      });

    const roundOf = (count: number, checkedAt: number | undefined): RegistryRound => {
      const sites = sitesIn(held, recipes, isOff).map((site) => ({ ...site, needsNewerApp: waiting.has(site.integration) || held.copy.line > line }));
      const absent = (current?.recipes ?? []).flatMap((entry): ReadonlyArray<RegistrySite> => {
        const [needsNewerApp, switchedOff] = [waiting.has(entry.id), isOff(entry)];
        return siteOf(held.copy, entry.id) !== undefined || !(needsNewerApp || switchedOff) ? [] : [{ integration: entry.id, name: entry.name, needsNewerApp, switchedOff, ...looksOf(entry, compiled) }];
      });
      const failure = lastFailure ?? ([...stopped.values()].some(isUnwritten) ? "storage" : undefined);
      return { count, ...(checkedAt === undefined ? {} : { checkedAt }), ...(failure === undefined ? {} : { failure }), sites: [...sites, ...absent], stopped: new Map(stopped), newer: new Map(newer) };
    };

    const untilStored = (part: string, work: Effect.Effect<void, CatalogError>) =>
      work.pipe(
        Effect.tap(() => Effect.sync(() => stopped.delete(part))),
        Effect.tapError((error) => Effect.sync(() => stopped.set(part, error))),
        Effect.ensuring(SubscriptionRef.update(round, ({ count, checkedAt }) => roundOf(count, checkedAt))),
        Effect.retry(storeEvery),
        Effect.ignore,
      );

    const signInsOf = (integration: string) =>
      Effect.gen(function* () {
        const rows = (yield* registry.known).filter((row) => row.integration === integration && row.held?._tag !== "Erased");
        const identities = rows.length === 0 ? [] : yield* Effect.andThen(stores.resume, fence.use((store) => store.identities));
        return rows.map(({ account }): SavedSignIn & { readonly account: string } => {
          const identity = identities.find((saved) => saved.account === account);
          return { account, origins: identity?.bindings.map(({ origin }) => origin) ?? [], digests: identity?.probes ?? [] };
        });
      });

    const unmarked = unmarkedIn(registry);

    const mayReplace = ({ id, version }: RegistryEntry) =>
      accepted.get(id) === version
        ? Effect.succeed(true)
        : shell.updates.pipe(
            Effect.timeout(settleWithin),
            Effect.catch(() => Effect.as(once(`OwnMCP could not read whether it updates by itself, so version ${version} of ${id} waits.`), false)),
          );

    const deciding = (integration: string) =>
      Effect.gen(function* () {
        const own = ownOf(held, integration);
        if (own !== undefined) {
          yield* Effect.sync(() => (waiting.delete(integration), newer.delete(integration)));
          const before = recipes.of(integration);
          const { recipe } = own.integration;
          if (isBaseOff(held, integration, own.version) || Option.contains(before, recipe)) return nothing;
          const renewed = Option.exists(before, (former) => sharesChrome(former, recipe)) ? [] : (yield* registry.known).filter((row) => row.integration === integration && row.held?._tag !== "Erased");
          yield* unmarked(renewed);
          return { next: Option.some(own.integration), renewed } satisfies Decided;
        }
        if (current === undefined) return nothing;
        const { withdrawn } = current;
        const site = siteOf(held.copy, integration);
        const entry = current.recipes.find(({ id }) => id === integration);
        const [former, next] = [site && compiled(site.held.entry), entry && compiled(entry)];
        const recipeIn = (made: typeof next) => (made !== undefined && Result.isSuccess(made) ? made.success.recipe : undefined);
        const accounts = yield* signInsOf(integration);
        const question = { line, installed: site && { ...site.held, recipe: recipeIn(former) }, offered: entry && { entry, recipe: recipeIn(next) }, withdrawn, accounts };
        const careful = decide({ ...question, mayReplace: false });
        const decision = careful.waits && entry !== undefined && (yield* mayReplace(entry)) ? decide({ ...question, mayReplace: true }) : careful;
        if (next !== undefined && Result.isFailure(next)) yield* once(`The recipe of ${integration} in the registry is refused. ${next.failure}`);
        if (decision.ignored !== undefined) yield* once(`The registry names version ${entry?.version} of ${integration} with ${decision.ignored === "older" ? "a lower number" : "other bytes"} than the installed one, which stays.`);
        yield* Effect.sync(() => {
          if (decision.needsNewerApp) waiting.add(integration);
          else waiting.delete(integration);
          if (decision.waits && entry !== undefined) newer.set(integration, entry.version);
          else newer.delete(integration);
        });
        const isMissing = site !== undefined && isOn(held.copy, line, site) && !isOff(site.held.entry) && former !== undefined && Result.isSuccess(former) && !Option.contains(recipes.of(integration), former.success.recipe);
        if (decision.installs === undefined && isMissing) {
          ran.set(former.success.recipe, site.held.entry);
          return { next: Option.some(former.success), renewed: accounts } satisfies Decided;
        }
        const [chosen, bytes] = decision.installs === "offered" ? [next, entry] : decision.installs === "installed" ? [former, site?.held.entry] : [];
        if (chosen === undefined || bytes === undefined || Result.isFailure(chosen)) return nothing;
        const { recipe } = chosen.success;
        const before = recipeIn(former);
        const renews = before === undefined || !sharesChrome(before, recipe);
        if (renews) yield* unmarked(accounts);
        const tools = { ...site?.tools, ...Object.fromEntries(toolsOf(integration, recipe).map(({ name, effect }) => [name, effect])) };
        yield* stored((copy) => withSite(copy, line, { id: integration, name: recipe.document.name, tools, held: { line, withdrawn: isOff(bytes), entry: bytes } }));
        ran.set(recipe, bytes);
        return { next: Option.some(chosen.success), renewed: renews ? accounts : [] } satisfies Decided;
      });

    const off = Effect.suspend(() => {
      if (current === undefined) return Effect.void;
      runningNoted();
      const ownOff = held.own.recipes.flatMap(({ id }) => {
        const own = ownOf(held, id);
        const isRunning = (recipe: CompiledRecipe) => own?.integration.recipe === recipe && !isBaseOff(held, id, own.version);
        return Option.toArray(Option.filter(recipes.of(id), (recipe) => recipe.isPrivate === true && !isRunning(recipe)));
      });
      const withdrawn = [...ownOff, ...[...ran].flatMap(([recipe, entry]) => (isOff(entry) && !recipes.isWithdrawn(recipe) ? [recipe] : []))];
      const stops = bridges.versions.filter(isOff).map(({ id }) => id);
      const stopped = stops.filter((id) => !bridges.isStopped(id));
      const isBack = bridges.versions.some(({ id }) => bridges.isStopped(id) && !stops.includes(id));
      bridges.set(stops);
      return Effect.andThen(stopped.length + withdrawn.length > 0 ? changes.withdraw(withdrawn, stopped) : Effect.void, isBack ? recipes.announced : Effect.void);
    });

    const settled = (integration: string) => {
      const decided = Effect.gen(function* () {
        let renewed: Decided["renewed"] = [];
        yield* Effect.ensuring(
          changes.replace(
            integration,
            Effect.map(deciding(integration), (decision) => {
              renewed = decision.renewed;
              return Option.filter(decision.next, ({ recipe }) => {
                const entry = ran.get(recipe);
                return entry === undefined || !isOff(entry);
              });
            }),
          ),
          off,
        );
        yield* unmarked(renewed);
      });
      return untilStored(integration, Effect.tapError(decided, (error) => once(`The integration ${integration} could not be updated: ${error._tag}. OwnMCP tries it again.`)));
    };

    const settle = (integration: string, onlyIfMissing = false) => FiberMap.run(settling, integration, settled(integration), { onlyIfMissing });

    const switchedOff = (next: Registry) =>
      Effect.gen(function* () {
        const flagged = (copy: RecipeCopy): RecipeCopy => {
          const sites = copy.sites.map((site) => (site.held.withdrawn || withdrawnBy(next, site.held.entry) === undefined ? site : { ...site, held: { ...site.held, withdrawn: true } }));
          const kept = copy.line >= line && sites.every((site, at) => site === copy.sites[at]) ? copy : { ...copy, line: Math.max(copy.line, line), sites };
          return withRanges(kept, next);
        };
        const storage = yield* FiberMap.run(settling, "", untilStored("", stored(flagged)));
        yield* off;
        return storage;
      });

    const applied = (next: Registry, byPerson: boolean) =>
      Effect.gen(function* () {
        current = next;
        held.withdrawn = next.withdrawn;
        held.published = next.recipes;
        if (byPerson) for (const { id, version } of next.recipes) accepted.set(id, version);
        const storage = yield* switchedOff(next);
        const isRead = Bun.deepEquals(publishedFor(held, held.own.recipes), held.own.published);
        const reading = yield* FiberMap.run(settling, privateFile, isRead ? Effect.void : untilStored(privateFile, keptIn(held, Result.succeed)));
        const fibers = yield* Effect.forEach([...new Set([...held.copy.sites.map(({ id }) => id), ...next.recipes.map(({ id }) => id), ...held.own.recipes.map(({ id }) => id), ...waiting])], (integration) => settle(integration));
        yield* Effect.timeoutOption(Fiber.awaitAll([storage, reading, ...fibers]), settleWithin);
      });

    const read = (state: RegistryState, byPerson: boolean): Effect.Effect<RegistryFailure | undefined> =>
      Effect.gen(function* () {
        if (state.line !== line || held.copy.line > line) return "newerRegistry";
        if (state.file === undefined) return state.failure;
        const bytes = yield* decodedFile(state.file);
        if (Option.isNone(bytes)) return "unanswered";
        const decoded = validateRegistry(bytes.value);
        if (Result.isFailure(decoded)) {
          yield* once(`The registry cannot be read: ${decoded.failure.map(({ pointer, reason }) => `${pointer} ${reason}`).join(", ")}.`);
          return "invalid";
        }
        yield* applied(decoded.success, byPerson);
        return state.failure;
      });

    const ended = Effect.gen(function* () {
      let state = yield* shell.refreshRegistry;
      while (state.running) {
        yield* Effect.sleep(pollEvery);
        state = yield* shell.registry;
      }
      return state;
    }).pipe(Effect.timeoutOption(runWithin), Effect.orElseSucceed(() => Option.none<RegistryState>()));

    const refreshed = Effect.gen(function* () {
      held.started += 1;
      const { byPerson } = held;
      held.byPerson = false;
      let state = yield* ended;
      let failure: RegistryFailure | undefined = Option.isNone(state) ? "unanswered" : yield* read(state.value, byPerson);
      if (Option.isSome(state) && failure === "unanswered") {
        state = yield* Effect.option(shell.registry);
        failure = Option.isNone(state) ? "unanswered" : yield* read(state.value, byPerson);
      }
      lastFailure = failure;
      const checkedAt = Option.isSome(state) ? state.value.checkedAt : undefined;
      held.endedAt = yield* Clock.currentTimeMillis;
      yield* SubscriptionRef.update(round, ({ count }) => roundOf(count + 1, checkedAt));
      return failure;
    });

    yield* Effect.forkScoped(Stream.runForEach(registry.changes, () => Effect.suspend(() => Effect.forEach([...waiting, ...newer.keys()], (integration) => settle(integration, true), { discard: true }))));

    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Queue.take(turnedOn), Effect.suspend(() => Effect.forEach(held.copy.sites, ({ id }) => settle(id), { discard: true })))));

    yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.take(settles), (integration) => settle(integration))));

    return yield* Effect.forever(
      Effect.flatMap(refreshed, (failure) => Effect.raceFirst(Effect.sleep(failure === undefined ? checkEvery : failedEvery), Effect.orDie(Queue.take(asks)))),
    );
  }).pipe(Effect.asVoid);
