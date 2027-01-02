import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeOnceReleased, renameOnceReleased } from "./removal.ts";

const idle = path.join(import.meta.dir, "idle.ts");

const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;

const runningIn = (directory: string) => {
  const copy = path.join(directory, path.basename(process.execPath));
  copyFileSync(process.execPath, copy);
  return Bun.spawn([copy, idle], quiet);
};

const answering = async (command: ReadonlyArray<string>, options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv }) => {
  const holder = Bun.spawn([...command], { ...options, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  await holder.stdout.getReader().read();
  return holder;
};

const workingIn = (directory: string) => answering([process.execPath, "-e", "console.log('here'); setInterval(() => {}, 1000)"], { cwd: directory });

const readingIn = (directory: string) => {
  const file = path.join(directory, "held.txt");
  writeFileSync(file, "held");
  return answering(["powershell.exe", "-NoProfile", "-Command", "$held = [IO.File]::Open($env:HELD, 'Open', 'Read', 'None'); 'open'; Start-Sleep 60"], { env: { ...process.env, HELD: file } });
};

test.skipIf(process.platform !== "win32").each([
  ["has its executable in", runningIn],
  ["works in", workingIn],
  ["has a file open in", readingIn],
])("a process that %s a folder past the limit is named in the message, and the folder is gone once the process ends", async (_, hold) => {
  const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-held-person's-"));
  const holder = await hold(directory);
  const refused = await removeOnceReleased(directory, 200)
    .then(() => "removed", String)
    .finally(() => holder.kill());
  await removeOnceReleased(directory);
  expect({ refused, left: existsSync(directory) }).toEqual({ refused: expect.stringMatching(new RegExp(`by: .*\\.exe ${holder.pid} in .*${path.basename(directory)}`)), left: false });
});

test.skipIf(process.platform !== "win32")("a folder that a process holds for a moment is gone after the removal", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-held-"));
  const copy = path.join(directory, path.basename(process.execPath));
  copyFileSync(process.execPath, copy);
  const holder = Bun.spawn([copy, idle], { ...quiet, timeout: 1_000 });
  await removeOnceReleased(directory).finally(() => holder.kill());
  expect(existsSync(directory)).toBe(false);
});

test.skipIf(process.platform !== "win32")("a file that a process has open for a moment gets its new name", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-held-"));
  const holder = await readingIn(directory);
  setTimeout(() => holder.kill(), 1_000);
  await renameOnceReleased(path.join(directory, "held.txt"), path.join(directory, "renamed.txt")).finally(() => holder.kill());
  expect(readdirSync(directory)).toEqual(["renamed.txt"]);
  await removeOnceReleased(directory);
});
