import { mkdirSync, writeSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { privateFolder } from "../src/bridge/private-folder.ts";
import { mirrorLayout } from "../src/mirror-layout.ts";
import { fileCredentials, nativeCarrier } from "./mirror-start.ts";
import { began, scriptedBridge, withBridges } from "./scripted-steps.ts";

const [root = "", attempt = "", subject = "", account = "", halt = ""] = process.argv.slice(2);

const passed: Array<string> = [];
const tables = new Map<string, Set<string>>();
let isArmed = false;
let writes: string | undefined;

const killedAt = (place: string) => {
  if (halt !== place) return;
  writeSync(1, `killed ${place}`);
  process.kill(process.pid, "SIGKILL");
};

const around = <A>(what: string, run: () => A) => {
  if (!isArmed) return run();
  const name = `${what} #${passed.filter((held) => held.startsWith(`${what} #`)).length + 1}`;
  killedAt(`before ${name}`);
  const result = run();
  killedAt(`after ${name}`);
  passed.push(name);
  return result;
};

const executed = (file: string, statement: string) => {
  writes = undefined;
  const kind = file === mirrorLayout(root).fence ? "register" : file.startsWith(mirrorLayout(root).root) ? "store" : path.basename(file);
  const held = tables.get(file);
  if (/^(?:COMMIT|ROLLBACK)$/u.test(statement)) {
    tables.delete(file);
    if (statement === "COMMIT" && held !== undefined && held.size > 0) writes = `${kind}: ${[...held].join(" ")}`;
  } else if (statement.startsWith("BEGIN")) tables.set(file, new Set());
  else {
    const table = /^\s*(?:INSERT INTO|UPDATE|DELETE FROM)\s+"?(\w+)/iu.exec(statement)?.[1];
    if (table === undefined) return;
    if (held === undefined) writes = `${kind}: ${table}`;
    else held.add(table);
  }
};

const written = <A>(run: () => A) => (writes === undefined ? run() : around(writes, run));

const credentials = fileCredentials(root);

const fixture = {
  executed,
  credentials: { ...credentials, create: (...given: Parameters<typeof credentials.create>) => Effect.sync(() => around("key", () => Effect.runSync(credentials.create(...given)))) },
  carrier: {
    ...nativeCarrier,
    run: (...given: Parameters<typeof nativeCarrier.run>) => written(() => nativeCarrier.run(...given)),
    all: (...given: Parameters<typeof nativeCarrier.all>) => written(() => nativeCarrier.all(...given)),
    values: (...given: Parameters<typeof nativeCarrier.values>) => written(() => nativeCarrier.values(...given)),
  },
};

const script = scriptedBridge({ accounts: "several" });
const begin: typeof script.source.begin = (given) => Effect.andThen(Effect.sync(() => around("private folder", () => mkdirSync(privateFolder(root, given.folder), { recursive: true }))), script.source.begin(given));
const bridge = { ...script, source: { ...script.source, begin } };

await withBridges(
  "start-child",
  { relay: bridge },
  (world) =>
    Effect.gen(function* () {
      isArmed = true;
      const { run } = yield* world.begins(bridge, account === "" ? { integration: "relay" } : { account }, attempt);
      run.ends({ _tag: "Proven", identity: { authority: "relay.example", subject } });
      yield* world.word(attempt, "connected");
      isArmed = false;
    }),
  { root, at: began, fixture },
);
writeSync(1, JSON.stringify(passed));
