import type { CatalogError } from "@ownmcp/contracts/errors";
import type { AccountState } from "@ownmcp/contracts/grant";
import type { CurrentTool, Resource } from "@ownmcp/core/grant";
import type { CompiledRecipe } from "@ownmcp/format/document";
import { Context, Effect, Layer, Option, Stream } from "effect";
import { Accounts, PlatformTools } from "./admission.ts";

export type Binding = { readonly origin: string; readonly subject: string | undefined };

export type Enrolled = { readonly account: string; readonly integration: string; readonly paused: boolean; readonly bindings: ReadonlyArray<Binding> };

export type Known = { readonly account: string; readonly integration: string; readonly number: number; readonly placement: string; readonly state: AccountState };

export class AccountSource extends Context.Service<
  AccountSource,
  {
    readonly device: string;
    readonly known: Effect.Effect<ReadonlyArray<Known>, CatalogError>;
    readonly current: Effect.Effect<ReadonlyArray<Enrolled>>;
    readonly changes: Stream.Stream<ReadonlyArray<Enrolled>>;
  }
>()("ownmcp/engine/AccountSource") {}

export class Recipes extends Context.Service<
  Recipes,
  { readonly of: (integration: string) => Option.Option<CompiledRecipe>; readonly logoOf: (integration: string) => Option.Option<string> }
>()("ownmcp/engine/Recipes") {}

export type Integration = { readonly recipe: CompiledRecipe; readonly logo: string };

export type Installed = { readonly known: AccountSource["Service"]["known"]; readonly integrationOf: (integration: string) => Option.Option<Integration> };

export const Installed = Context.Reference<Installed>("ownmcp/engine/Installed", { defaultValue: () => ({ known: Effect.succeed([]), integrationOf: () => Option.none() }) });

export const layerNoRecipes = Layer.succeed(Recipes)({ of: () => Option.none(), logoOf: () => Option.none() });

export const layerNoSource: Layer.Layer<AccountSource | Recipes> = Layer.merge(
  Layer.succeed(AccountSource)({ device: "", known: Effect.succeed([]), current: Effect.succeed([]), changes: Stream.make([]) }),
  layerNoRecipes,
);

export const integrationsOf = (enrolled: ReadonlyArray<Enrolled>) => [...new Set(enrolled.map(({ integration }) => integration))];

const toolsOf = (integration: string, recipe: CompiledRecipe): ReadonlyArray<CurrentTool> =>
  Object.entries(recipe.document.tools).map(([name, tool]) => ({ name, effect: tool.task.kind === "tokenThenWrite" ? "write" : "read", integration }));

export const layerAccounts: Layer.Layer<Accounts | PlatformTools, never, AccountSource | Recipes> = Layer.effectContext(
  Effect.gen(function* () {
    const source = yield* AccountSource;
    const recipes = yield* Recipes;
    const resourcesOf = (enrolled: ReadonlyArray<Enrolled>): ReadonlyArray<Resource> => enrolled.map(({ account, integration }) => ({ kind: "account", account, integration }));
    const accounts: Accounts["Service"] = { current: Effect.map(source.current, resourcesOf), changes: Stream.map(source.changes, resourcesOf) };
    const tools: PlatformTools["Service"] = {
      current: Effect.map(source.current, (enrolled) => integrationsOf(enrolled).flatMap((integration) => Option.match(recipes.of(integration), { onNone: () => [], onSome: (recipe) => toolsOf(integration, recipe) }))),
    };
    return Context.make(Accounts, accounts).pipe(Context.add(PlatformTools, tools), Context.add(Installed, { known: source.known, integrationOf: (integration) => Option.all({ recipe: recipes.of(integration), logo: recipes.logoOf(integration) }) }));
  }),
);
