import type { CatalogError, ToolResultError } from "@ownmcp.dev/contracts/errors";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import { type Account, type AccountEvent, markOf, type Step } from "@ownmcp.dev/core/account";
import { type CurrentTool, idOf, type Resource } from "@ownmcp.dev/core/grant";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Context, Effect, Layer, Option, Stream } from "effect";
import { Accounts, PlatformTools } from "./admission.ts";
import { InstalledBridges, installedIn, makeOffered, Offered, type Provider } from "./offered.ts";

export { toolsOf } from "./offered.ts";

export type Binding = { readonly origin: string; readonly subject: string | undefined };

export type Enrolled = { readonly account: string; readonly integration: string; readonly connection: number; readonly paused: boolean; readonly bindings: ReadonlyArray<Binding>; readonly folder: string | undefined };

export type Known = { readonly account: string; readonly integration: string; readonly number: number; readonly placement: string; readonly state: AccountState; readonly label?: string };

export type HeldState = AccountState | "erased";

export type Recorded = Omit<Known, "state"> & { readonly state: HeldState };

export type Registered = { readonly account: string; readonly integration: string; readonly number: number; readonly placement: string; readonly held: Account | undefined };

export type Unsaved = Extract<CatalogError, { readonly _tag: "StorageFull" | "NotSaved" }>;

export type AccountLimit = "one" | "several";

export type Publication =
  | { readonly _tag: "Done"; readonly account: string; readonly connection: number }
  | { readonly _tag: "Void"; readonly reason: "absent" | "erased" | "exists" | "limit" | "number" }
  | { readonly _tag: "Unclear" };

export type Absent = { readonly _tag: "Absent" };

export type AccountRegistry = {
  readonly known: Effect.Effect<ReadonlyArray<Registered>, CatalogError>;
  readonly changes: Stream.Stream<ReadonlyArray<Registered>>;
  readonly enrol: (account: string, integration: string, limit: AccountLimit) => Effect.Effect<Publication, Unsaved>;
  readonly connect: (account: string, connection: number, limit: AccountLimit) => Effect.Effect<Publication, Unsaved>;
  readonly apply: (account: string, event: Exclude<AccountEvent, { readonly _tag: "Connect" }>) => Effect.Effect<Step | Absent, CatalogError>;
};

const refused = Effect.fail<CatalogError>({ _tag: "StoreRefused" });

const unclear = Effect.succeed<Publication>({ _tag: "Unclear" });

export const unreadRegistry: AccountRegistry = { known: refused, changes: Stream.make([]), enrol: () => unclear, connect: () => unclear, apply: () => refused };

export const AccountRegistry = Context.Reference<AccountRegistry>("ownmcp/engine/AccountRegistry", { defaultValue: () => unreadRegistry });

const markWord = { SignedOut: "signedOut", AccountCheckpoint: "checkpoint" } as const;

export const stateOf = (held: Account | undefined): HeldState => {
  if (held === undefined) return "unsupported";
  switch (held._tag) {
    case "Active": {
      const mark = markOf(held);
      return mark === undefined ? "active" : markWord[mark];
    }
    case "Paused":
      return "paused";
    case "Disconnected":
      return "disconnected";
    case "Deleting":
      return "deleting";
    case "Erased":
      return "erased";
  }
};

export class AccountSource extends Context.Service<
  AccountSource,
  {
    readonly device: string;
    readonly known: Effect.Effect<ReadonlyArray<Recorded>, CatalogError>;
    readonly current: Effect.Effect<ReadonlyArray<Enrolled>>;
    readonly changes: Stream.Stream<ReadonlyArray<Enrolled>>;
  }
>()("ownmcp/engine/AccountSource") {}

export type Integration = { readonly recipe: CompiledRecipe; readonly logo: string; readonly sameId?: ReadonlyArray<string> };

export type KnownIntegration = { readonly name: string; readonly tools: ReadonlyArray<CurrentTool> };

export class Recipes extends Context.Service<
  Recipes,
  {
    readonly ids: () => ReadonlyArray<string>;
    readonly of: (integration: string) => Option.Option<CompiledRecipe>;
    readonly logoOf: (integration: string) => Option.Option<string>;
    readonly known: (integration: string) => Option.Option<KnownIntegration>;
    readonly sameIdOf: (recipe: CompiledRecipe) => ReadonlyArray<string>;
    readonly isWithdrawn: (recipe: CompiledRecipe) => boolean;
    readonly isOff: (integration: string, tool: string) => boolean;
    readonly hasPublic: (integration: string, tool: string) => boolean;
    readonly missing: (integration: string) => ToolResultError;
    readonly remember: (integration: string, former: KnownIntegration) => void;
    readonly install: (integration: string, next: Integration) => void;
    readonly withdraw: (recipes: ReadonlyArray<CompiledRecipe>) => void;
    readonly announced: Effect.Effect<void>;
    readonly changes: Stream.Stream<void>;
  }
>()("ownmcp/engine/Recipes") {}

