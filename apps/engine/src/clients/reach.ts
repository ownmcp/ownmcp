import path from "node:path";
import { Context, Effect } from "effect";
import { bareEnvironment } from "../bridge/worker-process.ts";
import { system } from "../system.ts";
import { proof, reachMode, ready } from "./reach-mode.ts";

export type Told = { readonly ready: () => void; readonly answered: (path: string) => void; readonly gone: () => void };

export type Helper = { readonly ask: (path: string) => void; readonly end: () => void };

export type StartHelper = (told: Told) => Helper;

export type Reach = {
  readonly ready: Effect.Effect<void>;
  readonly answers: (path: string) => Effect.Effect<boolean>;
  readonly whenAnswers: (path: string) => Effect.Effect<void>;
  readonly askAgain: (path: string) => Effect.Effect<void>;
};

type Running = { helper: Helper | undefined; readonly ready: Promise<void>; isReady: boolean; isProving: boolean; repeats: number };

type Asked = { from: Promise<number>; readonly answer: Promise<void>; readonly resolve: () => void; by: Running | undefined; at: number; isAnswered: boolean; isSilent: boolean; isLost: boolean; pause: number; timer: ReturnType<typeof setTimeout> | undefined };

const startWait = 10_000;

const longestPause = 24 * 60 * 60 * 1000;

const mostThreads = system === "win32" ? 40 : 256;

const mostRepeats = Math.floor(mostThreads / 5);

type Waits = { readonly wait?: number; readonly freshFor?: number; readonly idle?: number; readonly again?: number; readonly between?: number; readonly repeats?: number };

const later = (after: number, use: () => void) => {
  const timer = setTimeout(use, after);
  timer.unref();
  return timer;
};

export const makeReach = (start: StartHelper, { wait = 3000, freshFor = 100, idle = 90_000, again = 30_000, between = 10_000, repeats = mostRepeats }: Waits = {}): Reach => {
  const known = new Map<string, Asked>();
  let current: Running | undefined;
  let rest: ReturnType<typeof setTimeout> | undefined;

  const restLater = () => {
    clearTimeout(rest);
    rest = later(idle, () => {
      const resting = current;
      current = undefined;
      resting?.helper?.end();
    });
  };

  const answered = (path: string) => {
    const asked = known.get(path);
    if (asked === undefined || asked.isAnswered) return;
    asked.isAnswered = true;
    clearTimeout(asked.timer);
    asked.resolve();
    later(freshFor, () => known.delete(path));
    if (known.values().every(({ isAnswered }) => isAnswered)) restLater();
  };

  const lost = (gone: Running, isAskedAgain = gone.isReady) => {
    if (current !== gone) return;
    current = undefined;
    for (const [path, asked] of [...known]) {
      if (asked.isAnswered) continue;
      if (isAskedAgain && !asked.isLost) {
        asked.isLost = true;
        ask(path, asked);
      } else if (!asked.isSilent) answered(path);
    }
  };

  const running = (): Running => {
    if (current !== undefined) return current;
    const { promise, resolve } = Promise.withResolvers<void>();
    later(startWait, resolve);
    const started: Running = { helper: undefined, ready: promise, isReady: false, isProving: false, repeats: 0 };
    current = started;
    started.helper = start({
      ready: () => {
        started.isReady = true;
        resolve();
      },
      answered: (path) => {
        if (path === proof) started.isProving = false;
        else if (current === started) answered(path);
      },
      gone: () => {
        resolve();
        lost(started);
      },
    });
    return started;
  };

  const prove = (by: Running) => {
    if (current !== by || by.isProving) return;
    by.isProving = true;
    by.helper?.ask(proof);
    later(wait, () => {
      if (!by.isProving) return;
      lost(by, true);
      by.helper?.end();
    });
  };

  const renew = (used: Running) => {
    current = undefined;
    for (const [path, asked] of [...known]) if (!asked.isAnswered) ask(path, asked);
    used.helper?.end();
  };

  const ask = (path: string, asked: Asked) => {
    if (current !== undefined && asked.by === current) {
      if (current.repeats >= repeats) return renew(current);
      current.repeats += 1;
    }
    const by = running();
    asked.by = by;
    asked.at = performance.now();
    clearTimeout(rest);
    clearTimeout(asked.timer);
    by.helper?.ask(path);
    void by.ready.then(() => {
      if (asked.isAnswered || asked.by !== by) return;
      asked.timer = later(wait, () => {
        asked.isSilent = true;
        asked.timer = later(asked.pause, () => ask(path, asked));
        asked.pause = Math.min(asked.pause * 2, longestPause);
        prove(by);
      });
    });
  };

  const askedFor = (path: string): Asked => {
    const held = known.get(path);
    if (held !== undefined) return held;
    const { promise, resolve } = Promise.withResolvers<void>();
    const asked: Asked = { from: running().ready.then(() => performance.now()), answer: promise, resolve, by: undefined, at: 0, isAnswered: false, isSilent: false, isLost: false, pause: again, timer: undefined };
    known.set(path, asked);
    ask(path, asked);
    return asked;
  };

  const answersWithin = (path: string) =>
    Effect.gen(function* () {
      const asked = askedFor(path);
      const left = (yield* Effect.promise(() => asked.from)) + wait - performance.now();
      if (!asked.isAnswered && left > 0) yield* Effect.timeoutOption(Effect.promise(() => asked.answer), left);
      return asked.isAnswered;
    });

  const askedAgain = (path: string) => {
    const asked = known.get(path);
    if (asked === undefined || asked.isAnswered || performance.now() - asked.at < between) return;
    ask(path, asked);
    asked.from = running().ready.then(() => performance.now());
  };

  return {
    ready: Effect.promise(() => {
      const { ready } = running();
      if (known.size === 0) restLater();
      return ready;
    }),
    answers: (file) => Effect.flatMap(answersWithin(path.dirname(file)), (answered) => (answered ? answersWithin(file) : Effect.succeed(false))),
    whenAnswers: (file) => Effect.andThen(Effect.promise(() => askedFor(path.dirname(file)).answer), Effect.promise(() => askedFor(file).answer)),
    askAgain: (file) => Effect.sync(() => [path.dirname(file), file].forEach(askedAgain)),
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

export const helperOf =
  (program: ReadonlyArray<string>): StartHelper =>
  (told) => {
    try {
      const child = Bun.spawn([...program, reachMode], { cwd: path.parse(program[0] ?? "").root, env: { ...bareEnvironment(), UV_THREADPOOL_SIZE: String(mostThreads) }, stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true, detached: true });
      child.unref();
      const paths = new Map<string, string>();
      const newest = new Map<string, string>();
      let last = 0;
      void linesFrom(child.stdout, (line) => {
        if (line === ready) return told.ready();
        const file = paths.get(line);
        paths.delete(line);
        if (file === undefined || newest.get(file) !== line) return;
        newest.delete(file);
        told.answered(file);
      })
        .catch(() => undefined)
        .then(told.gone);
      const tell = async (line: string) => {
        await Promise.all([child.stdin.write(line), child.stdin.flush()]);
      };
      return {
        ask: (file) => {
          last += 1;
          const question = String(last);
          paths.set(question, file);
          newest.set(file, question);
          void tell(`${question} ${JSON.stringify(file)}\n`).catch(() => undefined);
        },
        end: () => child.kill("SIGKILL"),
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
