import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Clock, Duration, Effect, Schema } from "effect";
import { ProfileHeld, SetupFailed } from "./errors.ts";
import { holdersOf, processTable, type Row } from "./processes.ts";

export type Layout = { readonly root: string; readonly profile: string; readonly generations: string; readonly record: string };

export const layoutIn = (data: string): Layout => {
  const root = path.join(data, "browser");
  return { root, profile: path.join(data, "profile"), generations: path.join(root, "generations"), record: path.join(root, "chrome.json") };
};

const Recorded = Schema.Struct({ pid: Schema.Number, created: Schema.String, profile: Schema.String });

export type Recorded = typeof Recorded.Type;

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(Recorded));

export const readRecord = (layout: Layout) =>
  Effect.sync(() => {
    try {
      return decodeRecord(readFileSync(layout.record, "utf8"));
    } catch {
      return decodeRecord("");
    }
  });

export const writeRecord = (layout: Layout, recorded: Recorded) =>
  Effect.try({
    try: () => {
      mkdirSync(layout.root, { recursive: true });
      const partial = `${layout.record}.partial`;
      writeFileSync(partial, JSON.stringify(recorded));
      renameSync(partial, layout.record);
    },
    catch: (cause) => new SetupFailed({ setup: "the process record", detail: cause instanceof Error ? cause.message : String(cause) }),
  });

export const removeRecord = (layout: Layout) => Effect.sync(() => rmSync(layout.record, { force: true }));

const settleWithin = Duration.seconds(25);

const recordedBy = (system: NodeJS.Platform, recorded: Recorded | undefined) => (row: Row) => {
  if (recorded === undefined) return false;
  if (row.pid === recorded.pid) return row.created === recorded.created;
  return system === "win32" ? row.parent === recorded.pid : row.group === recorded.pid;
};

const endProcesses = (system: NodeJS.Platform, recorded: Recorded, rows: ReadonlyArray<Row>) =>
  Effect.sync(() => {
    const targets = system === "win32" ? rows.map((row) => row.pid) : [-recorded.pid, ...rows.map((row) => row.pid)];
    for (const target of targets) {
      try {
        if (system === "win32") Bun.spawnSync(["taskkill.exe", "/T", "/F", "/PID", String(target)], { stdout: "ignore", stderr: "ignore" });
        else process.kill(target, "SIGKILL");
      } catch {}
    }
  });

const holdingNow = (system: NodeJS.Platform, layout: Layout) => Effect.map(processTable(system), (rows) => holdersOf(system, rows, layout.profile));

const lockHolders = (layout: Layout) =>
  Effect.flatMap(
    Effect.promise(() => import("./windows.ts")),
    ({ holdersOfFile }) => Effect.try(() => holdersOfFile(path.join(layout.profile, "lockfile"))),
  );

export const profileReleased = (layout: Layout, system: NodeJS.Platform = process.platform) =>
  system === "win32"
    ? Effect.match(lockHolders(layout), { onFailure: () => false, onSuccess: (holders) => holders.length === 0 })
    : Effect.match(holdingNow(system, layout), { onFailure: () => false, onSuccess: ({ holders, unreadable }) => holders.length === 0 && unreadable.length === 0 });

export const clearLeftovers = (layout: Layout, system: NodeJS.Platform = process.platform) =>
  Effect.gen(function* () {
    const recorded = yield* Effect.map(readRecord(layout), (found) => (found._tag === "Some" ? found.value : undefined));
    const { holders, unreadable } = yield* holdingNow(system, layout);
    if (unreadable.length > 0) return yield* new ProfileHeld({ profile: layout.profile, reason: "unverifiable" });
    const ours = holders.filter(recordedBy(system, recorded));
    if (ours.length < holders.length) return yield* new ProfileHeld({ profile: layout.profile, reason: "foreign" });
    if (recorded !== undefined && ours.length > 0) {
      yield* endProcesses(system, recorded, ours);
      const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(settleWithin);
      for (;;) {
        const left = yield* holdingNow(system, layout);
        if (left.holders.length === 0 && left.unreadable.length === 0) break;
        if ((yield* Clock.currentTimeMillis) >= deadline) return yield* new ProfileHeld({ profile: layout.profile, reason: "lingering" });
        yield* Effect.sleep(Duration.millis(100));
      }
    }
    yield* removeRecord(layout);
    return ours.length;
  });

export type Reset = { readonly _tag: "Cleared"; readonly profile: string } | { readonly _tag: "Pending"; readonly profile: string };

export const resetProfile = (layout: Layout, system: NodeJS.Platform = process.platform) =>
  Effect.gen(function* () {
    const { holders, unreadable } = yield* holdingNow(system, layout);
    if (holders.length > 0 || unreadable.length > 0) return { _tag: "Pending", profile: layout.profile } satisfies Reset;
    yield* Effect.try({
      try: () => {
        for (const target of [layout.profile, layout.generations, layout.record]) rmSync(target, { recursive: true, force: true });
      },
      catch: (cause) => new SetupFailed({ setup: "the profile removal", detail: cause instanceof Error ? cause.message : String(cause) }),
    });
    return { _tag: "Cleared", profile: layout.profile } satisfies Reset;
  });
