import { RunningWrites } from "@ownmcp.dev/actions/registry";
import { Context, Effect, Layer, Schedule, Stream, SubscriptionRef } from "effect";
import { ShellControl } from "./supervised.ts";

export type Occupied = {
  readonly during: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly count: SubscriptionRef.SubscriptionRef<number>;
};

const makeOccupied = Effect.map(SubscriptionRef.make(0), (count): Occupied => ({
  during: (work) => Effect.acquireUseRelease(SubscriptionRef.update(count, (held) => held + 1), () => work, () => SubscriptionRef.update(count, (held) => held - 1)),
  count,
}));

export const Occupied = Context.Reference<Occupied>("ownmcp/engine/Occupied", { defaultValue: () => Effect.runSync(makeOccupied) });

export const layerOccupied = Layer.effect(Occupied)(makeOccupied);

const tellAgain = Schedule.spaced("1 second");

const tellShell = Effect.gen(function* () {
  const { present, busy } = yield* ShellControl;
  if (!present) return;
  const { count } = yield* Occupied;
  const writes = yield* RunningWrites;
  const isBusy = Effect.zipWith(SubscriptionRef.get(count), SubscriptionRef.get(writes), (held, running) => held + running > 0);
  let taken: boolean | undefined;
  const tell = Effect.flatMap(isBusy, (now) => Effect.tap(busy(now), () => Effect.sync(() => void (taken = now))));
  yield* Stream.runForEach(Stream.merge(SubscriptionRef.changes(count), SubscriptionRef.changes(writes)), (running) =>
    Effect.flatMap(isBusy, (now) => (now !== taken || (running > 0 && !now) ? Effect.retry(tell, tellAgain) : Effect.void)),
  );
});

export const layerBusy = Layer.effectDiscard(Effect.forkScoped(tellShell));
