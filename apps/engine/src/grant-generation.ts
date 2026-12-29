import type { Grant } from "@ownmcp/contracts/grant";
import { Schema } from "effect";

export const GrantGeneration = Schema.Int.pipe(Schema.brand("GrantGeneration"));

export type GrantGeneration = typeof GrantGeneration.Type;

export type CurrentGrant = { readonly grant: Grant; readonly generation: GrantGeneration | undefined };
