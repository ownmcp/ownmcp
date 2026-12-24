import type { AccountList, GrantSave, Principal } from "@ownmcp/contracts/grant";
import { Effect, Schema } from "effect";
import { confirmAccounts } from "$lib/drafts.ts";
import { engine } from "$lib/shell.ts";
import type { AccountChange } from "../account-state.ts";
import { forgetDeletion, settleDeletions } from "../deletion-run.ts";
import { AppRoute } from "../routes.ts";

export const stdio = (profile: string): Principal => ({ entry: "stdio", profile });

export const desktop: Principal = { entry: "desktop" };

export const integrationHref = (principal: Principal, row: { readonly slug: string; readonly selector: string }) =>
  `${principal.entry === "stdio" ? AppRoute.AssistantIntegration.href({ params: { id: principal.profile, integration: row.slug } }) : AppRoute.AccessIntegration.href({ params: { integration: row.slug } })}?account=${encodeURIComponent(row.selector)}`;

export const readAccess = (principal: Principal) => Effect.scoped(Effect.flatMap(engine, (client) => client["client access"]({ principal })));

export const saveGrant = (payload: GrantSave) => Effect.scoped(Effect.flatMap(engine, (client) => client["client grant"](payload)));

const connectedOf = (accounts: AccountList["accounts"]) => accounts.filter(({ state }) => state !== "disconnected" && state !== "deleting");

const selectorsOf = (accounts: AccountList["accounts"]) => new Set(accounts.map(({ selector }) => selector));

export const listKnownAccounts = Effect.suspend(() => {
  const asked = performance.now();
  return Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["account list"]({}), ({ accounts }) => accounts))).pipe(
    Effect.tap((accounts) => {
      const connected = selectorsOf(connectedOf(accounts));
      confirmAccounts({ listed: selectorsOf(accounts), connected });
      return settleDeletions(connected, asked);
    }),
  );
});

export const changeAccount = (change: AccountChange, account: string) => Effect.andThen(forgetDeletion(account), Effect.scoped(Effect.flatMap(engine, (client) => client[`account ${change}`]({ account }))));

export const listAccounts = Effect.map(listKnownAccounts, connectedOf);

export const readOffering = (integration: string) => Effect.scoped(Effect.flatMap(engine, (client) => client["integration actions"]({ integration })));

export const Site = Schema.Struct({ label: Schema.String, logo: Schema.String });

export const readSite = (integration: string) => Effect.match(readOffering(integration), { onFailure: () => null, onSuccess: ({ label, logo }): typeof Site.Type => ({ label, logo }) });
