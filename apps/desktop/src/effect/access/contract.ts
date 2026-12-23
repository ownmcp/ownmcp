import type { GrantSave, Principal } from "@ownmcp/contracts/grant";
import { Effect } from "effect";
import { engine } from "$lib/shell.ts";
import { AppRoute } from "../routes.ts";

export const stdio = (profile: string): Principal => ({ entry: "stdio", profile });

export const desktop: Principal = { entry: "desktop" };

export const integrationHref = (principal: Principal, row: { readonly slug: string; readonly selector: string }) =>
  `${principal.entry === "stdio" ? AppRoute.AssistantIntegration.href({ params: { id: principal.profile, integration: row.slug } }) : AppRoute.AccessIntegration.href({ params: { integration: row.slug } })}?account=${encodeURIComponent(row.selector)}`;

export const readAccess = (principal: Principal) => Effect.scoped(Effect.flatMap(engine, (client) => client["client access"]({ principal })));

export const saveGrant = (payload: GrantSave) => Effect.scoped(Effect.flatMap(engine, (client) => client["client grant"](payload)));

export const listKnownAccounts = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["account list"]({}), ({ accounts }) => accounts)));

export const listAccounts = Effect.map(listKnownAccounts, (accounts) => accounts.filter(({ state }) => state !== "disconnected" && state !== "deleting"));

export const readOffering = (integration: string) => Effect.scoped(Effect.flatMap(engine, (client) => client["integration actions"]({ integration })));
