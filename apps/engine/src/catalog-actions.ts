import type { CatalogError } from "@ownmcp/contracts/errors";
import type { AccountList, IntegrationAction, IntegrationActions, IntegrationActionsRequest, IntegrationList } from "@ownmcp/contracts/grant";
import { resourceLevel } from "@ownmcp/core/grant";
import { said } from "@ownmcp/core/log";
import { summarize, type ToolSummary } from "@ownmcp/format/summary";
import { Effect, Option, Order, Result } from "effect";
import { Installed, type Known } from "./accounts.ts";
import { Connects } from "./connect.ts";
import { resumed } from "./platform.ts";
import { Principal, Profiles, stdio } from "./profiles.ts";

const byText = Order.String;

export const byNumber = Order.combine(
  Order.mapInput(byText, ({ integration }: Known) => integration),
  Order.mapInput(Order.Number, ({ number }: Known) => number),
);

export const visibleTo = (known: ReadonlyArray<Known>) =>
  Effect.gen(function* () {
    const principal = yield* Principal;
    if (principal._tag === "Owner") return known;
    const grant = yield* (yield* Profiles).grant(stdio(principal.profile));
    return known.filter(({ account, integration }) => resourceLevel(grant, { kind: "account", account, integration }) !== "none");
  });

export const siteOf = ({ formerly }: Installed, integration: string) => Option.match(formerly(integration), { onNone: () => integration, onSome: ({ name }) => name });

export const labelOf = (installed: Installed, { integration, number, label }: Known) => label ?? `${siteOf(installed, integration)} ${number}`;

const longestLook = "500 millis";

export const listAccounts = Effect.gen(function* () {
  yield* Effect.timeoutOption(Effect.ignore(resumed), longestLook);
  const installed = yield* Installed;
  const known = yield* visibleTo(yield* installed.known);
  const accounts = known.toSorted(byNumber).map((held) => ({ selector: held.account, label: labelOf(installed, held), integration: held.integration, executionPlacement: held.placement, state: held.state, integrationInstalled: Option.isSome(installed.integrationOf(held.integration)) }));
  const [first, ...others] = (yield* Principal)._tag === "Owner" ? yield* (yield* Connects).running : [];
  return { accounts, ...(first === undefined ? {} : { attempts: [first, ...others] }) } satisfies AccountList;
});

export const unknownIntegration = (integration: string): CatalogError => ({
  _tag: "InputInvalid",
  details: [{ origin: "core", text: "No installed integration has this name on this device." }, { origin: "caller", text: integration }],
  paths: ["/integration"],
});

const actionOf = ({ tool, effect, origins, group, entities }: ToolSummary): IntegrationAction => ({
  name: tool,
  effect,
  origins: origins.toSorted(byText),
  ...(group === undefined ? {} : { group }),
  entities,
});

type Site = IntegrationList["integrations"][number];

const byLabel = Order.combine(
  Order.mapInput(byText, ({ label }: Site) => label),
  Order.mapInput(byText, ({ integration }: Site) => integration),
);

export const listIntegrations = Effect.gen(function* () {
  const { usable, withoutAccounts } = yield* Installed;
  const sites = (yield* Principal)._tag === "Owner" ? usable() : withoutAccounts();
  return { integrations: sites.map(({ integration, recipe, logo }) => ({ integration, label: recipe.document.name, logo, auth: recipe.document.auth.kind })).toSorted(byLabel) } satisfies IntegrationList;
});

export const showIntegrationActions = ({ integration }: IntegrationActionsRequest) =>
  Effect.gen(function* () {
    const installed = (yield* Installed).integrationOf(integration);
    if (Option.isNone(installed)) return yield* Effect.fail(unknownIntegration(integration));
    const { recipe, logo } = installed.value;
    const summaries = summarize(recipe);
    if (Result.isFailure(summaries)) return yield* Effect.die(said`The recipe does not summarize`.because({ _tag: summaries.failure._tag }));
    return { integration, label: recipe.document.name, logo, actions: summaries.success.map(actionOf).toSorted(Order.mapInput(byText, ({ name }: IntegrationAction) => name)) } satisfies IntegrationActions;
  });
