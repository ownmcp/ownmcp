import { AccountState, type Grant, type Principal } from "@ownmcp.dev/contracts/grant";
import { Effect, Schema } from "effect";
import type { Html } from "effect/ui/html";
import { readAccess } from "./access/contract.ts";
import { levelOf } from "./access/draft.ts";
import { firstOf, removable } from "./account-state.ts";
import { readInTurn } from "./accounts.ts";
import { Logo } from "./logo.ts";
import { cn } from "./ui/utils.ts";

export const UsedSite = Schema.Struct({ integration: Schema.String, label: Schema.String, logo: Schema.NullOr(Schema.String), state: AccountState });

export type UsedSite = typeof UsedSite.Type;

export const usedSites = (grant: Grant, { accounts, sites }: Effect.Success<typeof readInTurn>): ReadonlyArray<UsedSite> =>
  [...new Set(accounts.map(({ integration }) => integration))].flatMap((integration) => {
    const usable = accounts.filter((held) => held.integration === integration && levelOf(grant, { kind: "account", account: held.selector, integration }) !== "none");
    const state = firstOf(usable.map((held) => held.state));
    const site = sites.find((held) => held.integration === integration);
    return state === undefined ? [] : [{ integration, label: site?.label ?? integration, logo: site?.logo ?? null, state }];
  });

export const Use = Schema.Struct({ hasAccounts: Schema.Boolean, sites: Schema.Array(UsedSite) });

export type Use = typeof Use.Type;

export const useOf = (principal: Principal) =>
  Effect.gen(function* () {
    const known = yield* readInTurn;
    const { grant } = yield* readAccess(principal);
    return { hasAccounts: known.accounts.some(({ state }) => removable(state)), sites: usedSites(grant, known) };
  });

export const SiteLogo = <Msg>(h: Html.H<Msg>, { logo, state }: UsedSite) => {
  const tone = state === "active" ? "bg-foreground" : "bg-ring";
  return logo === null ? h.span.class(cn("size-4 rounded-xs", tone)).attr("aria-hidden", "true") : Logo(h, logo, { class: cn("size-4", tone) });
};
