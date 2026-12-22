import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Exit, Schema, Scope } from "effect";
import { locate } from "../../../packages/browser/locator.ts";
import { accountLayout } from "../../../packages/browser/profile.ts";
import { type Generation, generation } from "../../../packages/browser/supervisor.ts";

const windows = process.platform === "win32";
const system = await (windows ? import("./screen-win32.ts") : import("./screen-linux.ts"));
const Created = Schema.Struct({ targetId: Schema.String });
const Window = Schema.Struct({ windowId: Schema.Number });
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<!doctype html><title>rounds</title>", { headers: { "content-type": "text/html" } }) });
const { executable } = await Effect.runPromise(locate);

const open = async (root: string, account: string) => {
  const scope = Scope.makeUnsafe();
  const chrome: Generation = await Effect.runPromise(generation({ executable, layout: accountLayout(root, account), admission: Effect.void, place: "userDesktop" }).pipe(Scope.provide(scope), Effect.provide(BunServices.layer)));
  const { targetId } = Schema.decodeUnknownSync(Created)(await Effect.runPromise(chrome.call("Target.createTarget", { url: server.url.href, newWindow: true })));
  return { chrome, targetId, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
};

const until = async (holds: () => boolean, within: number) => {
  const started = Date.now();
  while (Date.now() - started < within) {
    if (holds()) return Date.now() - started;
    await Bun.sleep(50);
  }
  return undefined;
};

const ways = ["activateTarget", "minimized+normal"] as const;
for (let round = 0; round < 24; round++) {
  const way = ways[round % ways.length];
  const root = mkdtempSync(path.join(windows ? tmpdir() : "/tmp", "rounds-"));
  const a = await open(root, "a");
  const frontA = await until(() => system.look(a.chrome.pid).active, 10_000);
  await Bun.sleep(1_000);
  const b = await open(root, "b");
  const frontB = await until(() => system.look(b.chrome.pid).active, 10_000);
  await Bun.sleep(2_000);
  const before = { a: system.look(a.chrome.pid).active, b: system.look(b.chrome.pid).active };
  const call = (method: string, params: object) => Effect.runPromise(a.chrome.call(method, params));
  if (way === "activateTarget") await call("Target.activateTarget", { targetId: a.targetId });
  else {
    const { windowId } = Schema.decodeUnknownSync(Window)(await call("Browser.getWindowForTarget", { targetId: a.targetId }));
    await call("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    await call("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
  }
  const raisedMs = await until(() => system.look(a.chrome.pid).active, 8_000);
  await Bun.sleep(1_000);
  const kept = system.look(a.chrome.pid).active;
  console.log(JSON.stringify({ system: process.platform, round, way, frontA, frontB, before, raisedMs, kept, after: system.look(a.chrome.pid) }));
  await b.close();
  await a.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
await server.stop(true);
process.exit(0);
