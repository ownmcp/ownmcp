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
const Attached = Schema.Struct({ sessionId: Schema.String });
const Window = Schema.Struct({ windowId: Schema.Number, bounds: Schema.Struct({ windowState: Schema.optionalKey(Schema.String) }) });
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<!doctype html><title>raise probe</title>", { headers: { "content-type": "text/html" } }) });
const { executable } = await Effect.runPromise(locate);

type Way = "bringToFront" | "activateTarget" | "normal" | "normal+bringToFront" | "minimized+normal" | "none";

const row = async (state: "minimized" | "covered", way: Way) => {
  const root = mkdtempSync(path.join(windows ? tmpdir() : "/tmp", "raise-"));
  const scope = Scope.makeUnsafe();
  let cover: ReturnType<typeof system.cover> | undefined;
  try {
    const chrome: Generation = await Effect.runPromise(generation({ executable, layout: accountLayout(root, "a"), admission: Effect.void, place: "userDesktop" }).pipe(Scope.provide(scope), Effect.provide(BunServices.layer)));
    const call = (method: string, params: object, sessionId?: string) => Effect.runPromise(chrome.call(method, params, sessionId));
    const { targetId } = Schema.decodeUnknownSync(Created)(await call("Target.createTarget", { url: server.url.href, newWindow: true }));
    const { sessionId } = Schema.decodeUnknownSync(Attached)(await call("Target.attachToTarget", { targetId, flatten: true }));
    await Bun.sleep(2_000);
    const fresh = system.look(chrome.pid);
    if (state === "covered") {
      cover = system.cover();
      await Bun.sleep(3_000);
    } else {
      system.minimize(chrome.pid);
      await Bun.sleep(1_000);
      cover = system.cover();
      await Bun.sleep(3_000);
    }
    const before = system.look(chrome.pid);
    const { windowId, bounds } = Schema.decodeUnknownSync(Window)(await call("Browser.getWindowForTarget", { targetId }));
    const errors: Array<string> = [];
    const attempt = async (method: string, params: object, session?: string) => call(method, params, session).catch((error: unknown) => void errors.push(`${method}: ${JSON.stringify(error)}`));
    if (way === "minimized+normal") await attempt("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } }).then(() => Bun.sleep(500));
    if (way.includes("normal")) await attempt("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    if (way.includes("bringToFront")) await attempt("Page.bringToFront", {}, sessionId);
    if (way === "activateTarget") await attempt("Target.activateTarget", { targetId });
    await Bun.sleep(1_500);
    console.log(JSON.stringify({ system: process.platform, state, way, fresh, chromeSays: bounds.windowState, before, after: system.look(chrome.pid), errors }));
  } catch (error) {
    console.log(JSON.stringify({ system: process.platform, state, way, failed: String(error) }));
  } finally {
    cover?.();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
};

for (const state of ["minimized", "covered"] as const)
  for (const way of ["none", "bringToFront", "activateTarget", "normal", "normal+bringToFront", ...(state === "covered" ? (["minimized+normal"] as const) : [])] as const)
    for (let round = 0; round < 2; round++) await row(state, way);
await server.stop(true);
process.exit(0);
