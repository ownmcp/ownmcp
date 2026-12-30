import { Context } from "effect";
import { build } from "../version.ts";
import type { BridgeOptions } from "./loader.ts";
import type { PoolOptions } from "./pool.ts";
import { memoryKeeper, type SessionKeeper } from "./session.ts";

export type OwnBridges = Pick<BridgeOptions, "lock" | "target"> & Pick<PoolOptions, "admits" | "program"> & { readonly openSession: (account: string) => SessionKeeper };

export const ownBridges: OwnBridges = { lock: { mappings: [] }, target: build.target, openSession: () => memoryKeeper().keeper };

export const OwnBridges = Context.Reference<OwnBridges>("ownmcp/engine/OwnBridges", { defaultValue: () => ownBridges });

export const Development = Context.Reference<boolean>("ownmcp/engine/Development", { defaultValue: () => false });
