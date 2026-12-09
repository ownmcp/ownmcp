import { Effect, type Layer, Schema } from "effect";
import { type Carrier, type CarrierUnavailable, layerInstalled } from "./carrier.ts";
import { choiceOf } from "./selection.ts";
import { open, type StoreOptions } from "./store.ts";

export class StoreLocked extends Schema.TaggedError<StoreLocked>()("StoreLocked", { cause: Schema.Literal("BLOCKED-MAC-CARRIER") }) {}

export const lockOf = (platform: string) => {
  const choice = choiceOf(platform);
  return choice?.state === "held" ? new StoreLocked({ cause: choice.block }) : undefined;
};

export const protectedOpen = <KE, KR>(
  options: Omit<StoreOptions, "key">,
  key: Effect.Effect<Uint8Array | undefined, KE, KR>,
  platform: string = process.platform,
  carrier: Layer.Layer<Carrier, CarrierUnavailable> = layerInstalled,
) =>
  Effect.gen(function* () {
    const locked = lockOf(platform);
    if (locked !== undefined) return yield* locked;
    return yield* Effect.flatMap(key, (value) => open({ ...options, key: value })).pipe(Effect.provide(carrier));
  });
