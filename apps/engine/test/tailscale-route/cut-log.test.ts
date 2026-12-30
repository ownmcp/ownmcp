import { expect, test } from "bun:test";
import path from "node:path";

const root = path.join(import.meta.dir, "..", "..", "..", "..");

test("an answer that is cut, before it began or while its client does not read, writes nothing into the log of the engine", async () => {
  const rows = "gives nothing when it was cut before it began|is cut by a pause when its client does not read";
  const child = Bun.spawn([process.execPath, "test", "./apps/engine/test/tailscale-route/owned-body.test.ts", "-t", rows], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const log = `${out}\n${errors}`;
  expect({ passed: /^\s*2 pass$/m.test(log), code: await child.exited, lines: log.split("\n").filter((line) => line.includes("The answer ended.") || /^\s*\d+ \| /.test(line)) }).toEqual({ passed: true, code: 0, lines: [] });
}, 60_000);
