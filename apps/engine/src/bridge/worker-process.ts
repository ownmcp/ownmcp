import { Data, Duration, Effect, type Scope } from "effect";
import { system } from "../system.ts";

export type ProcessStart = { readonly executable: string; readonly args: readonly string[]; readonly directory: string; readonly hardEndMillis: number };

export type WorkerProcess = {
  readonly pid: number;
  readonly write: (bytes: Uint8Array) => Effect.Effect<void, PipeFailed>;
  readonly read: Effect.Effect<Uint8Array | undefined>;
  readonly exited: Effect.Effect<void>;
  readonly kill: Effect.Effect<void>;
};

export class NotStarted extends Data.TaggedError("NotStarted")<{ readonly cause: unknown }> {}
export class PipeFailed extends Data.TaggedError("PipeFailed")<{ readonly cause: unknown }> {}

type Opened = WorkerProcess & { readonly dispose: () => void };

const neededByWindows = ["SystemDrive", "SystemRoot", "windir"] as const;

export const bareEnvironment = (): Readonly<Record<string, string>> =>
  system !== "win32"
    ? {}
    : Object.fromEntries(
        neededByWindows.flatMap((name) => {
          const value = process.env[name];
          return value === undefined ? [] : [[name, value]];
        }),
      );

const pollEvery = Duration.millis(5);
const pipeFailed = (cause: unknown) => new PipeFailed({ cause });
const goneCodes: ReadonlySet<unknown> = new Set(["ESRCH", "EPERM"]);

const killGroup = (pid: number) => {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && goneCodes.has(error.code))) throw error;
  }
};

const inGroup = async ({ executable, args, directory }: ProcessStart): Promise<Opened> => {
  const child = Bun.spawn([executable, ...args], { cwd: directory, env: bareEnvironment(), stdin: "pipe", stdout: "pipe", stderr: "ignore", detached: true });
  const output = child.stdout.getReader();
  let isGone = false;
  const exited = child.exited.then(() => {
    killGroup(child.pid);
    isGone = true;
  });
  return {
    pid: child.pid,
    write: (bytes) =>
      Effect.tryPromise({
        try: async () => {
          await child.stdin.write(bytes);
          await child.stdin.flush();
        },
        catch: pipeFailed,
      }),
    read: Effect.orElseSucceed(Effect.tryPromise(async () => (await output.read()).value), () => undefined),
    exited: Effect.promise(() => exited),
    kill: Effect.sync(() => {
      if (!isGone) killGroup(child.pid);
    }),
    dispose: () => void output.cancel().catch(() => undefined),
  };
};

const inJob = async ({ executable, args, directory }: ProcessStart): Promise<Opened> => {
  const { launchInJob } = await import("@ownmcp.dev/browser/job");
  const job = launchInJob({ executable, args, environment: bareEnvironment(), pipes: "standard", directory });
  const poll = <A>(attempt: () => A | undefined): Effect.Effect<A, PipeFailed> =>
    Effect.gen(function* () {
      for (;;) {
        const found = yield* Effect.try({ try: attempt, catch: pipeFailed });
        if (found !== undefined) return found;
        yield* Effect.sleep(pollEvery);
      }
    });
  return {
    pid: job.pid,
    write: (bytes) => Effect.flatMap(Effect.try({ try: () => job.startWrite(bytes), catch: pipeFailed }), (writing) => Effect.onInterrupt(poll(() => writing.finished() || undefined), () => Effect.sync(writing.cancel))),
    read: Effect.map(Effect.orElseSucceed(poll(job.read), () => null), (data) => data ?? undefined),
    exited: Effect.orDie(poll(() => (job.alive() ? undefined : true))),
    kill: Effect.sync(job.terminate),
    dispose: job.dispose,
  };
};

export const startProcess = (start: ProcessStart): Effect.Effect<WorkerProcess, NotStarted, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({ try: () => (system === "win32" ? inJob : inGroup)(start), catch: (cause) => new NotStarted({ cause }) }),
    ({ kill, exited, dispose }) => kill.pipe(Effect.andThen(Effect.timeoutOption(Effect.interruptible(exited), Duration.millis(start.hardEndMillis))), Effect.ensuring(Effect.sync(dispose))),
  );
