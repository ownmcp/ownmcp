import { AccountState, type Grant, type Principal } from "@ownmcp.dev/contracts/grant";
import { Effect, Schema, String as Text } from "effect";
import type { Html } from "effect/ui/html";
import { readAccess } from "./access/contract.ts";
import { levelOf } from "./access/draft.ts";
import { firstOf, removable, runs, wordOf } from "./account-state.ts";
import { readInTurn } from "./accounts.ts";
import type { Halted } from "./halts.ts";
import { Logo } from "./logo.ts";
import { cn } from "./ui/utils.ts";

export const UsedSite = Schema.Struct({ integration: Schema.String, label: Schema.String, logo: Schema.NullOr(Schema.String), state: AccountState, others: Schema.NullOr(AccountState), active: Schema.Array(Schema.String) });

export type UsedSite = typeof UsedSite.Type;

export const usedSites = (grant: Grant, { accounts, sites }: Effect.Success<typeof readInTurn>): ReadonlyArray<UsedSite> =>
  [...new Set(accounts.map(({ integration }) => integration))].flatMap((integration) => {
    const usable = accounts.filter((held) => held.integration === integration && levelOf(grant, { kind: "account", account: held.selector, integration }) !== "none");
    const state = firstOf(usable.map((held) => held.state));
    const site = sites.find((held) => held.integration === integration);
    return state === undefined ? [] : [{ integration, label: site?.label ?? integration, logo: site?.logo ?? null, state, others: firstOf(usable.flatMap((held) => (held.state === "active" ? [] : [held.state]))) ?? null, active: usable.flatMap((held) => (held.state === "active" ? [held.selector] : [])) }];
  });

export const Use = Schema.Struct({ hasAccounts: Schema.Boolean, sites: Schema.Array(UsedSite) });

export type Use = typeof Use.Type;

export const useOf = (principal: Principal) =>
  Effect.gen(function* () {
    const known = yield* readInTurn;
    const { grant } = yield* readAccess(principal);
    return { hasAccounts: known.accounts.some(({ state }) => removable(state)), sites: usedSites(grant, known) };
  });

const seenIn = ({ state, others, active }: UsedSite, halted: Halted): { readonly state: AccountState; readonly halt?: string | undefined } => {
  const halts = active.flatMap((account) => halted[account] ?? []);
  if (state !== "active" || halts.length < active.length) return { state };
  return others !== null && removable(others) ? { state: others } : { state, halt: halts[0] };
};

export const siteRuns = (site: UsedSite, halted: Halted) => {
  const { state, halt } = seenIn(site, halted);
  return runs(state, halt);
};

export const siteWord = (site: UsedSite, halted: Halted) => {
  const { state, halt } = seenIn(site, halted);
  return wordOf(state, halt);
};

export const siteName = (site: UsedSite, halted: Halted) => (siteRuns(site, halted) ? site.label : `${site.label}, ${Text.uncapitalize(siteWord(site, halted))}`);

export const SiteLogo = <Msg>(h: Html.H<Msg>, site: UsedSite, halted: Halted) => {
  const { logo } = site;
  const tone = siteRuns(site, halted) ? "bg-foreground" : "bg-ring";
  return logo === null ? h.span.class(cn("size-4 rounded-xs", tone)).attr("aria-hidden", "true") : Logo(h, logo, { class: cn("size-4", tone) });
};