export type Installed = { readonly known: Effect.Effect<ReadonlyArray<Known>, CatalogError>; readonly ever: AccountSource["Service"]["known"]; readonly integrationOf: (integration: string) => Option.Option<Provider>; readonly formerly: (integration: string) => Option.Option<KnownIntegration>; readonly usable: () => ReadonlyArray<Provider>; readonly withoutAccounts: () => ReadonlyArray<Provider> };

export const Installed = Context.Reference<Installed>("ownmcp/engine/Installed", { defaultValue: () => ({ known: Effect.succeed([]), ever: Effect.succeed([]), integrationOf: () => Option.none(), formerly: () => Option.none(), usable: () => [], withoutAccounts: () => [] }) });

export const accountsRead = Effect.flatMap(Installed, ({ known }) => known);

export const layerNoRecipes = Layer.succeed(Recipes)({ ids: () => [], of: () => Option.none(), logoOf: () => Option.none(), known: () => Option.none(), sameIdOf: () => [], isWithdrawn: () => false, isOff: () => false, hasPublic: () => true, missing: () => ({ _tag: "RecipeRemoved" }), remember: () => {}, install: () => {}, withdraw: () => {}, announced: Effect.void, changes: Stream.empty });

export const layerNoSource: Layer.Layer<AccountSource | Recipes> = Layer.merge(
  Layer.succeed(AccountSource)({ device: "", known: Effect.succeed([]), current: Effect.succeed([]), changes: Stream.make([]) }),
  layerNoRecipes,
);

export const integrationsOf = (enrolled: ReadonlyArray<{ readonly integration: string }>) => [...new Set(enrolled.map(({ integration }) => integration))];

export type Inventory = { readonly resources: ReadonlyArray<Resource>; readonly tools: ReadonlyArray<CurrentTool>; readonly unseen: ReadonlyArray<CurrentTool>; readonly absent: ReadonlyArray<Resource>; readonly uninstalled: ReadonlyArray<Resource> };

export const inventory = Effect.gen(function* () {
  const { ever, formerly, integrationOf } = yield* Installed;
  const rows = yield* ever;
  const resources = yield* (yield* Accounts).current;
  const present = yield* (yield* PlatformTools).current;
  const integrations = integrationsOf(rows);
  const without = (tools: ReadonlyArray<CurrentTool>, others: ReadonlyArray<CurrentTool>) => tools.filter((tool) => !others.some((held) => held.name === tool.name && held.integration === tool.integration));
  const named = integrations.flatMap((integration) => Option.match(formerly(integration), { onNone: () => [], onSome: ({ tools }) => tools }));
  const shown = integrations.flatMap((integration) => Option.match(integrationOf(integration), { onNone: () => [], onSome: ({ tools }) => tools }));
  return {
    resources,
    tools: [...present, ...without(named, present)],
    unseen: without(named, shown),
    absent: rows.flatMap(({ account, integration }): ReadonlyArray<Resource> => (resources.some((held) => idOf(held) === account) ? [] : [{ kind: "account", account, integration }])),
    uninstalled: rows.flatMap(({ account, integration, state }): ReadonlyArray<Resource> =>
      state === "erased" || state === "deleting" || Option.isSome(formerly(integration)) ? [] : [{ kind: "account", account, integration }],
    ),
  } satisfies Inventory;
});

const kept = (rows: ReadonlyArray<Recorded>) => rows.flatMap(({ state, ...row }): ReadonlyArray<Known> => (state === "erased" ? [] : [{ ...row, state }]));

export const layerAccounts: Layer.Layer<Accounts | PlatformTools | Offered, never, AccountSource | Recipes> = Layer.effectContext(
  Effect.gen(function* () {
    const source = yield* AccountSource;
    const recipes = yield* Recipes;
    const resourcesOf = (enrolled: ReadonlyArray<Enrolled>): ReadonlyArray<Resource> => enrolled.map(({ account, integration }) => ({ kind: "account", account, integration }));
    const accounts: Accounts["Service"] = { current: Effect.map(source.current, resourcesOf), changes: Stream.map(source.changes, resourcesOf) };
    const bridges = yield* InstalledBridges;
    const offered = makeOffered(source, recipes, bridges);
    const tools: PlatformTools["Service"] = {
      current: Effect.map(offered.current, (offers) => offers.flatMap(({ provider: { id, tools } }) => tools.filter(({ name }) => (offered.holderOf(name) ?? id) === id && !recipes.isOff(id, name)))),
    };
    const integrationOf: Installed["integrationOf"] = installedIn(recipes, bridges);
    const formerly: Installed["formerly"] = (integration) => Option.orElse(recipes.known(integration), () => Option.map(Option.fromUndefinedOr(bridges.get(integration)), ({ name, tools }) => ({ name, tools })));
    const sites = () => [...new Set([...recipes.ids(), ...bridges.keys()])].flatMap((integration) => Option.toArray(integrationOf(integration)));
    const usable = () => sites().filter(offered.isUsable);
    const withoutAccounts = () => sites().filter(offered.compiles);
    return Context.make(Accounts, accounts).pipe(Context.add(PlatformTools, tools), Context.add(Offered, offered), Context.add(Installed, { known: Effect.map(source.known, kept), ever: source.known, integrationOf, formerly, usable, withoutAccounts }));
  }),
);
