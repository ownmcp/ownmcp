import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compiled, engineEntry, executable } from "../../build.ts";
import { type Package, withoutLibrary } from "../../test/bridge/library.ts";
import { reachedBy } from "../../test/bridge/reached.ts";
import { appOf, linesOf, outcomeOf, packagesAbsent, placeAt, placeOf, tried, withVariables, workerProgram } from "../../test/bridge/worker.ts";
import { isolatedEnvironment, run, scratch } from "../../test/harness.ts";
import { listVersions } from "../../../../release/public-suffixes.ts";
import { publicSuffixList } from "./public-suffix-list.ts";
import { workerMode } from "./wire.ts";

const absent = "ownmcp-absent-package";

const requestsOf = async (program: typeof workerProgram) => {
  let requests = 0;
  using registry = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => ((requests += 1), new Response("absent", { status: 404 })) });
  const variables = { BUN_CONFIG_REGISTRY: `http://127.0.0.1:${registry.port}`, BUN_INSTALL_CACHE_DIR: scratch("cache") };
  const { worker, told } = await placeOf([appOf(`export default () => import("${absent}").then(() => "loaded", () => "absent");`)], { program: withVariables(variables, program) });
  return { outcome: await outcomeOf(worker), told: told(), asked: requests > 0 };
};

describe("the worker of a compiled engine", () => {
  const folder = scratch("compiled");
  const binaries = { worker: path.join(folder, executable("worker")), engine: path.join(folder, executable("engine")) };

  beforeAll(async () => {
    await Promise.all([compiled(path.join(import.meta.dir, "../../test/bridge/worker-entry.ts"), binaries.worker), compiled(engineEntry, binaries.engine)]);
  }, 300_000);

  test("asks no registry for an absent package, where Bun with its installs on asks", async () => {
    const plain = { executable: process.execPath, args: workerProgram.args.map((argument) => (argument === "--no-install" ? "--install=fallback" : argument)) };
    expect({ compiled: await requestsOf({ executable: binaries.worker, args: [workerMode] }), plain: await requestsOf(plain) }).toEqual({
      compiled: { outcome: "ready", told: "absent", asked: false },
      plain: { outcome: "ready", told: "absent", asked: true },
    });
  }, 60_000);

  test("requires the packages of its tree alone", async () => {
    const installation = scratch("worker");
    const markers = path.join(installation, "markers");
    const stray = path.join(installation, "node_modules", "stray");
    mkdirSync(stray, { recursive: true });
    writeFileSync(path.join(stray, "index.js"), `require("node:fs").appendFileSync(${JSON.stringify(markers)}, "ran\\n");`);
    const placed: Package = { path: "node_modules/ws", version: "1.0.0", files: { "index.js": 'module.exports = "locked ws";' } };
    const body = `${tried}
module.exports = () => ["ws", "undici", "stray"].map((name) => tried(() => require(name)));`;
    const { worker, told } = await placeOf([appOf(body), placed], { program: { executable: binaries.worker, args: [workerMode] } }, installation);
    expect({ outcome: await outcomeOf(worker), told: told(), markers: linesOf(markers) }).toEqual({ outcome: "ready", told: ["locked ws", "MODULE_NOT_FOUND", "MODULE_NOT_FOUND"], markers: [] });
  }, 60_000);

  const refused = { outcome: "ready", tried: ["library: refused, refused, refused, refused", "connect: refused, refused"], requests: 0, isTouched: false };
  test.each([
    ["under a declared name", {}, refused],
    ["as a site that nobody confirmed", { site: "unconfirmed" }, refused],
    ["as a site that the person confirmed", { site: "confirmed" }, { outcome: "ready", tried: ["library: 200, refused, refused, refused", "connect: 200, opened"], requests: 3, isTouched: true }],
    ["under a shared name", { named: "https://*.github.io" }, { outcome: "shared name", tried: [], requests: 0, isTouched: false }],
    ["under every name", { named: "https://*" }, { outcome: "library", tried: [], requests: 0, isTouched: false }],
  ] as const)("reaches a server on this device %s: %p", async (_, asked, reached) => {
    expect(await reachedBy(binaries.engine, asked)).toEqual(reached);
  }, 60_000);

  test("gives a bridge the parts of Bun that no code of the engine names", async () => {
    const body = `export default async ({ wasm }) => ({
  http2: typeof (await import("node:http2")).connect,
  numbers: new Intl.NumberFormat("de").format(1234.5),
  plurals: new Intl.PluralRules("en").select(1),
  regions: new Intl.DisplayNames("en", { type: "region" }).of("DE"),
  serialized: (await import("node:v8")).deserialize((await import("node:v8")).serialize(42)),
  thread: await (async () => {
    const { Worker } = await import("node:worker_threads");
    const worker = new Worker("require('node:worker_threads').parentPort.postMessage(42)", { eval: true });
    const answer = await new Promise((resolve, reject) => worker.on("message", resolve).on("error", reject));
    await worker.terminate();
    return answer;
  })(),
  times: new Intl.RelativeTimeFormat("en").format(-1, "day"),
  vm: (await import("node:vm")).runInNewContext("40 + 2"),
  wasm: (await WebAssembly.instantiate(wasm[0].bytes)).instance.exports.answer(),
});`;
    const { worker, told } = await placeOf([appOf(body)], { program: { executable: binaries.worker, args: [workerMode] } });
    expect({ outcome: await outcomeOf(worker), told: told() }).toEqual({
      outcome: "ready",
      told: { http2: "function", numbers: "1.234,5", plurals: "one", regions: "Germany", serialized: 42, thread: 42, times: "1 day ago", vm: 42, wasm: 42 },
    });
  }, 60_000);

  test("requires no package for a bridge without a library", async () => {
    const { worker, told } = placeAt(scratch("worker"), withoutLibrary, { program: { executable: binaries.worker, args: [workerMode, JSON.stringify({ bridge: "own" })] } });
    expect({ outcome: await outcomeOf(worker), told: told() }).toEqual({ outcome: "ready", told: packagesAbsent });
  }, 60_000);

  test("has the day of its Public Suffix List as a text that the release check reads", async () => {
    const found = Buffer.from(await Bun.file(binaries.engine).arrayBuffer()).toString("latin1").match(listVersions);
    expect([...new Set(found)]).toEqual([publicSuffixList.match(listVersions)?.[0] ?? "no list"]);
  }, 60_000);

  test("is a mode of the engine that its help leaves out, and it refuses a bridge that the engine lacks", async () => {
    const { worker, told } = await placeOf([appOf("export default () => null;")], { program: { executable: binaries.engine, args: [workerMode] } });
    const help = await run([binaries.engine, "--help"], { env: isolatedEnvironment() });
    expect({ outcome: await outcomeOf(worker), told: told(), hasHelp: help.stdout.includes("daemon"), isNamed: `${help.stdout}${help.stderr}`.includes(workerMode) }).toEqual({ outcome: "unknown bridge", told: undefined, hasHelp: true, isNamed: false });
  }, 60_000);
});
