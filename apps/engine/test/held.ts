import { action, group } from "@ownmcp.dev/actions/registry";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Schema } from "effect";

const shape = { mcp: "none", payload: Schema.Struct({ held: Schema.Boolean }), success: Schema.Struct({ held: Schema.Boolean }), error: CatalogError } as const;

export const heldRead = action("held read", { ...shape, description: "Reads, and never answers when it is held.", effect: "read" });

export const heldChange = action("held change", { ...shape, description: "Changes something, and never answers when it is held.", effect: "write" });

export const heldWait = action("held wait", { ...shape, description: "Waits for a change, and the stop of the engine ends it.", effect: "write" });

export const held = group(heldRead, heldChange, heldWait);
