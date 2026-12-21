import type { GrantSave } from "@ownmcp/contracts/grant";
import { Effect } from "effect";
import { engine } from "$lib/shell.ts";

export const readAccess = (profile: string) => Effect.scoped(Effect.flatMap(engine, (client) => client["client access"]({ principal: { entry: "stdio", profile } })));

export const saveGrant = (payload: GrantSave) => Effect.scoped(Effect.flatMap(engine, (client) => client["client grant"](payload)));

export const listAccounts = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["account list"]({}), ({ accounts }) => accounts)));

export const readOffering = (integration: string) => Effect.scoped(Effect.flatMap(engine, (client) => client["integration actions"]({ integration })));
