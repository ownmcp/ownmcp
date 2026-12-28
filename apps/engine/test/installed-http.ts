import path from "node:path";
import { onFinish, scratch, script } from "./harness.ts";
import { shown, targets } from "./installed-targets.ts";
import { unlockedKeyring } from "./login-keyring.ts";
import { probed } from "./tailscale-route/compiled-engine.ts";
import { httpCells } from "./tailscale-route/http-cells.ts";

await script(async () => {
  const [bundle] = process.argv.slice(2);
  if (bundle === undefined) throw new Error("Usage: bun apps/engine/test/installed-http.ts <bundle folder>");
  if (process.env.CI !== "true") throw new Error("The run installs and removes the native package, so it needs a disposable machine (CI=true).");
  if (process.platform === "linux") await unlockedKeyring(probed(), scratch("keyring"));
  await httpCells("installed", async () => {
    const target = await targets[process.platform]?.(path.resolve(bundle));
    if (target === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
    onFinish(async () => void (await target.remove()));
    const ran = await target.install();
    if (ran.exitCode !== 0) throw new Error(`The install failed: ${shown(ran)}`);
    return target.engine;
  });
});
