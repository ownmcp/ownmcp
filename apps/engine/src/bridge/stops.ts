import { Context } from "effect";

export type BridgeVersion = { readonly id: string; readonly version: string };

export const bridgeStops = (versions: ReadonlyArray<BridgeVersion>) => {
  let stopped: ReadonlySet<string> = new Set();
  return {
    versions,
    isStopped: (id: string) => stopped.has(id),
    set: (ids: ReadonlyArray<string>) => {
      stopped = new Set(ids);
    },
  };
};

export type BridgeStops = ReturnType<typeof bridgeStops>;

export class Bridges extends Context.Reference<BridgeStops>("ownmcp/engine/Bridges", { defaultValue: () => bridgeStops([]) }) {}
