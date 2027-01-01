import { cpSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { Schema } from "effect";
import { row, run, scratch, script, verdict } from "../harness.ts";
import { Rows } from "./journey.ts";

const root = path.resolve(import.meta.dir, "..", "..", "..", "..");

const own = ["fixtures/chat/bridge.ts", "fixtures/chat/capabilities.json", "fixtures/chat/happening.ts", "fixtures/chat/service.ts", "fixtures/chat/time.ts", "apps/engine/test/bridge/harness.ts", "apps/engine/test/bridge/journey.ts", "apps/engine/test/bridge/own-writes.ts"];

const decodeSeen = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ sdk: Schema.String, rows: Rows })));

const ended = async (command: ReadonlyArray<string>, cwd: string) => {
  const { exitCode, stdout, stderr } = await run([process.execPath, ...command], { cwd, timeoutMs: 120_000 });
  if (exitCode !== 0) throw new Error(`bun ${command.join(" ")} ended with ${exitCode}: ${stdout}${stderr}`);
  return stdout.trim();
};

await script(async () => {
  const outside = realpathSync(scratch("bridge"));
  const archive = path.basename(await ended(["pm", "pack", "--quiet", "--ignore-scripts", "--destination", outside], path.join(root, "packages", "bridge-sdk")));
  await Bun.write(path.join(outside, "package.json"), JSON.stringify({ name: "outside", private: true, type: "module", dependencies: { "@ownmcp.dev/bridge-sdk": `file:./${archive}`, effect: "4.2.0" } }));
  for (const file of own) {
    mkdirSync(path.dirname(path.join(outside, file)), { recursive: true });
    cpSync(path.join(root, file), path.join(outside, file));
  }
  await ended(["install", "--ignore-scripts"], outside);
  const { sdk, rows } = decodeSeen(await ended([path.join("apps", "engine", "test", "bridge", "journey.ts")], outside));
  await row("the bridge uses the packed SDK outside of the repository", async () => verdict(realpathSync(sdk).startsWith(path.join(outside, "node_modules")), path.relative(outside, sdk)));
  for (const { name, passed, observed } of rows) await row(name, async () => verdict(passed, observed));
});
