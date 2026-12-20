import { Effect, Layer, Option } from "effect";
import { Accounts, PlatformTools, WriteJournal } from "../src/admission.ts";

export const layerNoAccounts = Layer.succeed(Accounts)({ current: Effect.succeed([]) });

export const layerNoPlatform = Layer.mergeAll(
  layerNoAccounts,
  Layer.succeed(PlatformTools)({ current: Effect.succeed([]) }),
  Layer.succeed(WriteJournal)({ find: () => Effect.succeed(Option.none()), resolve: () => Effect.succeed(Option.none()), list: () => Effect.succeed([]) }),
);
