import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, PubSub } from "effect";
import { holdersOf, processTable } from "../processes.ts";
import { type Layout, legacyLayout } from "../profile.ts";
import type { Event, Generation } from "../supervisor.ts";
import { removeOnceReleased } from "./removal.ts";

export const standIn = path.join(import.meta.dir, "stand-in.ts");

export const services = Layer.mergeAll(BunServices.layer);

export const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof services>>) => Effect.runPromise(Effect.provide(effect, services));

export const withData = async <A>(use: (data: string, layout: Layout) => Promise<A>) => {
  const data = await mkdtemp(path.join(tmpdir(), "ownmcp-browser-"));
  try {
    return await use(data, legacyLayout(data));
  } finally {
    await removeOnceReleased(data);
  }
};

export const standInExecutable = (directory: string, mode: string) => {
  const file = path.join(directory, `chrome-${mode}`);
  if (process.platform === "win32") {
    if (existsSync(`${file}.exe`)) return `${file}.exe`;
    const built = Bun.spawnSync([process.execPath, "build", "--compile", standIn, "--outfile", file], { stdout: "ignore", stderr: "pipe" });
    if (built.exitCode !== 0) throw new Error(`the stand-in did not compile: ${built.stderr.toString()}`);
    return `${file}.exe`;
  }
  writeFileSync(file, `#!/bin/sh\nSTAND_IN_MODE=${mode} exec "${process.execPath}" "${standIn}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
};

export const hangingListing = (directory: string, hangs: number) => {
  const places = path.join(directory, `listing-${hangs}`);
  mkdirSync(places);
  writeFileSync(path.join(places, "ps"), `#!/bin/sh\necho >> "$0.calls"\n[ "$(wc -l < "$0.calls")" -eq ${hangs} ] && exec sleep 300\nexec /bin/ps "$@"\n`);
  chmodSync(path.join(places, "ps"), 0o755);
  return { PATH: `${places}${path.delimiter}${process.env["PATH"] ?? ""}` };
};

export const holders = (layout: Layout) => Effect.runPromise(Effect.map(processTable(), (rows) => holdersOf(process.platform, rows, layout.profile).holders.map((row) => row.pid)));

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const longRunning = (args: ReadonlyArray<string>) => Bun.spawn([process.execPath, path.join(import.meta.dir, "idle.ts"), ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });

export const undeletable = async (file: string) => {
  if (process.platform !== "win32") {
    chmodSync(path.dirname(file), 0o500);
    return async () => chmodSync(path.dirname(file), 0o700);
  }
  const script = "$ErrorActionPreference = 'Stop'; $held = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'None'); 'open'; Start-Sleep 60";
  const holder = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", script], { env: { ...process.env, HELD_FILE: file }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const { value } = await holder.stdout.getReader().read();
  const line = new TextDecoder().decode(value).trim();
  if (line !== "open") throw new Error(`${file} is not held open: ${line}`);
  return async () => {
    holder.kill();
    await holder.exited;
  };
};

export const withEnvironment = async <A>(values: Readonly<Record<string, string>>, use: () => Promise<A>) => {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  try {
    return await use();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};

export const hearsAll = ({ events }: Pick<Generation, "events">, hears: (event: Event) => void) =>
  Effect.gen(function* () {
    const heard = yield* events;
    yield* Effect.addFinalizer(() => Effect.map(PubSub.takeUpTo(heard, Number.POSITIVE_INFINITY), (all) => all.forEach(hears)));
  });
