import path from "node:path";
import { Context, Effect } from "effect";
import { bareEnvironment } from "../bridge/worker-process.ts";
import { reachMode } from "./reach-mode.ts";

export type Ask = (paths: ReadonlyArray<string>, answered: (path: string) => void) => Promise<void>;

export type Reach = {
  readonly answers: (path: string) => Effect.Effect<boolean>;
  readonly whenAnswers: (path: string) => Effect.Effect<void>;
};

type Asked = { readonly since: number; readonly answer: Promise<void>; readonly resolve: () => void; isAnswered: boolean };

const mostHelpers = 4;

export const makeReach = (ask: Ask, { wait = 3000, freshFor = 1000 }: { readonly wait?: number; readonly freshFor?: number } = {}): Reach => {
  const known = new Map<string, Asked>();
  const next = new Set<string>();
  let helpers = 0;

  const answered = (path: string) => {
    const asked = known.get(path);
    if (asked === undefined || asked.isAnswered) return;
    asked.isAnswered = true;
    asked.resolve();
    setTimeout(() => known.delete(path), freshFor).unref();
  };

  const start = () => {
    if (next.size === 0 || helpers === mostHelpers) return;
    const paths = [...next];
    next.clear();
    helpers += 1;
    void ask(paths, answered)
      .catch(() => undefined)
      .then(() => {
        helpers -= 1;
        paths.forEach(answered);
        start();
      });
  };

  const askedFor = (path: string): Asked => {
    const held = known.get(path);
    if (held !== undefined) return held;
    const { promise, resolve } = Promise.withResolvers<void>();
    const asked: Asked = { since: Date.now(), answer: promise, resolve, isAnswered: false };
    known.set(path, asked);
    if (next.size === 0) queueMicrotask(() => setTimeout(start));
    next.add(path);
    return asked;
  };

  return {
    answers: (path) =>
      Effect.suspend(() => {
        const asked = askedFor(path);
        const left = asked.since + wait - Date.now();
        if (asked.isAnswered || left <= 0) return Effect.succeed(asked.isAnswered);
        return Effect.map(Effect.timeoutOption(Effect.promise(() => asked.answer), left), () => asked.isAnswered);
      }),
    whenAnswers: (path) => Effect.promise(() => askedFor(path).answer),
  };
};

export const askHelper =
  (program: ReadonlyArray<string>): Ask =>
  async (paths, answered) => {
    const child = Bun.spawn([...program, reachMode], { cwd: path.parse(program[0] ?? "").root, env: { ...bareEnvironment(), UV_THREADPOOL_SIZE: "64" }, stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true, detached: true });
    child.unref();
    child.stdin.write(`${JSON.stringify(paths)}\n`);
    await child.stdin.flush();
    const decoder = new TextDecoder();
    let held = "";
    for await (const piece of child.stdout) {
      const lines = `${held}${decoder.decode(piece, { stream: true })}`.split("\n");
      held = lines.pop() ?? "";
      for (const line of lines) {
        const file = paths[Number(line)];
        if (file !== undefined) answered(file);
      }
    }
  };

export const Reached = Context.Reference<Reach>("ownmcp/engine/Reached", { defaultValue: () => makeReach(askHelper([process.execPath])) });

export const silentAmong = (reach: Reach, paths: ReadonlyArray<string>): Effect.Effect<ReadonlySet<string>> =>
  Effect.map(
    Effect.forEach([...new Set(paths)], (file) => Effect.map(reach.answers(file), (answered) => (answered ? [] : [file])), { concurrency: "unbounded" }),
    (silent) => new Set(silent.flat()),
  );
