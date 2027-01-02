import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Schema } from "effect";
import { scratch } from "../../test/harness.ts";
import { bridge, withoutLibrary } from "../../test/bridge/library.ts";
import { appOf, engineWith, isAlive, linesOf, opened, outcomeOf, packagesAbsent, placeAt, placeOf, programWith, settled, startedIn, workerProgram } from "../../test/bridge/worker.ts";
import type { RunningWorker } from "./supervisor.ts";
import { engineFrame, workerFrame } from "./wire.ts";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";

const quiet = "export default () => null;";
const canary = "canary-of-a-message";

const counted = (starts: string) => ({ program: { ...workerProgram, args: [...workerProgram.args, JSON.stringify({ starts })] } });
const lastOf = async (result: RunningWorker | string) => (typeof result === "string" ? result : { end: await Effect.runPromise(result.end), isAlive: isAlive(result.pid) });

describe("the start of a worker", () => {
  const planted = { BUN_BE_BUN: "0", BUN_OPTIONS: "--smol", NODE_PATH: "/nowhere", NODE_OPTIONS: "--no-warnings", HTTP_PROXY: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9", OWNMCP_SECRET: "secret" };
  const before = Object.keys(planted).map((name) => [name, process.env[name]] as const);
  afterEach(() => {
    for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });

  test("hands over the binding and the checked WASM bytes, and no variable, name or folder of the engine", async () => {
    const large = crypto.getRandomValues(new Uint8Array(65_536));
    const module = new Uint8Array(20 * large.length + 3);
    for (let from = 0; from < module.length; from += large.length) module.set(large.subarray(0, module.length - from), from);
    module.set([1, 2, 3], module.length - 3);
    const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const body = `import { createHash } from "node:crypto";
export default ({ binding, wasm, found }) => ({
  binding,
  wasm: wasm.map(({ member, bytes }) => [member, createHash("sha256").update(bytes).digest("hex")]),
  found,
  folder: process.cwd(),
  variables: Object.keys(process.env),
  args: process.argv.slice(2),
});`;
    const { worker, told, installation } = await placeOf([appOf(body, { "large.wasm": module })]);
    Object.assign(process.env, planted);
    expect(await outcomeOf(worker)).toBe("ready");
    const Told = Schema.Struct({ binding: Schema.Unknown, wasm: Schema.Array(Schema.Tuple([Schema.String, Schema.String])), found: Schema.Array(Schema.String), folder: Schema.String, variables: Schema.Array(Schema.String), args: Schema.Array(Schema.String) });
    const { wasm, folder, variables, ...rest } = Schema.decodeUnknownSync(Told)(told());
    const needed = new Set(["systemdrive", "systemroot", "windir", "__cf_user_text_encoding"]);
    expect({ ...rest, wasm: new Map(wasm).get("large.wasm"), variables: variables.filter((name) => !needed.has(name.toLowerCase())) }).toEqual({
      binding: { account: "a", route: "linked", generation: 1 },
      found: [],
      args: ["bridge-worker"],
      wasm: hash(module),
      variables: [],
    });
    expect({ isGone: !existsSync(folder), left: readdirSync(path.join(installation, "working")) }).toEqual({ isGone: true, left: [] });
  }, 60_000);

  const changes: readonly (readonly [string, string, string | Uint8Array])[] = [
    ["file", "index.js", quiet],
    ["WASM byte", "answer.wasm", Uint8Array.of(0)],
  ];
  test.each(changes)("a changed %s after an earlier start stops the next one before a process runs", async (_, name, bytes) => {
    const marks = scratch("marks");
    const [starts, evaluated] = [path.join(marks, "starts"), path.join(marks, "evaluated")];
    const { worker, installation } = await placeOf([appOf(`import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(evaluated)}, "ran\\n"); ${quiet}`)], counted(starts));
    const first = await outcomeOf(worker);
    const folder = path.join(installation, "bridges", bridge);
    const [tree = ""] = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    writeFileSync(path.join(folder, tree, "node_modules", "app", name), bytes);
    const second = await outcomeOf(worker);
    expect({ first, second, starts: linesOf(starts).length, evaluated: linesOf(evaluated).length }).toEqual({ first: "ready", second: "changed file", starts: 1, evaluated: 1 });
  }, 60_000);

  const failures: readonly (readonly [string, string, string])[] = [
    ["throws", `throw new Error("${canary}");`, "library"],
    ["fails later in its start", `export default () => new Promise((_, reject) => setTimeout(reject, 20, new Error("${canary}")));`, "library"],
    ["fails outside of its start", `setTimeout(() => { throw new Error("${canary}"); }, 20); export default () => new Promise(() => {});`, "library"],
    ["leaves a rejection of its start alone", `Promise.reject(new Error("${canary}")); export default () => new Promise(() => {});`, "library"],
    ["says that it ended before it was ready", `import { writeSync } from "node:fs"; writeSync(1, Buffer.from("${Buffer.from(workerFrame({ _tag: "Ended" })).toString("base64")}", "base64")); export default () => new Promise(() => {});`, "broken frame"],
    ["ends its process", "process.exit(3);", "exited"],
    ["ends its process and leaves another one on its pipes", `import { spawn } from "node:child_process"; spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" }); process.exit(3);`, "exited"],
    ["ends its process and leaves one of another group on its pipes", `import { spawn } from "node:child_process"; spawn(process.execPath, ["-e", "setTimeout(() => {}, 6000)"], { stdio: "inherit", detached: true }); process.exit(3);`, "exited"],
    ["never finishes its start", "export default () => new Promise(() => {});", "too late"],
    ["holds the thread in its start", "for (;;);", "too late"],
  ];
  test.each(failures)("a library that %s gives a fixed reason, and its process is gone", async (_, body, reason) => {
    const starts = path.join(scratch("marks"), "starts");
    const { worker } = await placeOf([appOf(body)], { ...counted(starts), limits: reason === "too late" ? { readyMillis: 10_000 } : {} });
    const { result, close } = await opened(worker);
    const pids = startedIn(starts);
    expect({ result, started: pids.length, alive: pids.filter(isAlive) }).toEqual({ result: reason, started: 1, alive: [] });
    await close();
  }, 60_000);

  test("without a program of its own runs the engine from its source, which has no such bridge", async () => {
    const { worker: { program, ...worker } } = await placeOf([appOf(quiet)]);
    expect({ outcome: await outcomeOf(worker), program: program?.args.length }).toEqual({ outcome: "unknown bridge", program: 3 });
  }, 60_000);

  test("a program that is absent gives a fixed reason", async () => {
    const { worker } = await placeOf([appOf(quiet)], { program: { executable: path.join(scratch("none"), "absent"), args: [] } });
    expect(await outcomeOf(worker)).toBe("not started");
  }, 60_000);

  test("a lock that cannot be taken gives a fixed reason, and the library never runs", async () => {
    const { worker, file, told } = await placeOf([appOf(quiet)]);
    mkdirSync(file("writer.lock"), { recursive: true });
    expect({ outcome: await outcomeOf(worker), told: told() }).toEqual({ outcome: "lock unknown", told: undefined });
  }, 60_000);
});

describe("a bridge without a library", () => {
  test("starts without a tree, and requires no package from anywhere", async () => {
    const { worker, told, installation } = placeAt(scratch("worker"), withoutLibrary, { program: programWith({ bridge: "own" }) });
    expect({ outcome: await outcomeOf(worker), told: told(), hasTree: existsSync(path.join(installation, "bridges")) }).toEqual({ outcome: "ready", told: packagesAbsent, hasTree: false });
  }, 60_000);

  test("connects only if the lock and its capabilities agree", async () => {
    const lacking = await placeOf([appOf(quiet)], { program: programWith({ bridge: "own" }) });
    const unexpected = placeAt(scratch("worker"), withoutLibrary, { program: programWith({ bridge: "probe" }) });
    const outcomes = [await outcomeOf(lacking.worker), await outcomeOf(unexpected.worker)];
    expect({ outcomes, told: lacking.told() }).toEqual({ outcomes: ["other library", "other library"], told: undefined });
  }, 60_000);

  test("whose library has no source ends before its library is compared with the lock", async () => {
    const { worker } = placeAt(scratch("worker"), withoutLibrary, { program: programWith({ bridge: "sourceless" }) });
    expect(await outcomeOf(worker)).toBe("library");
  }, 60_000);
});

describe("a broken frame from the engine", () => {
  const start = (size: number) =>
    engineFrame({ _tag: "Start", id: bridge, root: "/", placements: [], purpose: { _tag: "Connect", binding: { account: "a", route: RouteId.make("r"), generation: 1 }, folders: { directory: "/", assets: "/" }, lockMillis: 0 }, wasm: [{ placement: "node_modules/app", member: "a.wasm", size }] });
  const cases: readonly (readonly [string, readonly Uint8Array[]])[] = [
    ["a text", [Buffer.from(canary)]],
    ["an end before the start", [engineFrame({ _tag: "End" })]],
    ["more WASM bytes than named", [start(2), engineFrame({ _tag: "Piece", bytes: new Uint8Array(3) })]],
  ];
  test.each(cases)("%s ends the worker with one fixed answer", async (_, frames) => {
    const child = Bun.spawn([workerProgram.executable, ...workerProgram.args], { cwd: scratch("worker"), env: {}, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    for (const frame of frames) await child.stdin.write(frame);
    await child.stdin.flush();
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const [output, errors] = await Promise.all([child.stdout.bytes(), child.stderr.text(), child.exited]);
    clearTimeout(timer);
    expect({ output: Buffer.from(output).toString(), errors }).toEqual({ output: Buffer.from(workerFrame({ _tag: "Failed", reason: "broken frame" })).toString(), errors: "" });
  }, 60_000);
});

describe("the output of a library", () => {
  const speaking = `
const speak = () => {
  for (const name of ["log", "error", "warn", "info", "debug", "dir", "table", "trace"]) console[name]("${canary}");
  process.stderr.write("${canary}");
  return new Promise((resolve) => process.stdout.write("${canary}", resolve));
};
speak();
export default async () => { await speak(); return "spoke"; };
export const close = async () => { await speak(); return "closed"; };`;

  test("to the console, the standard output and the standard error reaches no frame", async () => {
    const { worker, told } = await placeOf([appOf(speaking)]);
    const { result, close } = await opened(worker);
    await close();
    expect({ last: await lastOf(result), told: told(), closed: told("closed") }).toEqual({ last: { end: "ended", isAlive: false }, told: "spoke", closed: "closed" });
  }, 60_000);

  test("reaches no output of the engine", async () => {
    const { engine, started, stop } = await engineWith([appOf(speaking)]);
    const { pid } = await started;
    await stop();
    expect({ output: await engine.output(), isGone: await settled(() => !isAlive(pid)) }).toEqual({ output: `${JSON.stringify({ pid })}\nbridge worker of account a started 0\nbridge worker of account a is ready 0\n`, isGone: true });
  }, 60_000);

  test("straight to the pipe before the start is done is a broken frame", async () => {
    const { worker } = await placeOf([appOf(`import { writeSync } from "node:fs"; writeSync(1, "${canary}"); ${quiet}`)]);
    expect(await outcomeOf(worker)).toBe("broken frame");
  }, 60_000);

  test("straight to the pipe later ends the worker as a broken frame", async () => {
    const { worker } = await placeOf([appOf(`import { writeSync } from "node:fs"; export default () => void setTimeout(() => writeSync(1, "${canary}"), 200);`)]);
    const { result, close } = await opened(worker);
    expect(await lastOf(result)).toEqual({ end: "broken frame", isAlive: false });
    await close();
  }, 60_000);
});
