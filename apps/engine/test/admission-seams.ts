import type { Resource } from "@ownmcp/core/grant";
import { Effect, Layer, Option, Stream } from "effect";
import { Accounts, PlatformTools, WriteJournal } from "../src/admission.ts";

export const accountsOf = (held: ReadonlyArray<Resource>) => Layer.succeed(Accounts)({ current: Effect.succeed(held), changes: Stream.make(held) });

export const layerNoAccounts = accountsOf([]);

export const layerNoPlatform = Layer.mergeAll(
  layerNoAccounts,
  Layer.succeed(PlatformTools)({ current: Effect.succeed([]) }),
  Layer.succeed(WriteJournal)({ find: () => Effect.succeed(Option.none()), resolve: () => Effect.succeed(Option.none()), list: () => Effect.succeed([]) }),
);
