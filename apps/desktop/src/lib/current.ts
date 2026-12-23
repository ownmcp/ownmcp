import { Stream } from "effect";

const openedOrRunning = (phases: Stream.Stream<string>) => Stream.filter(Stream.map(phases, (phase, index) => index === 0 || phase === "running"), (due) => due);

export const rereads = (phases: Stream.Stream<string>) =>
  Stream.mergeAll([openedOrRunning(phases), Stream.fromEventListener(window, "focus"), Stream.drop(Stream.tick("60 seconds"), 1)], { concurrency: "unbounded" });
