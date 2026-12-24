import { Stream } from "effect";
import { updating } from "./recovery.ts";

type Seen = { readonly phase: string; readonly read: boolean };

export const waitingText = (phase: string) => {
  switch (phase) {
    case "starting":
    case "restarting":
      return "Starting OwnMCP";
    case "paused":
      return updating;
    default:
      return null;
  }
};

export const rereads = (phases: Stream.Stream<string>) =>
  Stream.mergeAll([phases, Stream.as(Stream.fromEventListener(window, "focus"), null), Stream.as(Stream.drop(Stream.tick("60 seconds"), 1), null)], { concurrency: "unbounded" }).pipe(
    Stream.mapAccum(
      (): Seen => ({ phase: "starting", read: false }),
      (seen, changed) => {
        const phase = changed ?? seen.phase;
        const waits = waitingText(phase) !== null;
        const due = !waits && (changed === null || phase === "running" || phase === "stopped" || !seen.read);
        const outdated = waits && changed !== null && seen.read;
        return [{ phase, read: seen.read || due }, due || outdated ? [phase] : []] as const;
      },
    ),
  );
