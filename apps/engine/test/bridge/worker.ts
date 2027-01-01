import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { windowsListing } from "@ownmcp.dev/browser/processes";
import { Effect, Exit, Schema, Scope } from "effect";
import { memoryKeeper } from "../../src/bridge/session.ts";
import { type RunningWorker, startWorker, type WorkerOptions } from "../../src/bridge/supervisor.ts";
import { workerMode } from "../../src/bridge/wire.ts";
import { scratch, type Environment } from "../harness.ts";
import type { BridgeLock } from "../../src/bridge/lock.ts";
import { answering, bridge, fetched, optionsOf, type Package, releaseOf } from "./library.ts";

export const workerProgram = { executable: process.execPath, args: ["--no-install", path.join(import.meta.dir, "worker-entry.ts"), workerMode] };

export type EntryOptions = { readonly starts?: string; readonly bridge?: "chat" | "person" | "probe" | "own" | "script" | "signing" | "reaching"; readonly service?: string; readonly reaches?: string; readonly mark?: string };

export const programWith = (options: EntryOptions) => ({ ...workerProgram, args: [...workerProgram.args, JSON.stringify(options)] });

export const withVariables = (variables: Environment, { executable, args }: typeof workerProgram = workerProgram) => ({ executable: process.execPath, args: [path.join(import.meta.dir, "with-variables.ts"), JSON.stringify(variables), executable, ...args] });

export const linesOf = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : []);

export const tried = `
const tried = (load) => {
  try {
    const found = load();
    return typeof found === "string" ? found : typeof found;
  } catch (error) {
    return error.code ?? String(error);
  }
};`;

export const appOf = (body: string, files: Package["files"] = {}): Package => ({ path: "node_modules/app", version: "1.0.0", files: { "index.js": body, "answer.wasm": answering(42), ...files } });

export const packagesAbsent = { required: ["MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "object", "MODULE_NOT_FOUND"], found: [], hasOwnRoot: true };

export const placeAt = (installation: string, { lock }: { readonly lock: BridgeLock }, options: Partial<WorkerOptions> = {}) => {
  const directory = path.join(installation, "accounts", "a");
  const worker: WorkerOptions = {
    library: optionsOf(installation, { lock }),
    id: bridge,
    binding: { account: "a", route: RouteId.make("linked"), generation: 1 },
    keeper: memoryKeeper().keeper,
    folders: { directory, assets: path.join(installation, "assets") },
    workingFolders: path.join(installation, "working"),
    program: workerProgram,
    ...options,
  };
  const file = (name: string) => path.join(directory, name);
  const told = (name = "report"): unknown => {
    const written = existsSync(file(`${name}.json`)) ? readFileSync(file(`${name}.json`), "utf8") : "";
    return written === "" ? undefined : JSON.parse(written);
  };
  return { installation, worker, file, told };
};

export const placeOf = async (packages: readonly [Package, ...Package[]], options: Partial<WorkerOptions> = {}, installation = scratch("worker")) => {
  const release = releaseOf(packages);
  const outcome = await fetched(installation, release);
  if (outcome !== "fetched") throw new Error(`The library was not fetched: ${outcome}`);
  return { ...placeAt(installation, release, options), release };
};

export const opened = async (options: WorkerOptions) => {
  const scope = Scope.makeUnsafe();
  const result = await Effect.runPromise(Effect.match(Scope.provide(Effect.tap(startWorker(options), ({ ready }) => ready), scope), { onSuccess: (worker): RunningWorker | string => worker, onFailure: ({ reason }) => reason }));
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  return { result, close };
};

export const outcomeOf = async (options: WorkerOptions) => {
  const { result, close } = await opened(options);
  await close();
  return typeof result === "string" ? result : "ready";
};

const births = new Map<number, string>();

const birthOf = (pid: number) => (process.platform === "win32" ? windowsListing().find((row) => row.pid === pid)?.created : undefined);

export const startLine = () => `${process.pid} ${birthOf(process.pid) ?? ""}\n`;

export const startedIn = (file: string) =>
  linesOf(file).map((line) => {
    const [pid, birth] = line.split(" ");
    if (birth) births.set(Number(pid), birth);
    return Number(pid);
  });

export const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const birth = births.get(pid);
  return birth === undefined || birthOf(pid) === birth;
};

export const settled = async (condition: () => boolean, ms = 10_000) => {
  for (const deadline = performance.now() + ms; performance.now() < deadline && !condition(); ) await Bun.sleep(20);
  return condition();
};

const Started = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }));

export const engineWith = async (packages: Parameters<typeof placeOf>[0]) => {
  const place = await placeOf(packages);
  const lockFile = path.join(place.installation, "lock.json");
  writeFileSync(lockFile, JSON.stringify(place.release.lock));
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "worker-engine.ts"), place.installation, lockFile], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const errors = child.stderr.text();
  const line = Promise.withResolvers<string>();
  const printed = (async () => {
    let text = "";
    for await (const part of child.stdout.pipeThrough(new TextDecoderStream())) {
      text += part;
      if (text.includes("\n")) line.resolve(text);
    }
    line.reject(new Error(`The engine ended before its worker was ready: ${await errors}`));
    return text;
  })();
  const stop = async () => {
    child.kill("SIGKILL");
    await child.exited;
  };
  return { ...place, engine: { output: async () => `${await printed}${await errors}` }, started: line.promise.then(Schema.decodeUnknownSync(Started)), stop };
};
