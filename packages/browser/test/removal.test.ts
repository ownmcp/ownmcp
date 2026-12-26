import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeOnceReleased } from "./removal.ts";

test.skipIf(process.platform !== "win32")("a folder that a process holds past the limit fails the removal with the process in the message, and is gone once the process ends", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-held-person's-"));
  const copy = path.join(directory, path.basename(process.execPath));
  copyFileSync(process.execPath, copy);
  const holder = Bun.spawn([copy, path.join(import.meta.dir, "idle.ts")], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const refused = await removeOnceReleased(directory, 200)
    .then(() => "removed", String)
    .finally(() => holder.kill());
  await removeOnceReleased(directory);
  expect({ refused, left: existsSync(directory) }).toEqual({ refused: expect.stringMatching(new RegExp(`${holder.pid} .*${path.basename(directory)}`)), left: false });
});

test.skipIf(process.platform !== "win32")("a folder that a process holds for a moment is gone after the removal", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-held-"));
  const copy = path.join(directory, path.basename(process.execPath));
  copyFileSync(process.execPath, copy);
  const holder = Bun.spawn([copy, path.join(import.meta.dir, "idle.ts")], { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 1_000 });
  await removeOnceReleased(directory).finally(() => holder.kill());
  expect(existsSync(directory)).toBe(false);
});
