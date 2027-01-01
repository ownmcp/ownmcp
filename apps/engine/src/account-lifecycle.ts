import { type Cause, Effect, Layer } from "effect";
import { AccountTurns, type Ends, turnsOver } from "./account-turns.ts";
import { AccountRegistry } from "./accounts.ts";
import { AccountLease } from "./dispatch.ts";
import { EventAuthority } from "./events/authority.ts";
import { DeviceStores } from "./platform.ts";

export const layerAccountTurns = Layer.effect(AccountTurns)(
  Effect.gen(function* () {
    const lease = yield* AccountLease;
    const stores = yield* DeviceStores;
    const lifetime = yield* Effect.scope;
    const logged = (account: string) => Effect.catchCause((cause: Cause.Cause<never>) => Effect.logError(`The store of the disconnected account ${account} is still open.`, cause));
    const ends: Ends = {
      rest: lease.rest,
      retire: (account) => Effect.andThen(lease.retire(account), Effect.andThen(logged(account)(stores.retire(account)), stores.endSession(account))),
      fork: (work) => Effect.forkIn(work, lifetime),
    };
    return turnsOver(yield* AccountRegistry, ends, yield* EventAuthority);
  }),
);
