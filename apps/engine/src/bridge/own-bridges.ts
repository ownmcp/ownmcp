import type { StateFormats } from "@ownmcp.dev/bridge-sdk/state-format";
import { Context } from "effect";
import { build } from "../version.ts";
import type { BridgeOptions } from "./loader.ts";
import type { PoolOptions } from "./pool.ts";

export type OwnBridges = Pick<BridgeOptions, "lock" | "target"> & Pick<PoolOptions, "admits" | "program"> & { readonly formats: Readonly<Record<string, StateFormats>> };

export const ownBridges: OwnBridges = { lock: { mappings: [] }, target: build.target, formats: {} };

export const OwnBridges = Context.Reference<OwnBridges>("ownmcp/engine/OwnBridges", { defaultValue: () => ownBridges });

export const Development = Context.Reference<boolean>("ownmcp/engine/Development", { defaultValue: () => false });
