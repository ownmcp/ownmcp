import { createHash } from "node:crypto";
import type { IntegrationAction, IntegrationList } from "@ownmcp.dev/contracts/grant";
import { type Binding, type Dispatcher, makeSession } from "@ownmcp.dev/core/dispatcher";
import type { CurrentTool } from "@ownmcp.dev/core/grant";
import type { ReadOperation } from "@ownmcp.dev/core/kernel";
import { said } from "@ownmcp.dev/core/log";
import type { ExecutorLease } from "@ownmcp.dev/core/executor";
import { type CompiledTools, compileRecipe } from "@ownmcp.dev/core/recipe";
import type { ToolDefinition } from "@ownmcp.dev/core/tool";
import { type CompiledRecipe, mayChange } from "@ownmcp.dev/format/document";
import { summarize, type ToolSummary } from "@ownmcp.dev/format/summary";
import { Context, Effect, Option, Order, Result } from "effect";
import type { AccountSource, Enrolled, Recipes } from "./accounts.ts";
import type { AccountLease } from "./dispatch.ts";
import type { RecipeLimits } from "./settings.ts";
import { type RefusedView, viewsOf, withView } from "./views.ts";

export type WriteAt = { readonly tool: string; readonly account: string; readonly attempt: string };

export type ProviderDispatcher = Dispatcher & { readonly lookUp: (tool: string, lookup: ReadOperation) => ReturnType<Dispatcher["dispatch"]> };

export type DispatcherFor = (provider: Provider, enrolled: Enrolled) => Effect.Effect<ProviderDispatcher>;

type Opened = ReturnType<typeof makeSession>;

export type Provider = {
  readonly id: string;
  readonly name: string;
  readonly logo: string;
  readonly auth: IntegrationList["integrations"][number]["auth"];
  readonly limits: RecipeLimits;
  readonly tools: ReadonlyArray<CurrentTool>;
  readonly offer: (device: string) => Result.Result<ReadonlyArray<ToolDefinition>, string>;
  readonly lookup?: (write: WriteAt) => ReadOperation | undefined;
  readonly session: (device: string, ...opened: Parameters<typeof makeSession>) => Effect.Effect<DispatcherFor, Effect.Error<Opened>, Effect.Services<Opened>>;
  readonly leaseOf: (browser: Pick<AccountLease["Service"], "leaseOf">, account: string) => ExecutorLease["Service"];
  readonly withView: (definition: ToolDefinition) => ToolDefinition;
  readonly refusedViews: () => ReadonlyArray<RefusedView>;
  readonly actions: Effect.Effect<ReadonlyArray<IntegrationAction>>;
};

export const toolsOf = (integration: string, recipe: CompiledRecipe): ReadonlyArray<CurrentTool> =>
  Object.entries(recipe.document.tools).map(([name, tool]) => ({ name, effect: mayChange(recipe, tool) ? "write" : "read", integration }));

export const generationOf = ({ document }: CompiledRecipe) => createHash("sha256").update(JSON.stringify(document)).digest().readUIntBE(0, 6);

const compiled = (recipe: CompiledRecipe, account: string, device: string, subject: string | undefined) =>
  Result.match(compileRecipe(recipe, { account, device, generation: generationOf(recipe), subject }), {
    onSuccess: Effect.succeed,
    onFailure: (failure) => Effect.die(said`The recipe does not compile`.because({ _tag: failure._tag })),
  });

type ToolBindings = { readonly [tool: string]: Binding };

const boundFor = (enrolled: Enrolled, recipe: CompiledRecipe, device: string) =>
  Effect.gen(function* () {
    const subjectOf = (origin: string) => enrolled.bindings.find((binding) => binding.origin === origin)?.subject;
    const subjects = [...new Set([...recipe.origins.keys()].map(subjectOf))];
    const bySubject = new Map<string | undefined, CompiledTools>();
    for (const subject of subjects) bySubject.set(subject, yield* compiled(recipe, enrolled.account, device, subject));
    const [first] = bySubject.values();
    if (first === undefined) return yield* Effect.die(new Error(`The recipe of ${recipe.document.id} declares no origin.`));
    const bindings: { [tool: string]: Binding } = {};
    for (const [tool, binding] of Object.entries(first.bindings)) bindings[tool] = bySubject.get(subjectOf(binding.origin))?.bindings[tool] ?? binding;
    return bindings;
  });

const recipeBehind = new WeakMap<Provider, CompiledRecipe>();

export const recipeOf = (provider: Provider) => recipeBehind.get(provider);

const lookUp: ProviderDispatcher["lookUp"] = (tool) => Effect.die(new Error(`A recipe looks up no write of ${tool}.`));

const recipeSession: Provider["session"] = (device, ...opened) =>
  Effect.map(makeSession(...opened), (dispatcherOf) => {
    const kept = new WeakMap<Provider, { readonly signedIn: string; readonly bindings: ToolBindings }>();
    return (provider, enrolled) =>
      Effect.gen(function* () {
        const recipe = recipeBehind.get(provider);
        if (recipe === undefined) return yield* Effect.die(new Error(`The session of ${enrolled.account} runs recipes, and ${provider.id} is none.`));
        const signedIn = JSON.stringify(enrolled.bindings);
        const known = kept.get(provider);
        if (known?.signedIn === signedIn) return { ...dispatcherOf<never>(known.bindings), lookUp };
        const bindings = yield* boundFor(enrolled, recipe, device);
        kept.set(provider, { signedIn, bindings });
        return { ...dispatcherOf<never>(bindings), lookUp };
      });
  });

