import { type CatalogError, pointerOf } from "@ownmcp.dev/contracts/errors";
import type { CurrentTool } from "@ownmcp.dev/core/grant";
import { type CompiledRecipe, mayChange } from "@ownmcp.dev/format/document";
import { type ChangingRequest, sharedWith } from "@ownmcp.dev/format/limits";
import { compareVersions, type RecipeVersion } from "@ownmcp.dev/format/registry";
import { Clock, Context, Effect, Fiber, Layer, Option, Queue, Result } from "effect";
import { AccountRegistry, type Integration, Recipes, toolsOf } from "./accounts.ts";
import { sharesChrome } from "./chrome-parts.ts";
import { InstalledBridges } from "./offered.ts";
import { FenceStore } from "./platform.ts";
import type { KeptVersion, PrivateKept, PrivateRecipe, PrivateVersion, SwitchedOff } from "./private-recipe-file.ts";
import { RecipeChanges } from "./recipe-changes.ts";
import { chosenOf, fittingIn, isBaseOff, keptIn, publicOf, publicToolsIn, RecipeRegistry, releasedIn, requestsIn, sharing, toolOf, unmarkedIn } from "./registry.ts";
import { needsNoSignIn } from "./sign-in-finding.ts";

export type PrivateTool = { readonly name: string; readonly description: string; readonly changes: boolean; readonly isOff: boolean; readonly isPublic: boolean };

export type PrivateState = { readonly integration: string; readonly name: string; readonly runs: "current" | "before" | "public" | "nothing" | "off"; readonly base?: RecipeVersion; readonly newer?: RecipeVersion; readonly unfit?: { readonly text: string; readonly released?: RecipeVersion }; readonly rests?: true; readonly releasedAt?: number; readonly tools: ReadonlyArray<PrivateTool> };

export type PrivateStates = { readonly file: "whole" | "damaged" | "unreadable"; readonly recipes: ReadonlyArray<PrivateState> };

export type Released = { readonly rests: boolean; readonly off: ReadonlyArray<string>; readonly lost?: true };

export type PrivateRecipes = {
  readonly release: (integration: string, version: PrivateVersion) => Effect.Effect<Released, CatalogError>;
  readonly withdraw: (integration: string) => Effect.Effect<void, CatalogError>;
  readonly use: (integration: string, version: "private" | "public") => Effect.Effect<void, CatalogError>;
  readonly turn: (integration: string, tool: string, isOn: boolean) => Effect.Effect<void, CatalogError>;
  readonly states: Effect.Effect<PrivateStates>;
};

type Decided = { readonly next: PrivateRecipe | undefined; readonly runs: Option.Option<Integration>; readonly made?: CompiledRecipe; readonly refused?: () => CatalogError | undefined; readonly switched?: () => ReadonlyArray<SwitchedOff> };

const isLost = (lost: PrivateKept["lost"], integration: string) => lost !== undefined && !lost.includes(integration);

const notSaved: CatalogError = { _tag: "NotSaved" };

const refusedAt = (path: string, text: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: [path] });

const otherSignIn = refusedAt("/recipe/auth/kind", "This version signs in in another way than the one before, and the accounts of this integration would lose their sign-in. Keep the way to sign in, or delete the accounts first.");

const windowOpen = refusedAt("/integration", "A sign-in of this integration is still open. Finish it or close its window, then try again.");

const unable: PrivateRecipes = { release: () => Effect.fail(notSaved), withdraw: () => Effect.fail(notSaved), use: () => Effect.fail(notSaved), turn: () => Effect.fail(notSaved), states: Effect.succeed({ file: "whole", recipes: [] }) };

export const PrivateRecipes = Context.Reference<PrivateRecipes>("ownmcp/engine/PrivateRecipes", { defaultValue: () => unable });

