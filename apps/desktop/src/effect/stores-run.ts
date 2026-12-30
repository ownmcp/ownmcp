import { CheckedStore } from "@ownmcp.dev/contracts/storage";
import { Effect, Schema, Semaphore, Stream, SubscriptionRef } from "effect";
import { Command } from "effect/ui";
import { rereads, waitingText } from "$lib/current.ts";
import { engine } from "$lib/shell.ts";
import { reading } from "./accounts.ts";
import { failureText, type Place } from "./catalog.ts";
import { allOpen, LostStore, noticeOf, sameLost, statesOf } from "./stores.ts";

export const Shared = Schema.Struct({ stores: Schema.NullOr(Schema.Array(CheckedStore)), renewing: Schema.Boolean, failure: Schema.NullOr(Schema.String) });

type Shared = typeof Shared.Type;

const renewing: Place = {
  failed: "Starting with a new file did not finish.",
  again: "You can try again.",
  look: "OwnMCP may already have started a new file. This page shows the real state within a minute.",
};

const shared = Effect.runSync(SubscriptionRef.make<Shared>({ stores: null, renewing: false, failure: null }));

export const sharedStores = SubscriptionRef.changes(shared);

const change = (next: Partial<Shared>) => SubscriptionRef.update(shared, (held) => ({ ...held, ...next }));

const turn = Semaphore.makeUnsafe(1);

const look = Effect.scoped(Effect.flatMap(engine, (client) => client["storage check"]({}))).pipe(
  Effect.map(({ stores }) => stores),
  Effect.tap((stores) =>
    Effect.gen(function* () {
      const { stores: before } = SubscriptionRef.getUnsafe(shared);
      const same = statesOf(before) === statesOf(stores);
      yield* SubscriptionRef.update(shared, (held) => ({ ...held, stores, failure: same ? held.failure : null }));
      if (before !== null && !same) yield* Effect.forkDetach(Stream.runDrain(Stream.take(reading, 1)), { startImmediately: true });
    }),
  ),
);

const checkStores = turn.withPermit(Effect.ignore(look));

export const tryStores = Effect.andThen(change({ failure: null }), checkStores);

export const followStores = Stream.drain(Stream.mapEffect(rereads, (phase) => (waitingText(phase) !== null || phase === "stopped" ? change({ stores: null, failure: null }) : checkStores)));

const renewed = (lost: ReadonlyArray<LostStore>) =>
  Effect.gen(function* () {
    for (const [at, { store }] of lost.entries()) {
      const now = noticeOf(yield* look);
      if (now?.way !== "without" || !sameLost(now.lost, lost.slice(at))) return;
      yield* Effect.scoped(Effect.flatMap(engine, (client) => client["storage renew"]({ store })));
    }
  }).pipe(
    Effect.match({ onFailure: (error) => failureText(error, renewing), onSuccess: () => null }),
    Effect.tap(() => Effect.ignore(look)),
    Effect.flatMap((failure) => SubscriptionRef.update(shared, (held) => ({ ...held, failure: allOpen(held.stores) ? null : failure }))),
  );

export class RenewStores extends Command.Service<RenewStores>()("ownmcp/RenewStores", {
  args: { lost: Schema.Array(LostStore) },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(({ lost }) =>
    Effect.gen(function* () {
      const begun = yield* SubscriptionRef.modify(shared, (held): readonly [boolean, Shared] => (held.renewing ? [false, held] : [true, { ...held, renewing: true, failure: null }]));
      if (begun) yield* Effect.forkDetach(Effect.ensuring(turn.withPermit(renewed(lost)), change({ renewing: false })), { startImmediately: true });
      return begun;
    }),
  );
}
