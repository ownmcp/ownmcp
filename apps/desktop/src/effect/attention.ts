import { Effect, Queue, Stream } from "effect";

let signedOut = 0;
const watchers = new Set<(count: number) => void>();

export const setSignedOut = (count: number) => {
  signedOut = count;
  for (const watch of watchers) watch(count);
};

export const signedOutCounts = Stream.callback<number>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const watch = (count: number) => Queue.offerUnsafe(queue, count);
      watch(signedOut);
      watchers.add(watch);
      return watch;
    }),
    (watch) => Effect.sync(() => watchers.delete(watch)),
  ),
);
