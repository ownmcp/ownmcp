import type { CatalogError } from "@ownmcp/contracts/errors";
import type { AccountList, IntegrationAction, IntegrationActions, IntegrationActionsRequest } from "@ownmcp/contracts/grant";
import { grantDenied, resourceLevel } from "@ownmcp/core/grant";
import { summarize, type ToolSummary } from "@ownmcp/format/summary";
import { Effect, Option, Order, Result } from "effect";
import { type Enrolled, Installed } from "./accounts.ts";
import { Principal, Profiles, stdio } from "./profiles.ts";

const byText = Order.String;

const bySelector = Order.combine(
  Order.mapInput(byText, ({ integration }: Enrolled) => integration),
  Order.mapInput(byText, ({ account }: Enrolled) => account),
);

const visibleTo = <A extends Enrolled>(enrolled: ReadonlyArray<A>) =>
  Effect.gen(function* () {
    const principal = yield* Principal;
    if (principal._tag === "Owner") return enrolled;
    if (principal._tag === "Desktop") return yield* Effect.fail(grantDenied);
    const grant = yield* (yield* Profiles).grant(stdio(principal.profile));
    return enrolled.filter(({ account, integration }) => resourceLevel(grant, { kind: "account", account, integration }) !== "none");
  });

export const listAccounts = Effect.gen(function* () {
  const installed = yield* Installed;
  const enrolled = (yield* installed.enrolled).toSorted(bySelector);
  const nameOf = (integration: string) => Option.match(installed.integrationOf(integration), { onNone: () => integration, onSome: ({ recipe }) => recipe.document.name });
  const labelled = enrolled.map((held, index) => ({ ...held, label: `${nameOf(held.integration)} ${index - enrolled.findIndex(({ integration }) => integration === held.integration) + 1}` }));
  const accounts = (yield* visibleTo(labelled)).map(({ account, label, integration, paused }) => ({ selector: account, label, integration, state: paused ? ("paused" as const) : ("active" as const) }));
  return { accounts } satisfies AccountList;
});

const unknownIntegration = (integration: string): CatalogError => ({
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

export const showIntegrationActions = ({ integration }: IntegrationActionsRequest) =>
  Effect.gen(function* () {
    const installed = (yield* Installed).integrationOf(integration);
    if (Option.isNone(installed)) return yield* Effect.fail(unknownIntegration(integration));
    const { recipe, logo } = installed.value;
    const summaries = summarize(recipe);
    if (Result.isFailure(summaries)) return yield* Effect.die(new Error(`The recipe of ${integration} does not summarize: ${summaries.failure._tag}.`));
    return { integration, label: recipe.document.name, logo, actions: summaries.success.map(actionOf).toSorted(Order.mapInput(byText, ({ name }: IntegrationAction) => name)) } satisfies IntegrationActions;
  });
