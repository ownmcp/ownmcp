import { Effect, type Layer, Schema } from "effect";
import { type Carrier, type CarrierUnavailable, layerInstalled } from "./carrier.ts";
import { open, type StoreOptions } from "./store.ts";

export const LockCause = Schema.Literals([
  "ServiceAbsent",
  "Denied",
  "LogonSetAbsent",
  "ItemLocked",
  "DefaultAbsent",
  "DefaultLocked",
  "Duplicate",
  "OwnerChanged",
  "PromptRequired",
  "Malformed",
  "Indeterminate",
  "ErrorLost",
  "FirstKeyUnqualified",
]);
export type LockCause = typeof LockCause.Type;

export class StoreLocked extends Schema.TaggedError<StoreLocked>()("StoreLocked", { cause: LockCause }) {}

const endedByUnlocking: ReadonlySet<LockCause> = new Set<LockCause>(["ItemLocked", "DefaultLocked"]);

export const keyringLocked = (error: unknown) => error instanceof StoreLocked && endedByUnlocking.has(error.cause);

export const protectedOpen = <KE, KR>(
  options: Omit<StoreOptions, "key">,
  key: Effect.Effect<Uint8Array | undefined, KE, KR>,
  carrier: Layer.Layer<Carrier, CarrierUnavailable> = layerInstalled,
) => Effect.flatMap(key, (value) => open({ ...options, key: value })).pipe(Effect.provide(carrier));
