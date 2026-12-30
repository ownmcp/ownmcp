import type { RegistryEntry } from "@ownmcp.dev/format/registry";
import { Context } from "effect";

export type BridgeVersion = Pick<RegistryEntry, "id" | "version">;

export const bridgeStops = (versions: ReadonlyArray<BridgeVersion>, folders: Iterable<string> = []) => {
  let stopped: ReadonlySet<string> = new Set();
  return {
    versions,
    ids: new Set([...versions.map(({ id }) => id), ...folders]) as ReadonlySet<string>,
    isStopped: (id: string) => stopped.has(id),
    set: (ids: ReadonlyArray<string>) => {
      stopped = new Set(ids);
    },
  };
};

export type BridgeStops = ReturnType<typeof bridgeStops>;

export class Bridges extends Context.Reference<BridgeStops>("ownmcp/engine/Bridges", { defaultValue: () => bridgeStops([]) }) {}