const actionOf = ({ tool, effect, origins, group, entities }: ToolSummary): IntegrationAction => ({
  name: tool,
  effect,
  origins: origins.toSorted(Order.String),
  ...(group === undefined ? {} : { group }),
  entities,
});

export const recipeProvider = (id: string, recipe: CompiledRecipe, logo: string): Provider => {
  const { name, auth, limits } = recipe.document;
  const provider: Provider = {
    id,
    name,
    logo,
    auth: auth.kind,
    limits,
    tools: toolsOf(id, recipe),
    offer: (device) => Result.mapBoth(compileRecipe(recipe, { account: "", device, generation: 0, subject: undefined }), { onSuccess: ({ definitions }) => definitions, onFailure: ({ _tag }) => `does not compile: ${_tag}` }),
    session: recipeSession,
    leaseOf: (browser, account) => browser.leaseOf(account),
    withView: withView(recipe),
    refusedViews: () => viewsOf(recipe).refused,
    actions: Effect.suspend(() =>
      Result.match(summarize(recipe), {
        onSuccess: (summaries) => Effect.succeed(summaries.map(actionOf)),
        onFailure: ({ _tag }) => Effect.die(said`The recipe does not summarize`.because({ _tag })),
      }),
    ),
  };
  recipeBehind.set(provider, recipe);
  return provider;
};

const providers = new WeakMap<CompiledRecipe, Map<string, Provider>>();

export const providerIn = (recipes: Pick<Recipes["Service"], "of" | "logoOf">, integration: string) =>
  Option.map(Option.all({ recipe: recipes.of(integration), logo: recipes.logoOf(integration) }), ({ recipe, logo }) => {
    const byIntegration = providers.get(recipe) ?? new Map<string, Provider>();
    providers.set(recipe, byIntegration);
    const provider = byIntegration.get(integration) ?? recipeProvider(integration, recipe, logo);
    byIntegration.set(integration, provider);
    return provider;
  });

export const InstalledBridges = Context.Reference<ReadonlyMap<string, Provider>>("ownmcp/engine/InstalledBridges", { defaultValue: () => new Map() });

export const installedIn = (recipes: Pick<Recipes["Service"], "of" | "logoOf">, bridges: ReadonlyMap<string, Provider>) => (integration: string) =>
  Option.orElse(providerIn(recipes, integration), () => Option.fromUndefinedOr(bridges.get(integration)));

export type Taken = { readonly tool: string; readonly holder: string };

export type Offer = { readonly provider: Provider; readonly tools: ReturnType<Provider["offer"]>; readonly taken: ReadonlyArray<Taken>; readonly isWithdrawn: () => boolean };

export class Offered extends Context.Service<Offered, { readonly current: Effect.Effect<ReadonlyArray<Offer>>; readonly holderOf: (tool: string) => string | undefined; readonly isUsable: (provider: Provider) => boolean; readonly compiles: (provider: Provider) => boolean }>()("ownmcp/engine/Offered") {}

export const makeOffered = (source: AccountSource["Service"], recipes: Recipes["Service"], bridges: ReadonlyMap<string, Provider>): Offered["Service"] => {
  const installed = installedIn(recipes, bridges);
  const holders = new Map<string, string>();
  const known = new WeakMap<Provider, Offer["tools"]>();
  const offeredBy = (provider: Provider) => {
    const offer = known.get(provider) ?? provider.offer(source.device);
    known.set(provider, offer);
    return offer;
  };
  const isOn = (provider: Provider, tool: string) => !recipes.isOff(provider.id, tool);
  const isPrivate = (integration: string) => Option.exists(recipes.of(integration), (recipe) => recipe.isPrivate === true);
  const takenFrom = (provider: Provider) =>
    provider.tools.filter(({ name }) => isOn(provider, name)).flatMap(({ name: tool }): ReadonlyArray<Taken> => {
      const holder = holders.get(tool) ?? provider.id;
      return holder === provider.id || (isPrivate(holder) && !isPrivate(provider.id)) ? [] : [{ tool, holder }];
    });
  const checked = (provider: Provider) => {
    const taken = takenFrom(provider);
    return { taken, tools: Result.map(offeredBy(provider), (definitions) => definitions.filter(({ name }) => isOn(provider, name) && !taken.some(({ tool }) => tool === name))) };
  };
  const offerOf = (integration: string) =>
    Option.map(installed(integration), (provider): Offer => {
      const { tools, taken } = checked(provider);
      if (Result.isSuccess(tools)) for (const { name } of tools.success) holders.set(name, provider.id);
      const recipe = recipeBehind.get(provider);
      return { provider, tools, taken, isWithdrawn: () => recipe !== undefined && recipes.isWithdrawn(recipe) };
    });
  return {
    current: Effect.map(source.current, (enrolled) => [...new Set(enrolled.map(({ integration }) => integration))].toSorted((one, other) => Number(isPrivate(one)) - Number(isPrivate(other))).flatMap((integration) => Option.toArray(offerOf(integration)))),
    holderOf: (tool) => holders.get(tool),
    isUsable: (provider) => Result.match(checked(provider).tools, { onFailure: () => false, onSuccess: ({ length }) => length > 0 }),
    compiles: (provider) => Result.isSuccess(offeredBy(provider)),
  };
};
