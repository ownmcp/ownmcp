import path from "node:path";
import { Context, Effect } from "effect";
import { bareEnvironment } from "../bridge/worker-process.ts";
import { system } from "../system.ts";
import { reachMode, ready } from "./reach-mode.ts";

export type Told = { readonly ready: () => void; readonly answered: (path: string) => void; readonly gone: () => void };

export type Helper = { readonly ask: (path: string) => void; readonly end: () => void };

export type StartHelper = (told: Told) => Helper;

export type Reach = {
  readonly ready: Effect.Effect<void>;
  readonly answers: (path: string) => Effect.Effect<boolean>;
  readonly whenAnswers: (path: string) => Effect.Effect<void>;
};

type Running = { readonly helper: Helper; readonly ready: Promise<void> };

type Asked = { readonly from: Promise<number>; readonly answer: Promise<void>; readonly resolve: () => void; isAnswered: boolean };

const startWait = 10_000;

type Waits = { readonly wait?: number; readonly freshFor?: number; readonly idle?: number };

export const makeReach = (start: StartHelper, { wait = 3000, freshFor = 100, idle = 90_000 }: Waits = {}): Reach => {
  const known = new Map<string, Asked>();
  let current: Running | undefined;
  let rest: ReturnType<typeof setTimeout> | undefined;

  const restLater = () => {
    clearTimeout(rest);
    rest = setTimeout(() => {
      const resting = current;
      current = undefined;
      resting?.helper.end();
    }, idle);
    rest.unref();
  };

  const answered = (path: string) => {
    const asked = known.get(path);
    if (asked === undefined || asked.isAnswered) return;
    asked.isAnswered = true;
    asked.resolve();
    setTimeout(() => known.delete(path), freshFor).unref();
    if (known.values().every(({ isAnswered }) => isAnswered)) restLater();
  };

  const running = (): Running => {
    if (current !== undefined) return current;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, startWait).unref();
    const gone = () => {
      resolve();
      if (current !== started) return;
      current = undefined;
      for (const path of [...known.keys()]) answered(path);
    };
    const started = { helper: start({ ready: resolve, answered, gone }), ready: promise };
    current = started;
    return started;
  };

  const askedFor = (path: string): Asked => {
    const held = known.get(path);
    if (held !== undefined) return held;
    const { helper, ready } = running();
    const { promise, resolve } = Promise.withResolvers<void>();
    const asked: Asked = { from: ready.then(() => Date.now()), answer: promise, resolve, isAnswered: false };
    known.set(path, asked);
    clearTimeout(rest);
    helper.ask(path);
    return asked;
  };

  const answersWithin = (path: string) =>
    Effect.gen(function* () {
      const asked = askedFor(path);
      const left = (yield* Effect.promise(() => asked.from)) + wait - Date.now();
      if (!asked.isAnswered && left > 0) yield* Effect.timeoutOption(Effect.promise(() => asked.answer), left);
      return asked.isAnswered;
    });

  return {
    ready: Effect.promise(() => {
      const { ready } = running();
      if (known.size === 0) restLater();
      return ready;
    }),
    answers: (file) => Effect.flatMap(answersWithin(path.dirname(file)), (answered) => (answered ? answersWithin(file) : Effect.succeed(false))),
    whenAnswers: (file) => Effect.andThen(Effect.promise(() => askedFor(path.dirname(file)).answer), Effect.promise(() => askedFor(file).answer)),
  };
};

const linesFrom = async (stream: ReadableStream<Uint8Array>, use: (line: string) => void) => {
  const decoder = new TextDecoder();
  let held = "";
  for await (const piece of stream) {
    const lines = `${held}${decoder.decode(piece, { stream: true })}`.split("\n");
    held = lines.pop() ?? "";
    for (const line of lines) use(line);
  }
};

const mostThreads = system === "win32" ? 32 : 256;

export const helperOf =
  (program: ReadonlyArray<string>): StartHelper =>
  (told) => {
    try {
      const child = Bun.spawn([...program, reachMode], { cwd: path.parse(program[0] ?? "").root, env: { ...bareEnvironment(), UV_THREADPOOL_SIZE: String(mostThreads) }, stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true, detached: true });
      child.unref();
      const paths = new Map<string, string>();
      let last = 0;
      void linesFrom(child.stdout, (line) => {
        if (line === ready) return told.ready();
        const file = paths.get(line);
        paths.delete(line);
        if (file !== undefined) told.answered(file);
      })
        .catch(() => undefined)
        .then(told.gone);
      const tell = async (line: string) => {
        await Promise.all([child.stdin.write(line), child.stdin.flush()]);
      };
      const end = async () => child.stdin.end();
      return {
        ask: (file) => {
          last += 1;
          paths.set(String(last), file);
          void tell(`${last} ${JSON.stringify(file)}\n`).catch(() => undefined);
        },
        end: () => void end().catch(() => undefined),
      };
    } catch {
      queueMicrotask(told.gone);
      return { ask: () => undefined, end: () => undefined };
    }
  };

export const Reached = Context.Reference<Reach>("ownmcp/engine/Reached", { defaultValue: () => makeReach(helperOf([process.execPath])) });

export const silentAmong = (reach: Reach, paths: ReadonlyArray<string>): Effect.Effect<ReadonlySet<string>> =>
  Effect.map(
    Effect.forEach([...new Set(paths)], (file) => Effect.map(reach.answers(file), (answered) => (answered ? [] : [file])), { concurrency: "unbounded" }),
    (silent) => new Set(silent.flat()),
  );
