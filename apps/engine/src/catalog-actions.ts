import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { AccountList, IntegrationAction, IntegrationActions, IntegrationActionsRequest, IntegrationList } from "@ownmcp.dev/contracts/grant";
import { resourceLevel } from "@ownmcp.dev/core/grant";
import { Effect, Option, Order } from "effect";
import { Installed, type Known } from "./accounts.ts";
import { Bridges } from "./bridge/stops.ts";
import { Connects } from "./connect.ts";
import { resumed } from "./platform.ts";
import { grantOf } from "./policy.ts";
import { Principal } from "./profiles.ts";
import { RecipeRegistry } from "./registry.ts";

const byText = Order.String;

export const byNumber = Order.combine(
  Order.mapInput(byText, ({ integration }: Known) => integration),
  Order.mapInput(Order.Number, ({ number }: Known) => number),
);

export const visibleTo = (known: ReadonlyArray<Known>) =>
  Effect.gen(function* () {
    const principal = yield* Principal;
    if (principal._tag === "Owner") return known;
    const grant = yield* grantOf(principal);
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

type Site = IntegrationList["integrations"][number];

const byLabel = Order.combine(
  Order.mapInput(byText, ({ label }: Site) => label),
  Order.mapInput(byText, ({ integration }: Site) => integration),
);

export const listIntegrations = Effect.gen(function* () {
  const { usable, withoutAccounts } = yield* Installed;
  const bridges = yield* Bridges;
  const isOwner = (yield* Principal)._tag === "Owner";
  const sites = isOwner ? usable() : withoutAccounts();
  const round = isOwner ? yield* (yield* RecipeRegistry).round : Option.none();
  const newerOf = (integration: string) => Option.match(Option.flatMapNullishOr(round, ({ newer }) => newer.get(integration)), { onNone: () => ({}), onSome: (newerVersion) => ({ newerVersion }) });
  return { integrations: sites.map(({ id, name, logo, auth }) => ({ integration: id, label: name, logo, auth, ...newerOf(id), ...(bridges.isStopped(id) ? { switchedOff: true as const } : {}) })).toSorted(byLabel) } satisfies IntegrationList;
});

export const showIntegrationActions = ({ integration }: IntegrationActionsRequest) =>
  Effect.gen(function* () {
    const installed = (yield* Installed).integrationOf(integration);
    if (Option.isNone(installed)) return yield* Effect.fail(unknownIntegration(integration));
    const { name, logo, actions } = installed.value;
    return { integration, label: name, logo, actions: (yield* actions).toSorted(Order.mapInput(byText, ({ name }: IntegrationAction) => name)) } satisfies IntegrationActions;
  });
