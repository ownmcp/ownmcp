import { preface } from "@ownmcp/protocol/interface";
import { Clock, Duration, Effect, Schedule, Schema } from "effect";
import { type Endpoint, endpoint } from "./endpoint.ts";
import { DesktopAppNotRunning, EndpointAbsent, EndpointUnavailable, OutputUnread } from "./errors.ts";
import { DesktopApp } from "./launch.ts";
import { type Duplex, endMarker, paced, type Sleep, sleepOn } from "./session.ts";
import { dial } from "./transport.ts";
import { stdoutPipe } from "./windows/pipe.ts";

const startWindow = Duration.seconds(10);

const absentRetry = Schedule.spaced("100 millis");

const isAbsent = Schema.is(EndpointAbsent);

export type Reached = { readonly target: Endpoint; readonly duplex: Duplex };

const notRunning = () => Effect.fail(new DesktopAppNotRunning());

const connected = (target: Endpoint, inWindow: Effect.Effect<void, DesktopAppNotRunning>) =>
  dial(target).pipe(
    Effect.catchIf(isAbsent, () => Effect.andThen(Effect.andThen(inWindow, DesktopApp.use((app) => app.start)), Effect.retry(dial(target), { while: isAbsent, schedule: absentRetry }))),
    Effect.catchIf(isAbsent, notRunning),
    Effect.map((duplex): Reached => ({ target, duplex })),
  );

const within = <A, E, R>(work: Effect.Effect<A, E, R>, window: Duration.Duration) => Effect.raceFirst(Effect.andThen(Effect.sleep(window), notRunning), work);

export const reach = <E, R>(resolved: Effect.Effect<Endpoint, E, R>, window: Duration.Duration = startWindow) =>
  within(
    Effect.gen(function* () {
      const end = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(window);
      const inWindow = Effect.flatMap(Clock.monotonicTimeNanos, (now) => (now < end ? Effect.void : notRunning()));
      const target = yield* resolved;
      yield* inWindow;
      return yield* connected(target, inWindow);
    }),
    window,
  );

type Write = (bytes: Uint8Array) => Promise<void>;

const streamWrite: Write = (bytes) =>
  new Promise((resolve, reject) => {
    process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()));
  });

const stdout = (): Write => {
  process.stdout.on("error", () => undefined);
  return (process.platform === "win32" ? stdoutPipe() : undefined) ?? streamWrite;
};

const forwardInput = async (duplex: Duplex, profile: string | undefined, installation: string | undefined) => {
  await duplex.write(preface("mcp", profile, installation));
  for await (const chunk of process.stdin) await duplex.write(chunk);
  await duplex.write(Uint8Array.of(endMarker));
};

export const forwardOutput = async (readable: ReadableStream<Uint8Array>, write: Write, grace: number, sleep?: Sleep) => {
  try {
    for await (const chunk of readable) {
      const marker = chunk.indexOf(endMarker);
      if (!(await paced(write, marker === -1 ? chunk : chunk.subarray(0, marker), grace, sleep).catch(() => false))) return "unread";
      if (marker !== -1) return "ended";
    }
  } catch {
    return "lost";
  }
  return "lost";
};

export const stdio = Effect.fnUntraced(function* (grace: number, profile?: string, installation?: string) {
  const { target, duplex } = yield* Effect.acquireRelease(reach(endpoint), (reached) => Effect.sync(reached.duplex.destroy));
  forwardInput(duplex, profile, installation).catch(() => undefined);
  const sleep = sleepOn(yield* Effect.context<never>());
  const forwarded = yield* Effect.promise(() => forwardOutput(duplex.readable, stdout(), grace, sleep));
  if (forwarded === "lost") return yield* new EndpointUnavailable({ endpoint: target.path, reason: "the engine closed the connection before the session ended" });
  if (forwarded === "unread") return yield* new OutputUnread();
});
