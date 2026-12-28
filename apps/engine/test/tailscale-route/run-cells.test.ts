import { expect, test } from "bun:test";
import path from "node:path";
import { run } from "../harness.ts";

test.skipIf(process.platform !== "linux")("the rows refuse the session of the developer and name the command that gives them their own", async () => {
  const { exitCode, stdout } = await run([process.execPath, path.join(import.meta.dir, "run-cells.ts")]);
  expect({ exitCode, isNamed: stdout.includes("dbus-run-session -- bun apps/engine/test/tailscale-route/run-cells.ts"), isRun: stdout.includes("rows: 1, pass: 0, fail: 1") }).toEqual({ exitCode: 1, isNamed: true, isRun: true });
});
