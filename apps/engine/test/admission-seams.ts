import { Effect, Layer, Option } from "effect";
import { Accounts, PlatformTools, WriteJournal } from "../src/admission.ts";

export const layerNoPlatform = Layer.mergeAll(
  Layer.succeed(Accounts)({ current: Effect.succeed([]) }),
  Layer.succeed(PlatformTools)({ current: Effect.succeed([]) }),
  Layer.succeed(WriteJournal)({ ready: Effect.void, find: () => Effect.succeed(Option.none()), resolve: () => Effect.succeed(Option.none()), list: () => Effect.succeed([]) }),
);
