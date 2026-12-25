import { Effect, Queue, Stream } from "effect";
import { updating } from "./recovery.ts";
import { listenForStates } from "./shell.ts";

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
      const told = waiting.findLast((event) => event !== null);
      const phase = told ?? seen.phase;
      const waits = waitingText(phase) !== null;
      const due = !waits && (waiting.includes(null) || phase === "running" || phase === "stopped" || !seen.read);
      const outdated = waits && told !== undefined && seen.read;
      return [{ phase, read: seen.read || due }, due || outdated ? [phase] : []] as const;
    },
  ),
);

export const minute = 60_000;

export const rereads = rereadsEvery(minute);
