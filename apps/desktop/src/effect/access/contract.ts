import { type AccountList, type GrantSave, LocalPrincipal, type Principal } from "@ownmcp.dev/contracts/grant";
import { Effect, Schema } from "effect";
import { confirmAccounts } from "$lib/drafts.ts";
import { engine } from "$lib/shell.ts";
import { nextTurn } from "$lib/turn.ts";
import type { AccountChange } from "../account-state.ts";
import { forgetDeletion, settleDeletions } from "../deletion-run.ts";
import { AppRoute } from "../routes.ts";

export const stdio = (profile: string): LocalPrincipal => ({ entry: "stdio", profile });

export const desktop: LocalPrincipal = { entry: "desktop" };

export const Holder = Schema.Union([...LocalPrincipal.members, Schema.Struct({ entry: Schema.Literal("registration"), clientId: Schema.String })]);

export type Holder = typeof Holder.Type;

export const registration = (clientId: string): Holder => ({ entry: "registration", clientId });

const integrationPage = (principal: Principal, integration: string): string => {
  switch (principal.entry) {
    case "stdio":
      return AppRoute.AssistantIntegration.href({ params: { id: principal.profile, integration } });
    case "desktop":
      return AppRoute.AccessIntegration.href({ params: { integration } });
    case "tailscale":
      return AppRoute.RegistrationIntegration.href({ params: { registration: principal.clientId, integration } });
  }
};

export const integrationHref = (principal: Principal, row: { readonly slug: string; readonly selector: string }) => `${integrationPage(principal, row.slug)}?account=${encodeURIComponent(row.selector)}`;

export const readAccess = (principal: Principal) => Effect.scoped(Effect.flatMap(engine, (client) => client["client access"]({ principal })));

export const saveGrant = (payload: GrantSave) => Effect.scoped(Effect.flatMap(engine, (client) => client["client grant"](payload)));

const connectedOf = (accounts: AccountList["accounts"]) => accounts.filter(({ state }) => state !== "disconnected" && state !== "deleting");

const selectorsOf = (accounts: AccountList["accounts"]) => new Set(accounts.map(({ selector }) => selector));

export const listAccountsAndSignIns = Effect.suspend(() => {
  const asked = nextTurn();
  return Effect.scoped(Effect.flatMap(engine, (client) => client["account list"]({}))).pipe(
    Effect.tap(({ accounts }) => {
      const connected = selectorsOf(connectedOf(accounts));
      confirmAccounts({ listed: selectorsOf(accounts), connected });
      return settleDeletions(connected, asked);
    }),
    Effect.map((listed) => ({ ...listed, asked })),
  );
});

export const changeAccount = (change: AccountChange, account: string) => Effect.andThen(forgetDeletion(account), Effect.scoped(Effect.flatMap(engine, (client) => client[`account ${change}`]({ account }))));

export const listKnownAccounts = Effect.map(listAccountsAndSignIns, ({ accounts }) => accounts);

export const listAccounts = Effect.map(listKnownAccounts, connectedOf);

export const readOffering = (integration: string) => Effect.scoped(Effect.flatMap(engine, (client) => client["integration actions"]({ integration })));

export const Site = Schema.Struct({ label: Schema.String, logo: Schema.String });
