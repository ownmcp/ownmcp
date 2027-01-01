import { appendFileSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Schema, Stream } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import { runWorker, type WorkerBridge } from "../../src/bridge/worker.ts";
import { bridge } from "./library.ts";
import { personBridge } from "./person-bridge.ts";
import { probeBridge } from "./probe-bridge.ts";
import { reachingBridge } from "./reaching-bridge.ts";
import { scriptBridge } from "./script-bridge.ts";
import { signingBridge } from "./signing-bridge.ts";
import { isAlive, startedIn, startLine } from "./worker.ts";

const Options = Schema.fromJsonString(Schema.Struct({ starts: Schema.optionalKey(Schema.String), bridge: Schema.optionalKey(Schema.Literals(["chat", "person", "probe", "own", "script", "signing", "reaching"])), service: Schema.optionalKey(Schema.String), reaches: Schema.optionalKey(Schema.String), mark: Schema.optionalKey(Schema.String) }));
const { starts, bridge: chosen, service, reaches, mark } = Schema.decodeUnknownSync(Options)(process.argv[3] ?? "{}");
if (starts !== undefined) {
  for (const pid of startedIn(starts).filter(isAlive)) appendFileSync(`${starts}-beside`, `${pid}\n`);
  appendFileSync(starts, startLine());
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

const own: WorkerBridge = ({ root, folders }) =>
  Effect.succeed({
    ...chatBridge,
    connect: () =>
      Effect.gen(function* () {
        const load = createRequire(path.join(process.cwd(), "index.js"));
        const required = ["in-working-folder", "ws", "node:path", path.join(planted, "index.js")].map((name) => {
          try {
            return typeof load(name);
          } catch (error) {
            return error instanceof Error && "code" in error ? error.code : String(error);
          }
        });
        yield* Effect.sync(() => writeFileSync(path.join(folders.directory, "report.json"), JSON.stringify({ required, found, hasOwnRoot: realpathSync(root) === realpathSync(process.cwd()) })));
        return { events: Stream.empty };
      }),
  });

const withLibrary = (open: WorkerBridge): WorkerBridge => (start) =>
  Effect.map(open(start), (opened) => ({ ...opened, capabilities: { ...opened.capabilities, library: { name: "app", version: "1.0.0", source: "https://registry.npmjs.org/app" } } }));

const implementations = { chat: withLibrary(() => Effect.succeed(chatBridge)), person: withLibrary(() => Effect.succeed(personBridge(mark ?? ""))), probe: withLibrary(() => Effect.succeed(probeBridge(mark ?? ""))), own, script: withLibrary(() => Effect.succeed(scriptBridge(mark ?? ""))), signing: withLibrary(() => Effect.succeed(signingBridge(mark ?? ""))), reaching: withLibrary(() => Effect.succeed(reachingBridge(mark ?? "", reaches ?? ""))) } satisfies Record<string, WorkerBridge>;

const toService = service === undefined ? undefined : (({ protocol, pathname, search }: URL) => Promise.resolve({ href: `${protocol === "wss:" ? "ws" : "http"}://${service}${pathname}${search}` }));

await runWorker({ [bridge]: chosen === undefined ? withLibrary(reported) : implementations[chosen] }, toService);
