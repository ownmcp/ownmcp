import { type CatalogError, pointerOf } from "@ownmcp.dev/contracts/errors";
import { type CompiledRecipe, mayChange } from "@ownmcp.dev/format/document";
import { limitsAbove } from "@ownmcp.dev/format/limits";
import { compareVersions, type RecipeVersion } from "@ownmcp.dev/format/registry";
import { Clock, Context, Effect, Fiber, Layer, Option, Queue, Result, Semaphore } from "effect";
import { AccountRegistry, type Integration, Recipes, toolsOf } from "./accounts.ts";
import { sharesChrome } from "./chrome-parts.ts";
import { type PrivateKept, type PrivateRecipe, type PrivateVersion, writePrivate } from "./private-recipe-file.ts";
import { RecipeChanges } from "./recipe-changes.ts";
import { chosenOf, installedOf, isBaseOff, publicOf, RecipeRegistry, unmarkedIn } from "./registry.ts";

export type PrivateTool = { readonly name: string; readonly description: string; readonly changes: boolean; readonly isOff: boolean; readonly isPublic: boolean };

export type PrivateState = { readonly integration: string; readonly name: string; readonly runs: "current" | "before" | "public" | "nothing" | "off"; readonly base?: RecipeVersion; readonly newer?: RecipeVersion; readonly rests?: true; readonly releasedAt?: number; readonly tools: ReadonlyArray<PrivateTool> };

export type PrivateStates = { readonly file: "whole" | "damaged" | "unreadable"; readonly recipes: ReadonlyArray<PrivateState> };

export type Released = { readonly rests: boolean; readonly off: ReadonlyArray<string> };

export type PrivateRecipes = {
  readonly release: (integration: string, version: PrivateVersion) => Effect.Effect<Released, CatalogError>;
  readonly withdraw: (integration: string) => Effect.Effect<void, CatalogError>;
  readonly use: (integration: string, version: "private" | "public") => Effect.Effect<void, CatalogError>;
  readonly turn: (integration: string, tool: string, isOn: boolean) => Effect.Effect<void, CatalogError>;
  readonly states: Effect.Effect<PrivateStates>;
};

const notSaved: CatalogError = { _tag: "NotSaved" };

const refusedAt = (path: string, text: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: [path] });

const unable: PrivateRecipes = { release: () => Effect.fail(notSaved), withdraw: () => Effect.fail(notSaved), use: () => Effect.fail(notSaved), turn: () => Effect.fail(notSaved), states: Effect.succeed({ file: "whole", recipes: [] }) };

export const PrivateRecipes = Context.Reference<PrivateRecipes>("ownmcp/engine/PrivateRecipes", { defaultValue: () => unable });

