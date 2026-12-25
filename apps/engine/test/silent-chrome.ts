import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Candidate } from "@ownmcp/browser/locator";
import { alive } from "../../../packages/browser/test/support.ts";

export type Launch = { readonly pid: number; readonly at: number; readonly silent: boolean; readonly beside: number };

export type SilentChrome = { readonly chromes: ReadonlyArray<Candidate> | "installed"; readonly silence: (next: number) => void; readonly launches: () => ReadonlyArray<Launch>; readonly restore: () => void };

const wrapper = (directory: string, chrome: string) => `#!/bin/sh
left=$(cat "${directory}/silent")
silent=false
if [ "$left" -gt 0 ]; then
  silent=true
  echo $((left - 1)) > "${directory}/silent"
fi
beside=0
for pid in $(cat "${directory}/pids"); do
  if kill -0 "$pid" 2>/dev/null; then beside=$((beside + 1)); fi
done
echo $$ >> "${directory}/pids"
echo "{\\"pid\\":$$,\\"at\\":$(date +%s%3N),\\"silent\\":$silent,\\"beside\\":$beside}" >> "${directory}/launches"
if [ $silent = true ]; then
  mkfifo "${directory}/unread-$$"
  exec 9<&3 3<>"${directory}/unread-$$"
fi
exec "${chrome}" "$@"
`;

const wrapped = (directory: string): SilentChrome => {
  mkdirSync(directory, { recursive: true });
  const executable = path.join(directory, "chrome");
  const launches = path.join(directory, "launches");
  const silence = (next: number) => writeFileSync(path.join(directory, "silent"), `${next}\n`);
  silence(0);
  writeFileSync(launches, "");
  writeFileSync(path.join(directory, "pids"), "");
  writeFileSync(executable, wrapper(directory, "/opt/google/chrome/chrome"));
  chmodSync(executable, 0o755);
  return {
    chromes: [{ executable, channel: "stable", version: () => "999.0.0.0" }],
    silence,
    launches: () =>
      readFileSync(launches, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line)),
    restore: () => {},
  };
};

const unread = { finished: () => true, cancel: () => {} };

const replaced = async (): Promise<SilentChrome> => {
  const { spyOn } = await import("bun:test");
  const native = await import("../../../packages/browser/windows.ts");
  const { launchNative } = native;
  const launches: Array<Launch> = [];
  let left = 0;
  const spy = spyOn(native, "launchNative").mockImplementation((...given) => {
    const beside = launches.filter(({ pid }) => alive(pid)).length;
    const chrome = launchNative(...given);
    const silent = left > 0;
    if (silent) left -= 1;
    launches.push({ pid: chrome.pid, at: Date.now(), silent, beside });
    return silent ? { ...chrome, startWrite: () => unread, closePipes: () => {} } : chrome;
  });
  return { chromes: "installed", silence: (next) => void (left = next), launches: () => [...launches], restore: () => spy.mockRestore() };
};

export const silentChrome = async (directory: string) => (process.platform === "win32" ? replaced() : wrapped(directory));
