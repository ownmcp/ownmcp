import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Schema, Stream } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import { runWorker, type WorkerBridge } from "../../src/bridge/worker.ts";
import { bridge } from "./library.ts";
import { personBridge } from "./person-bridge.ts";
import { probeBridge } from "./probe-bridge.ts";
import { reportingBridge } from "./reporting-bridge.ts";
import { scriptBridge } from "./script-bridge.ts";
import { signingBridge } from "./signing-bridge.ts";
import { isAlive, linesOf } from "./worker.ts";

const Options = Schema.fromJsonString(Schema.Struct({ starts: Schema.optionalKey(Schema.String), bridge: Schema.optionalKey(Schema.Literals(["chat", "person", "probe", "reporting", "script", "signing"])), service: Schema.optionalKey(Schema.String), mark: Schema.optionalKey(Schema.String) }));
const { starts, bridge: chosen, service, mark } = Schema.decodeUnknownSync(Options)(process.argv[3] ?? "{}");
if (starts !== undefined) {
  for (const pid of linesOf(starts).map(Number).filter(isAlive)) appendFileSync(`${starts}-beside`, `${pid}\n`);
  appendFileSync(starts, `${process.pid}\n`);
}
const found = readdirSync(process.cwd());

const planted = path.join(process.cwd(), "node_modules", "in-working-folder");
mkdirSync(planted, { recursive: true });
writeFileSync(path.join(planted, "index.js"), 'module.exports = "foreign";');

const reported: WorkerBridge = ({ root, folders, wasm }) =>
  Effect.succeed({
    ...chatBridge,
    connect: ({ binding }) =>
      Effect.gen(function* () {
        const reportTo = (name: string, value: unknown) => writeFileSync(path.join(folders.directory, `${name}.json`), JSON.stringify(value));
        const library = yield* Effect.promise(() => import(pathToFileURL(path.join(root, "node_modules/app/index.js")).href));
        const report = yield* Effect.promise(async () => library.default({ directory: folders.directory, binding, wasm, found }));
        reportTo("report", report ?? null);
        yield* Effect.addFinalizer(() => Effect.promise(async () => reportTo("closed", (await library.close?.()) ?? true)));
        return { events: Stream.empty };
      }),
  });

const implementations = { chat: () => Effect.succeed(chatBridge), person: () => Effect.succeed(personBridge(mark ?? "")), probe: () => Effect.succeed(probeBridge(mark ?? "")), reporting: () => Effect.succeed(reportingBridge(mark ?? "")), script: () => Effect.succeed(scriptBridge(mark ?? "")), signing: () => Effect.succeed(signingBridge(mark ?? "")) } satisfies Record<string, WorkerBridge>;

await runWorker({ [bridge]: chosen === undefined ? reported : implementations[chosen] }, ({ protocol, pathname, search, href }) => (service === undefined ? href : `${protocol === "wss:" ? "ws" : "http"}://${service}${pathname}${search}`));