export const makePrivateRecipes = (changes: RecipeChanges["Service"]) =>
  Effect.gen(function* () {
    const { held } = yield* RecipeRegistry;
    if (held === undefined) return unable;
    const recipes = yield* Recipes;
    const registry = yield* AccountRegistry;
    const lifetime = yield* Effect.scope;
    const storing = yield* Semaphore.make(1);
    const unmarked = unmarkedIn(registry);

    const kept = (change: (own: PrivateKept) => Result.Result<PrivateKept, CatalogError>) =>
      storing.withPermit(
        Effect.suspend(() => {
          const { state, recipes, off } = held.own;
          if (state === "unreadable") return Effect.fail(notSaved);
          return Effect.flatMap(Effect.fromResult(change({ recipes, off })), (own) => Effect.uninterruptible(Effect.andThen(writePrivate(held.installation, own), Effect.sync(() => void (held.own = { ...own, state: "whole" })))));
        }),
      );

    const stored = (integration: string, next: PrivateRecipe | undefined) =>
      kept(({ recipes, off }) => {
        const others = recipes.filter(({ id }) => id !== integration);
        return Result.succeed({ recipes: next === undefined ? others : [...others, next], off });
      });

    const swapped = (integration: string, decide: (former: PrivateRecipe | undefined) => Result.Result<{ readonly next: PrivateRecipe | undefined; readonly runs: Option.Option<Integration> }, CatalogError>) => {
      const work = Effect.gen(function* () {
        let renewed: ReadonlyArray<{ readonly account: string }> = [];
        let gone: ReadonlyArray<CompiledRecipe> = [];
        yield* changes.replace(
          integration,
          Effect.gen(function* () {
            const { next, runs } = yield* Effect.fromResult(decide(held.own.recipes.find(({ id }) => id === integration)));
            const before = recipes.of(integration);
            if (!Option.exists(runs, ({ recipe }) => Option.exists(before, (former) => sharesChrome(former, recipe)))) renewed = (yield* registry.known).filter((row) => row.integration === integration && row.held?._tag !== "Erased");
            yield* unmarked(renewed);
            yield* stored(integration, next);
            if (Option.isNone(runs)) gone = Option.toArray(before);
            return runs;
          }),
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

    const noPrivate = Result.fail(refusedAt("/integration", "This integration has no private version."));

    const admitted = (integration: string, version: PrivateVersion) =>
      Result.flatMap(Result.mapError(held.compiled({ id: integration, ...version, isPrivate: true }), (reason) => refusedAt("/recipe", reason)), (made) => {
        const [above] = limitsAbove(made.recipe.document.limits, Option.getOrUndefined(installedOf(held, integration))?.recipe.document.limits);
        return above === undefined ? Result.succeed(made) : Result.fail(refusedAt(pointerOf(["recipe", "limits", ...above]), "This limit allows more than the public version, or than a new integration gets. Lower it."));
      });

    const release: PrivateRecipes["release"] = (integration, version) => {
      const saved = Effect.flatMap(Clock.currentTimeMillis, (releasedAt) =>
        swapped(integration, (former) =>
          Result.map(admitted(integration, version), (made) => {
            const ran = former && chosenOf(held, former)?.version;
            const isSame = ran !== undefined && Bun.deepEquals({ ...version, releasedAt: ran.releasedAt }, ran);
            const before = ran === undefined || isSame ? former?.before : ran;
            const tools = { ...former?.tools, ...Object.fromEntries(toolsOf(integration, made.recipe).map(({ name, effect }) => [name, effect])) };
            const next: PrivateRecipe = { id: made.recipe.document.id, name: made.recipe.document.name, tools, current: isSame ? ran : { ...version, releasedAt }, ...(before === undefined ? {} : { before }), ...(former?.rests === true ? { rests: true } : {}) };
            return { next, runs: runsOf(next) };
          }),
        ),
      );
      return Effect.map(saved, () => ({ rests: held.own.recipes.some(({ id, rests }) => id === integration && rests === true), off: held.own.off[integration] ?? [] }));
    };

    const withdraw: PrivateRecipes["withdraw"] = (integration) =>
      swapped(integration, (former) => {
        if (former === undefined) return noPrivate;
        const { before, ...rest } = former;
        const next = before === undefined || chosenOf(held, former)?.runs !== "current" ? undefined : { ...rest, current: before };
        if (next === undefined || chosenOf(held, next) === undefined) return Result.succeed({ next: undefined, runs: publicOf(held, integration) });
        return Result.succeed({ next, runs: runsOf(next) });
      });

    const use: PrivateRecipes["use"] = (integration, version) =>
      swapped(integration, (former) => {
        if (former === undefined) return noPrivate;
        const { rests: _, ...own } = former;
        const next: PrivateRecipe = version === "public" ? { ...own, rests: true } : own;
        return Result.succeed({ next, runs: runsOf(next) });
      });

    const turn: PrivateRecipes["turn"] = (integration, tool, isOn) =>
      changes.offer(
        integration,
        kept(({ recipes, off }) => {
          if (recipes.find(({ id }) => id === integration)?.tools[tool] === undefined) return Result.fail(refusedAt("/tool", "This integration has no private tool with this name."));
          const others = (off[integration] ?? []).filter((name) => name !== tool);
          return Result.succeed({ recipes, off: { ...off, [integration]: isOn ? others : [...others, tool] } });
        }),
      );

    const toolsIn = (recipe: CompiledRecipe) => {
      const { id, tools } = recipe.document;
      const released = Option.getOrUndefined(installedOf(held, id))?.recipe.document.tools ?? {};
      return Object.entries(tools).map(([name, tool]): PrivateTool => ({ name, description: tool.description, changes: mayChange(recipe, tool), isOff: held.own.off[id]?.includes(name) === true, isPublic: Object.hasOwn(released, name) }));
    };

    const stateOf = (recipe: PrivateRecipe): PrivateState => {
      const { id, name } = recipe;
      const choice = chosenOf(held, recipe);
      const shown = { integration: id, name, tools: choice === undefined ? [] : toolsIn(choice.integration.recipe), ...(choice === undefined ? {} : { releasedAt: choice.version.releasedAt }), ...(recipe.rests === true ? { rests: true as const } : {}) };
      if (choice === undefined || recipe.rests === true) return { ...shown, runs: Option.isSome(recipes.of(id)) ? "public" : "nothing" };
      const { base } = choice.version;
      const newer = base && held.published.find((entry) => entry.id === id && compareVersions(entry.version, base.version) > 0);
      return { ...shown, runs: isBaseOff(held, id, choice.version) ? "off" : choice.runs, ...(base === undefined ? {} : { base: base.version }), ...(newer === undefined ? {} : { newer: newer.version }) };
    };

    return { release, withdraw, use, turn, states: Effect.sync(() => ({ file: held.own.state, recipes: held.own.recipes.map(stateOf) })) } satisfies PrivateRecipes;
  });

export const layerPrivateRecipes = Layer.effect(PrivateRecipes)(Effect.flatMap(RecipeChanges, makePrivateRecipes));
