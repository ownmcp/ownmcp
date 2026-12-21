import type { GrantSave, Principal } from "@ownmcp/contracts/grant";
import { Effect } from "effect";
import { engine } from "$lib/shell.ts";

export const stdio = (profile: string): Principal => ({ entry: "stdio", profile });

export const desktop: Principal = { entry: "desktop" };

export const readAccess = (principal: Principal) => Effect.scoped(Effect.flatMap(engine, (client) => client["client access"]({ principal })));

export const saveGrant = (payload: GrantSave) => Effect.scoped(Effect.flatMap(engine, (client) => client["client grant"](payload)));

export const listAccounts = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["account list"]({}), ({ accounts }) => accounts)));

export const readOffering = (integration: string) => Effect.scoped(Effect.flatMap(engine, (client) => client["integration actions"]({ integration })));
