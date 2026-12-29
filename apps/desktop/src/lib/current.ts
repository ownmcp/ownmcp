import { Effect, Queue, Stream } from "effect";
import { updating } from "./recovery.ts";
import { listenForStates } from "./shell.ts";

type Seen = { readonly phase: string; readonly read: boolean };

export const closing = "Closing OwnMCP";

export const waitingText = (phase: string) => {
  switch (phase) {
    case "starting":
    case "restarting":
      return "Starting OwnMCP";
    case "paused":
      return updating;
    case "stopping":
      return closing;
    default:
      return null;
  }
};

const eventsEvery = (interval: number) => Stream.callback<string | null>((queue) => {
  const again = () => Queue.offerUnsafe(queue, null);
  return Effect.all([
    listenForStates(({ phase }) => Queue.offerUnsafe(queue, phase)),
    Effect.acquireRelease(
      Effect.sync(() => window.addEventListener("focus", again)),
      () => Effect.sync(() => window.removeEventListener("focus", again)),
    ),
    Effect.acquireRelease(
      Effect.sync(() => setInterval(again, interval)),
      (timer) => Effect.sync(() => clearInterval(timer)),
    ),
  ]);
});

export const rereadsEvery = (interval: number) => eventsEvery(interval).pipe(
  Stream.chunks,
  Stream.mapAccum(
    (): Seen => ({ phase: "starting", read: false }),
    (seen, waiting) => {
      const phase = waiting.findLast((event) => event !== null) ?? seen.phase;
      const due = waitingText(phase) === null && (waiting.includes(null) || phase === "running" || phase === "stopped" || !seen.read);
      const waited = waiting.findLast((event) => event !== null && waitingText(event) !== null);
      return [{ phase, read: seen.read || due }, [...(seen.read && typeof waited === "string" ? [waited] : []), ...(due ? [phase] : [])]] as const;
    },
  ),
);

export const minute = 60_000;

export const rereads = rereadsEvery(minute);
