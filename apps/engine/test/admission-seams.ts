import type { Resource } from "@ownmcp.dev/core/grant";
import { Context, Effect, Layer, Option, Stream } from "effect";
import { Accounts, PlatformTools, WriteJournal } from "../src/admission.ts";
import { Mirror, type StartedMirror } from "../src/daemon.ts";

export const accountsOf = (held: ReadonlyArray<Resource>) => Layer.succeed(Accounts)({ current: Effect.succeed(held), changes: Stream.make(held) });

export const layerNoAccounts = accountsOf([]);

export const layerNoPlatform = Layer.mergeAll(
  layerNoAccounts,
  Layer.succeed(PlatformTools)({ current: Effect.succeed([]) }),
  Layer.succeed(WriteJournal)({ find: () => Effect.succeed(Option.none()), resolve: () => Effect.succeed(Option.none()), list: () => Effect.succeed([]), renewedAt: Effect.succeed(undefined), emptiedAt: () => Effect.succeed(undefined) }),
);

export const layerNoMirror = Layer.succeed(Mirror)({ current: Effect.succeed({ _tag: "Absent" }), opened: Effect.never, ensure: Effect.die(new Error("This engine keeps no stores.")) });

export const mirrorOf = (started: StartedMirror): Mirror["Service"] => ({ current: Effect.succeed(started), opened: Effect.void, ensure: Effect.succeed(started) });

export const mirrorIn = (context: Context.Context<Mirror>) => Effect.runSync(Context.get(context, Mirror).current);