export const makePrivateRecipes = (changes: RecipeChanges["Service"]) =>
  Effect.gen(function* () {
    const { held } = yield* RecipeRegistry;
    if (held === undefined) return unable;
    const recipes = yield* Recipes;
    const registry = yield* AccountRegistry;
    const lifetime = yield* Effect.scope;
    const installed = yield* InstalledBridges;
    const fence = yield* FenceStore;
    const unmarked = unmarkedIn(registry);

    const stored = (integration: string, { next, refused, switched: switchedNow }: Decided) =>
      keptIn(held, (own) => {
        const refusal = refused?.();
        if (refusal !== undefined) return Result.fail(refusal);
        const switched = switchedNow?.();
        const others = own.recipes.filter(({ id }) => id !== integration);
        return Result.succeed({ ...own, recipes: next === undefined ? others : [...others, next], off: switched === undefined ? own.off : { ...own.off, [integration]: switched } });
      });

    const accountsOf = (integration: string) => Effect.map(registry.known, (rows) => rows.filter((row) => row.integration === integration && row.held?._tag !== "Erased"));

    const signInKept = (integration: string, former: PrivateRecipe | undefined, next: ReadonlyArray<CompiledRecipe>) =>
      Effect.gen(function* () {
        const chosen = former && chosenOf(held, former)?.integration.recipe;
        const before = Option.getOrUndefined(recipes.of(integration)) ?? chosen ?? Option.getOrUndefined(Option.map(publicOf(held, integration), ({ recipe }) => recipe));
        const accounts = yield* accountsOf(integration);
        const identities = accounts.length === 0 ? [] : yield* Effect.orElseSucceed(fence.use((stored) => stored.identities), () => []);
        const isOpen = (account: string) => {
          const identity = identities.find((saved) => saved.account === account);
          if (identity === undefined || identity.bindings.length + identity.probes.length === 0) return before && needsNoSignIn(before);
          return identity.bindings.length === 0;
        };
        const loses = (wasOpen: boolean | undefined) => wasOpen !== undefined && next.some((recipe) => needsNoSignIn(recipe) !== wasOpen);
        if (accounts.some(({ account }) => loses(isOpen(account)))) return yield* Effect.fail(otherSignIn);
      });

    const joined = (...lists: ReadonlyArray<ReadonlyArray<ChangingRequest>>) => [...new Map(lists.flat().map((request) => [JSON.stringify(request), request])).values()];

    const switchedOff = (integration: string, former: PrivateRecipe | undefined, recipe: CompiledRecipe): ReadonlyArray<SwitchedOff> => {
      const { off, lost } = held.own;
      const known = (off[integration] ?? []).map(({ tool, requests }) => ({ tool, requests: joined(requests, requestsIn(recipe, tool)) }));
      const isUnsure = ({ name, effect }: CurrentTool) => effect === "write" && former?.tools[name] !== "write" && !known.some(({ tool }) => tool === name);
      const kept = [...known, ...(isLost(lost, integration) ? toolsOf(integration, recipe).filter(isUnsure).map(({ name }) => ({ tool: name, requests: requestsIn(recipe, name) })) : [])];
      const earlier = [former && chosenOf(held, former)?.integration.recipe, Option.getOrUndefined(publicOf(held, integration))?.recipe].filter((known) => known !== undefined);
      return [...kept, ...sharing(kept, recipe, earlier)];
    };

    const takenIn = (integration: string, { document }: CompiledRecipe): CatalogError | undefined => {
      if (installed.has(integration) || held.bridges.versions.some(({ id }) => id === integration)) return refusedAt("/integration", "OwnMCP has an integration of its own with this id. Give this one another id.");
      const ids = new Set([...held.copy.sites, ...held.published, ...held.own.published.map(({ entry }) => entry)].map(({ id }) => id));
      const released = publicToolsIn(held, integration);
      const holders = [
        ...[...ids].map((id) => [id, publicToolsIn(held, id)] as const),
        ...[...installed].map(([id, { tools }]) => [id, tools.map(({ name }) => name)] as const),
        ...held.own.recipes.map(({ id, current, before }) => [id, [current, ...(before === undefined ? [] : [before])].flatMap((version) => Result.match(held.compiled({ id, ...version, isPrivate: true }), { onFailure: () => [], onSuccess: ({ recipe }) => Object.keys(recipe.document.tools) }))] as const),
      ];
      for (const name of Object.keys(document.tools).filter((tool) => !released.includes(tool))) {
        const holder = holders.find(([id, tools]) => id !== integration && tools.includes(name));
        if (holder !== undefined) return refusedAt(pointerOf(["recipe", "tools", name]), `The integration ${holder[0]} has a tool named ${name}. Give this one another name.`);
      }
      return undefined;
    };

    const baseOff = (integration: string, { base, ...version }: PrivateVersion) =>
      base === undefined || !isBaseOff(held, integration, { base, ...version }) ? undefined : refusedAt("/version", `The public version ${base.version}, which this one started from, was withdrawn. Start again from a public version that runs.`);

    const swapped = (integration: string, decide: (former: PrivateRecipe | undefined) => Result.Result<Decided, CatalogError>) => {
      const work = Effect.gen(function* () {
        let renewed: ReadonlyArray<{ readonly account: string }> = [];
        let gone: ReadonlyArray<CompiledRecipe> = [];
        yield* changes.replace(
          integration,
          Effect.gen(function* () {
            const former = held.own.recipes.find(({ id }) => id === integration);
            const decided = yield* Effect.fromResult(decide(former));
            const { runs, made } = decided;
            yield* signInKept(integration, former, [...Option.toArray(runs).map(({ recipe }) => recipe), ...(made === undefined ? [] : [made])]);
            const before = recipes.of(integration);
            if (!Option.exists(runs, ({ recipe }) => Option.exists(before, (former) => sharesChrome(former, recipe)))) renewed = yield* accountsOf(integration);
            yield* unmarked(renewed);
            yield* stored(integration, decided);
            if (Option.isNone(runs)) gone = Option.toArray(before);
            return runs;
          }),
          Effect.fail(windowOpen),
        );
        if (gone.length > 0) yield* changes.withdraw(gone);
        yield* unmarked(renewed);
        yield* Queue.offer(held.settles, integration);
      });
      return Effect.flatMap(Effect.forkIn(work, lifetime), Fiber.join);
    };

    const runsOf = (recipe: PrivateRecipe) => {
      const choice = recipe.rests === true ? undefined : chosenOf(held, recipe);
      if (choice === undefined) return publicOf(held, recipe.id);
      return isBaseOff(held, recipe.id, choice.version) ? Option.none() : Option.some(choice.integration);
    };

    const startedFrom = (integration: string, version: PrivateVersion, former: PrivateRecipe | undefined, { document }: CompiledRecipe): PrivateVersion & Pick<KeptVersion, "shared"> => {
      const newest = releasedIn(held, integration);
      if (newest === undefined || Result.isFailure(newest.made)) return version;
      const base = version.base ?? former?.current.base ?? { version: newest.entry.version, digest: new Bun.CryptoHasher("sha256").update(newest.entry.recipe).digest("hex") };
      return { ...version, base, shared: sharedWith(document, newest.made.success.recipe.document) };
    };

    const noPrivate = Result.fail(refusedAt("/integration", "This integration has no private version."));

    const release: PrivateRecipes["release"] = (integration, { recipe, logo, sameId, base }) => {
      const given: PrivateVersion = { recipe, logo, sameId, ...(base === undefined ? {} : { base }) };
      const saved = Effect.flatMap(Clock.currentTimeMillis, (releasedAt) =>
        swapped(integration, (former) =>
          Result.flatMap(Result.mapError(fittingIn(held, integration, given), ({ at, text }) => refusedAt(pointerOf(at), text)), (made) => {
            const version = startedFrom(integration, given, former, made.recipe);
            const refused = baseOff(integration, version) ?? takenIn(integration, made.recipe);
            if (refused !== undefined) return Result.fail(refused);
            const ran = former && chosenOf(held, former)?.version;
            const isSame = ran !== undefined && Bun.deepEquals({ ...version, releasedAt: ran.releasedAt }, ran);
            const before = ran === undefined || isSame ? former?.before : ran;
            const tools = { ...former?.tools, ...Object.fromEntries(toolsOf(integration, made.recipe).map(({ name, effect }) => [name, effect])) };
            const next: PrivateRecipe = { id: made.recipe.document.id, name: made.recipe.document.name, tools, current: isSame ? ran : { ...version, releasedAt }, ...(before === undefined ? {} : { before }), ...(former?.rests === true ? { rests: true } : {}) };
            return Result.succeed({ next, runs: runsOf(next), made: made.recipe, refused: () => takenIn(integration, made.recipe), switched: () => switchedOff(integration, former, made.recipe) });
          }),
        ),
      );
      return Effect.map(saved, () => ({ rests: held.own.recipes.some(({ id, rests }) => id === integration && rests === true), off: (held.own.off[integration] ?? []).map(({ tool }) => tool), ...(isLost(held.own.lost, integration) ? { lost: true as const } : {}) }));
    };

    const withdraw: PrivateRecipes["withdraw"] = (integration) =>
      swapped(integration, (former) => {
        if (former === undefined) return noPrivate;
        const { before, ...rest } = former;
        const next = before === undefined || chosenOf(held, former)?.runs !== "current" ? undefined : { ...rest, current: before };
        const back = next && chosenOf(held, next);
        if (next === undefined || back === undefined || isBaseOff(held, integration, next.current)) return Result.succeed({ next: undefined, runs: publicOf(held, integration) });
        return Result.succeed({ next, runs: runsOf(next), switched: () => switchedOff(integration, former, back.integration.recipe) });
      });

    const use: PrivateRecipes["use"] = (integration, version) =>
      swapped(integration, (former) => {
        if (former === undefined) return noPrivate;
        const { rests: _, ...own } = former;
        const fitting = fittingIn(held, integration, own.current);
        if (version === "private" && chosenOf(held, own) === undefined && Result.isFailure(fitting)) return Result.fail(refusedAt("/version", fitting.failure.text));
        const refused = version === "private" ? baseOff(integration, chosenOf(held, own)?.version ?? own.current) : undefined;
        if (refused !== undefined) return Result.fail(refused);
        const next: PrivateRecipe = version === "public" ? { ...own, rests: true } : own;
        return Result.succeed({ next, runs: runsOf(next) });
      });

    const turn: PrivateRecipes["turn"] = (integration, tool, isOn) =>
      changes.offer(
        integration,
        keptIn(held, (own) => {
          const recipe = own.recipes.find(({ id }) => id === integration);
          if (recipe?.tools[tool] === undefined) return Result.fail(refusedAt("/tool", "This integration has no private tool with this name."));
          const others = (own.off[integration] ?? []).filter((off) => off.tool !== tool);
          const [current, before] = [recipe.current, recipe.before].map((version) => version && Result.getOrUndefined(held.compiled({ id: integration, ...version, isPrivate: true }))?.recipe);
          const switched = [...others, { tool, requests: joined(requestsIn(current, tool), requestsIn(before, tool)) }];
          const off = isOn ? others : [...switched, ...(before === undefined ? [] : sharing(switched, before, current === undefined ? [] : [current]).filter((shared) => toolOf(current, shared.tool) === undefined))];
          const lost = isLost(own.lost, integration) ? { lost: [...(own.lost ?? []), integration] } : {};
          return Result.succeed({ ...own, ...lost, off: { ...own.off, [integration]: off } });
        }),
      );

    const toolsIn = (recipe: CompiledRecipe) => {
      const { id, tools } = recipe.document;
      const made = releasedIn(held, id)?.made;
      const released = made !== undefined && Result.isSuccess(made) ? made.success.recipe.document.tools : {};
      return Object.entries(tools).map(([name, tool]): PrivateTool => ({ name, description: tool.description, changes: mayChange(recipe, tool), isOff: held.own.off[id]?.some(({ tool }) => tool === name) === true, isPublic: Object.hasOwn(released, name) }));
    };

    const stateOf = (recipe: PrivateRecipe): PrivateState => {
      const { id, name } = recipe;
      const choice = chosenOf(held, recipe);
      const newest = releasedIn(held, id)?.entry.version;
      const fitting = fittingIn(held, id, recipe.current);
      const unfit = Result.isSuccess(fitting) ? {} : { unfit: { text: fitting.failure.text, ...(fitting.failure.released === undefined ? {} : { released: fitting.failure.released }) } };
      const shown = { integration: id, name, ...unfit, tools: choice === undefined ? [] : toolsIn(choice.integration.recipe), ...(choice === undefined ? {} : { releasedAt: choice.version.releasedAt }), ...(recipe.rests === true ? { rests: true as const } : {}) };
      if (choice === undefined || recipe.rests === true) return { ...shown, runs: Option.isSome(recipes.of(id)) ? "public" : "nothing" };
      const { base } = choice.version;
      const isNewer = newest !== undefined && (base === undefined || compareVersions(newest, base.version) > 0);
      return { ...shown, runs: isBaseOff(held, id, choice.version) ? "off" : choice.runs, ...(base === undefined ? {} : { base: base.version }), ...(isNewer ? { newer: newest } : {}) };
    };

    return { release, withdraw, use, turn, states: Effect.sync(() => ({ file: held.own.state, recipes: held.own.recipes.map(stateOf) })) } satisfies PrivateRecipes;
  });

export const layerPrivateRecipes = Layer.effect(PrivateRecipes)(Effect.flatMap(RecipeChanges, makePrivateRecipes));
