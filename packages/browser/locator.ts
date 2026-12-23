import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Context, Effect, Result } from "effect";
import { ChromeRefused } from "./errors.ts";

export type Channel = "stable" | "beta" | "dev" | "canary";

export type Installation = { readonly executable: string; readonly version: string };

export type Found = { readonly executable: string; readonly channel: Channel; readonly version: string | undefined };

export type Candidate = { readonly executable: string; readonly channel: Channel; readonly version: () => string | undefined };

export const minimumMajor = 158;

const versionPattern = /^\d+\.\d+\.\d+\.\d+$/;

const channelWords: { readonly [word: string]: Channel } = { beta: "beta", dev: "dev", unstable: "dev", canary: "canary" };

export const versionLine = (output: string): { readonly version: string; readonly channel: Channel } | undefined => {
  const match = /^Google Chrome (\d+\.\d+\.\d+\.\d+)(?: ([a-z]+))?$/.exec(output.trim());
  if (match?.[1] === undefined) return undefined;
  const word = match[2];
  if (word === undefined) return { version: match[1], channel: "stable" };
  const channel = channelWords[word];
  return channel === undefined ? undefined : { version: match[1], channel };
};

const parts = (version: string) => version.split(".").map(Number);

const newer = (left: string, right: string) => {
  const [a, b] = [parts(left), parts(right)];
  for (let index = 0; index < 4; index++) if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0);
  return false;
};

export const newestVersion = (names: ReadonlyArray<string>) => names.filter((name) => versionPattern.test(name)).reduce<string | undefined>((best, name) => (best === undefined || newer(name, best) ? name : best), undefined);

const majorOf = (version: string) => parts(version)[0] ?? 0;

export const select = (found: ReadonlyArray<Found>): Result.Result<Installation, ChromeRefused> => {
  const stable = found.flatMap((entry) => (entry.channel === "stable" && entry.version !== undefined ? [{ executable: entry.executable, version: entry.version }] : []));
  const newest = stable.reduce<Installation | undefined>((best, entry) => (best === undefined || newer(entry.version, best.version) ? entry : best), undefined);
  if (newest !== undefined && majorOf(newest.version) >= minimumMajor) return Result.succeed(newest);
  if (newest !== undefined) return Result.fail(new ChromeRefused({ reason: "version", found: `Google Chrome ${newest.version} at ${newest.executable}` }));
  const other = found.find((entry) => entry.channel !== "stable");
  if (other !== undefined) return Result.fail(new ChromeRefused({ reason: "channel", found: `Google Chrome ${other.channel} at ${other.executable}` }));
  return Result.fail(new ChromeRefused({ reason: "absent", found: found.map((entry) => entry.executable).join(", ") || "no Google Chrome" }));
};

export const printedVersion = (executable: string, channel: Channel) => () => {
  try {
    const line = versionLine(execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }));
    return line?.channel === channel ? line.version : undefined;
  } catch {
    return undefined;
  }
};

const directoryVersion = (application: string) => () => {
  try {
    return newestVersion(readdirSync(application).filter((name) => existsSync(path.join(application, name, "chrome.dll"))));
  } catch {
    return undefined;
  }
};

const macApps: ReadonlyArray<readonly [string, Channel]> = [
  ["Google Chrome", "stable"],
  ["Google Chrome Beta", "beta"],
  ["Google Chrome Dev", "dev"],
  ["Google Chrome Canary", "canary"],
];

const linuxDirectories: ReadonlyArray<readonly [string, Channel]> = [
  ["chrome", "stable"],
  ["chrome-beta", "beta"],
  ["chrome-unstable", "dev"],
  ["chrome-canary", "canary"],
];

const windowsDirectories: ReadonlyArray<readonly [string, Channel]> = [
  ["Chrome", "stable"],
  ["Chrome Beta", "beta"],
  ["Chrome Dev", "dev"],
  ["Chrome SxS", "canary"],
];

export const candidatesFor = (system: NodeJS.Platform, environment: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): ReadonlyArray<Candidate> => {
  if (system === "darwin")
    return [path.join(path.sep, "Applications"), path.join(home, "Applications")].flatMap((folder) =>
      macApps.map(([name, channel]) => {
        const executable = path.join(folder, `${name}.app`, "Contents", "MacOS", name);
        return { executable, channel, version: printedVersion(executable, channel) };
      }),
    );
  if (system === "win32")
    return [environment["ProgramFiles"], environment["ProgramFiles(x86)"], environment["LOCALAPPDATA"]].flatMap((root) =>
      root === undefined
        ? []
        : windowsDirectories.map(([name, channel]) => {
            const application = path.win32.join(root, "Google", name, "Application");
            return { executable: path.win32.join(application, "chrome.exe"), channel, version: directoryVersion(application) };
          }),
    );
  return linuxDirectories.map(([name, channel]) => {
    const executable = path.join(path.sep, "opt", "google", name, "chrome");
    return { executable, channel, version: printedVersion(executable, channel) };
  });
};

export const locateAmong = (candidates: ReadonlyArray<Candidate>) =>
  Effect.flatMap(
    Effect.sync(() => candidates.filter((candidate) => existsSync(candidate.executable)).map((candidate): Found => ({ executable: candidate.executable, channel: candidate.channel, version: candidate.version() }))),
    (found) => Effect.fromResult(select(found)),
  );

export const InstalledChromes = Context.Reference<Effect.Effect<ReadonlyArray<Candidate>>>("ownmcp/browser/InstalledChromes", { defaultValue: () => Effect.sync(() => candidatesFor(process.platform)) });

export const locate = Effect.flatMap(Effect.flatten(InstalledChromes), locateAmong);
