import type { Capabilities } from "@ownmcp.dev/bridge-sdk/capabilities";
import { Context } from "effect";
import { build } from "../version.ts";
import type { BridgeOptions } from "./loader.ts";
import type { PoolOptions } from "./pool.ts";

export type Declared = Pick<Capabilities, "accounts" | "deliveries" | "descriptor" | "messageIds" | "operations" | "signIn" | "state">;

export type OwnBridges = Pick<BridgeOptions, "lock" | "target"> & Pick<PoolOptions, "admits" | "program" | "restartMillis"> & { readonly declared: Readonly<Record<string, Declared>> };

export const ownBridges: OwnBridges = { lock: { mappings: [] }, target: build.target, declared: {} };

export const OwnBridges = Context.Reference<OwnBridges>("ownmcp/engine/OwnBridges", { defaultValue: () => ownBridges });

export const Development = Context.Reference<boolean>("ownmcp/engine/Development", { defaultValue: () => false });
