import { fencePreface, newFenceToken, preface } from "@ownmcp.dev/protocol/interface";
import { Clock, Duration, Effect, Schedule, Schema } from "effect";
import { fencedOutput, type Handoff, pairingWindow } from "./control-link.ts";
import { type Endpoint, endpoint } from "./endpoint.ts";
import { DesktopAppNotRunning, EndpointAbsent, EndpointUnavailable, InputEnded, OutputUnread } from "./errors.ts";
import { DesktopApp } from "./launch.ts";
import { type Duplex, endMarker, paced, type Sleep, sleepOn } from "./session.ts";
import { dial } from "./transport.ts";
import { stdoutPipe } from "./windows/pipe.ts";

const stdioWindow = pairingWindow;

export const commandWindow = Duration.seconds(30);

const absentRetry = Schedule.spaced("100 millis");

const isAbsent = Schema.is(EndpointAbsent);

export type Reached = { readonly target: Endpoint; readonly duplex: Duplex };

const notRunning = () => Effect.fail(new DesktopAppNotRunning());

const connected = (target: Endpoint, window: Duration.Duration, inWindow: Effect.Effect<void, DesktopAppNotRunning>, callerLeft: Effect.Effect<never, InputEnded>) =>
  dial(target).pipe(
    Effect.catchIf(isAbsent, () => Effect.andThen(Effect.andThen(inWindow, DesktopApp.use((app) => app.start(window))), Effect.raceFirst(callerLeft, Effect.retry(dial(target), { while: isAbsent, schedule: absentRetry })))),
    Effect.catchIf(isAbsent, notRunning),
    Effect.map((duplex): Reached => ({ target, duplex })),
  );

const within = <A, E, R>(work: Effect.Effect<A, E, R>, window: Duration.Duration) => Effect.raceFirst(Effect.andThen(Effect.sleep(window), notRunning), work);

export const reach = <E, R>(resolved: Effect.Effect<Endpoint, E, R>, window: Duration.Duration = stdioWindow, callerLeft: Effect.Effect<never, InputEnded> = Effect.never) =>
  Effect.flatMap(resolved, (target) =>
    within(
      Effect.gen(function* () {
        const end = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(window);
        return yield* connected(target, window, Effect.flatMap(Clock.monotonicTimeNanos, (now) => (now < end ? Effect.void : notRunning())), callerLeft);
      }),
      window,
    ),
  );

type Write = (bytes: Uint8Array) => Promise<void>;

const streamWrite: Handoff = (bytes) =>
  new Promise((resolve, reject) => {
    process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()));
  });

const stdout = (): Handoff => {
  process.stdout.on("error", () => undefined);
  return (process.platform === "win32" ? stdoutPipe() : undefined) ?? streamWrite;
};

export const readAhead = (source: AsyncIterable<Uint8Array>) => {
  const held: Uint8Array[] = [];
  let write: Write = async (chunk) => void held.push(chunk);
  const read = (async () => {
    for await (const chunk of source) await write(chunk);
  })();
  return {
    ended: read.catch(() => undefined),
    forward: async (to: Write) => {
      const flushed = (async () => {
        for (const chunk of held.splice(0)) await to(chunk);
      })();
      write = async (chunk) => {
        await flushed;
        await to(chunk);
      };
      await flushed;
      await read;
    },
  };
};

const forwardInput = async (input: ReturnType<typeof readAhead>, duplex: Duplex, profile: string | undefined, installation: string | undefined, fence: string) => {
  await duplex.write(preface("mcp", profile, installation, fence));
  await input.forward((chunk) => duplex.write(chunk));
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

const linked = (target: Endpoint, fence: string) =>
  dial(target).pipe(
    Effect.retry(absentRetry),
    Effect.tap((link) => Effect.tryPromise(() => link.write(fencePreface(fence)))),
    Effect.timeout(stdioWindow),
  );

export const stdio = Effect.fnUntraced(function* (grace: number, profile?: string, installation?: string) {
  const input = readAhead(process.stdin);
  const callerLeft = Effect.andThen(Effect.promise(() => input.ended), Effect.fail(new InputEnded()));
  const { target, duplex } = yield* Effect.acquireRelease(reach(endpoint, stdioWindow, callerLeft), (reached) => Effect.sync(reached.duplex.destroy));
  const fence = newFenceToken();
  forwardInput(input, duplex, profile, installation, fence).catch(() => undefined);
  const sleep = sleepOn(yield* Effect.context<never>());
  const output = fencedOutput(stdout(), sleep);
  yield* Effect.forkScoped(Effect.ignore(Effect.flatMap(linked(target, fence), (link) => Effect.promise(() => output.follow(link)))));
  const forwarded = yield* Effect.raceFirst(
    Effect.promise(() => forwardOutput(duplex.readable, output.hand, grace, sleep)),
    Effect.promise(() => output.stopped),
  );
  if (forwarded === "lost") return yield* new EndpointUnavailable({ endpoint: target.path, reason: "the engine closed the connection before the session ended" });
  if (forwarded === "unread") return yield* new OutputUnread();
});
