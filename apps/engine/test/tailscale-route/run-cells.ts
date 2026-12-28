import fs from "node:fs";
import path from "node:path";
import { scratch, script } from "../harness.ts";
import { unlockedKeyring } from "../login-keyring.ts";
import { probed, stagedEngine } from "./compiled-engine.ts";
import { httpCells } from "./http-cells.ts";

const isAlone = () => path.basename(fs.readFileSync(`/proc/${process.ppid}/cmdline`, "utf8").split("\0")[0] ?? "") === "dbus-run-session";

await script(async () => {
  if (process.platform === "linux") {
    if (!isAlone()) throw new Error("The rows unlock a keyring, so they run in a session bus of their own: dbus-run-session -- bun apps/engine/test/tailscale-route/run-cells.ts");
    const home = scratch("keyring");
    await unlockedKeyring({ ...probed(), XDG_RUNTIME_DIR: home }, home);
  }
  await httpCells("compiled", () => stagedEngine(scratch("staged")));
});
