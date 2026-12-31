import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Candidate, candidatesFor } from "@ownmcp.dev/browser/locator";
import { alive } from "../../../packages/browser/test/support.ts";

export type Launch = { readonly pid: number; readonly at: number; readonly silent: boolean; readonly beside: number };

export type SilentChrome = { readonly chromes: ReadonlyArray<Candidate>; readonly begun: () => number; readonly silence: (next: number) => void; readonly hold: (next: number) => void; readonly release: () => void; readonly launches: () => ReadonlyArray<Launch>; readonly restore: () => void };

const counted = (candidates: ReadonlyArray<Candidate>) => {
  let begun = 0;
  const chromes = candidates.map((candidate): Candidate => ({
    ...candidate,
    version: () => {
      begun += 1;
      return candidate.version();
    },
  }));
  return { chromes, begun: () => begun };
};

const now = process.platform === "darwin" ? "$(date +%s)000" : "$(date +%s%3N)";

const wrapper = (directory: string, chrome: string) => `#!/bin/sh
left=$(cat "${directory}/silent")
silent=false
if [ "$left" -gt 0 ]; then
  silent=true
  echo $((left - 1)) > "${directory}/silent"
fi
waiting=$(cat "${directory}/held")
held=false
if [ $silent = false ] && [ "$waiting" -gt 0 ]; then
  held=true
  echo $((waiting - 1)) > "${directory}/held"
fi
beside=0
for pid in $(cat "${directory}/pids"); do
  if kill -0 "$pid" 2>/dev/null; then beside=$((beside + 1)); fi
done
echo $$ >> "${directory}/pids"
echo "{\\"pid\\":$$,\\"at\\":${now},\\"silent\\":$silent,\\"beside\\":$beside}" >> "${directory}/launches"
if [ $silent = true ]; then
  mkfifo "${directory}/unread-$$"
  exec 9<&3 3<>"${directory}/unread-$$"
fi
while [ $held = true ] && [ ! -e "${directory}/released" ]; do sleep 0.05; done
exec "${chrome}" "$@"
`;

const wrapped = (directory: string): SilentChrome => {
  mkdirSync(directory, { recursive: true });
  const executable = path.join(directory, "chrome");
  const launches = path.join(directory, "launches");
  const silence = (next: number) => writeFileSync(path.join(directory, "silent"), `${next}\n`);
  const released = path.join(directory, "released");
  const hold = (next: number) => {
    rmSync(released, { force: true });
    writeFileSync(path.join(directory, "held"), `${next}\n`);
  };
  silence(0);
  hold(0);
  writeFileSync(launches, "");
  writeFileSync(path.join(directory, "pids"), "");
  const [chrome] = candidatesFor(process.platform);
  writeFileSync(executable, wrapper(directory, process.platform === "darwin" && chrome !== undefined ? chrome.executable : "/opt/google/chrome/chrome"));
  chmodSync(executable, 0o755);
  return {
    ...counted([{ executable, channel: "stable", version: () => "999.0.0.0" }]),
    silence,
    hold,
    release: () => writeFileSync(released, ""),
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
  let waiting = 0;
  const held: Array<() => void> = [];
  const spy = spyOn(native, "launchNative").mockImplementation((...given) => {
    const beside = launches.filter(({ pid }) => alive(pid)).length;
    const chrome = launchNative(...given);
    const silent = left > 0;
    if (silent) left -= 1;
    launches.push({ pid: chrome.pid, at: Date.now(), silent, beside });
    if (silent) return { ...chrome, startWrite: () => unread, closePipes: () => {} };
    if (waiting === 0) return chrome;
    waiting -= 1;
    let released = false;
    const frames: Array<Uint8Array> = [];
    held.push(() => {
      released = true;
      if (alive(chrome.pid)) for (const frame of frames.splice(0)) chrome.startWrite(frame);
    });
    const startWrite = (frame: Uint8Array) => {
      if (released) return chrome.startWrite(frame);
      frames.push(frame);
      return unread;
    };
    return { ...chrome, startWrite };
  });
  return {
    ...counted(candidatesFor(process.platform)),
    silence: (next) => void (left = next),
    hold: (next) => void (waiting = next),
    release: () => {
      for (const send of held.splice(0)) send();
    },
    launches: () => [...launches],
    restore: () => spy.mockRestore(),
  };
};

export const silentChrome = async (directory: string) => (process.platform === "win32" ? replaced() : wrapped(directory));
