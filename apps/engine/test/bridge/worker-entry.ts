import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { runWorker, type WorkerBridge } from "../../src/bridge/worker.ts";
import { bridge } from "./library.ts";

const [, , , starts] = process.argv;
if (starts !== undefined) appendFileSync(starts, `${process.pid}\n`);
const found = readdirSync(process.cwd());

const planted = path.join(process.cwd(), "node_modules", "in-working-folder");
mkdirSync(planted, { recursive: true });
writeFileSync(path.join(planted, "index.js"), 'module.exports = "foreign";');

const reported: WorkerBridge = ({ root, binding, folders, wasm }) =>
  Effect.gen(function* () {
    const reportTo = (name: string, value: unknown) => writeFileSync(path.join(folders.directory, `${name}.json`), JSON.stringify(value));
    const library = yield* Effect.promise(() => import(pathToFileURL(path.join(root, "node_modules/app/index.js")).href));
    const report = yield* Effect.promise(async () => library.default({ directory: folders.directory, binding, wasm, found }));
    reportTo("report", report ?? null);
    yield* Effect.addFinalizer(() => Effect.promise(async () => reportTo("closed", (await library.close?.()) ?? true)));
  });

await runWorker({ [bridge]: reported });
