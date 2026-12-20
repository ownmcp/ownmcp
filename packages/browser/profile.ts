import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Clock, Duration, Effect, Option, Schema } from "effect";
import { ProfileHeld, SetupFailed } from "./errors.ts";
import { holdersOf, identityOf, processTable, type Row } from "./processes.ts";

export type Layout = { readonly root: string; readonly profile: string; readonly generations: string; readonly record: string };

export type AccountLayout = Layout & { readonly account: string };

const layoutAt = (root: string, profile: string): Layout => ({ root, profile, generations: path.join(root, "generations"), record: path.join(root, "chrome.json") });

export const legacyLayout = (data: string): Layout => layoutAt(path.join(data, "browser"), path.join(data, "profile"));

export const accountLayout = (data: string, account: string): AccountLayout => {
  const root = path.join(data, "browser", Buffer.from(account, "utf8").toString("hex"));
  return { ...layoutAt(root, path.join(root, "profile")), account };
};

const strictText = new TextDecoder("utf-8", { fatal: true });

const accountOf = (name: string) => {
  if (!/^(?:[0-9a-f]{2})+$/.test(name)) return Option.none();
  try {
    return Option.some(strictText.decode(Buffer.from(name, "hex")));
  } catch {
    return Option.none();
  }
};

export const accountLayouts = (data: string) =>
  Effect.sync((): ReadonlyArray<AccountLayout> => {
    try {
      return readdirSync(path.join(data, "browser"), { withFileTypes: true })
        .flatMap((entry) => (entry.isDirectory() ? Option.toArray(Option.map(accountOf(entry.name), (account) => accountLayout(data, account))) : []))
        .toSorted((left, right) => (left.account < right.account ? -1 : left.account > right.account ? 1 : 0));
    } catch {
      return [];
    }
  });

const Recorded = Schema.Struct({ pid: Schema.Number, created: Schema.String, profile: Schema.String });

export type Recorded = typeof Recorded.Type;

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(Recorded));

export const readRecord = (layout: Layout) =>
  Effect.sync(() => {
    try {
      return Option.filter(decodeRecord(readFileSync(layout.record, "utf8")), (recorded) => path.resolve(recorded.profile) === path.resolve(layout.profile));
    } catch {
      return Option.none();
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

const recordedBy = (system: NodeJS.Platform, recorded: Recorded | undefined, rows: ReadonlyArray<Row>) => {
  if (recorded === undefined) return () => false;
  const leader = rows.find((row) => row.pid === recorded.pid);
  const sameLeader = leader === undefined || leader.created === recorded.created;
  const bornAfter = (row: Row) => row.created !== undefined && BigInt(row.created) >= BigInt(recorded.created);
  return (row: Row) => {
    if (row.pid === recorded.pid) return row.created === recorded.created;
    if (!sameLeader) return false;
    return system === "win32" ? row.parent === recorded.pid && bornAfter(row) : row.group === recorded.pid;
  };
};

const endProcesses = (system: NodeJS.Platform, recorded: Recorded, rows: ReadonlyArray<Row>) =>
  system === "win32"
    ? Effect.flatMap(
        Effect.promise(() => import("./windows.ts")),
        ({ terminateCreated }) =>
          Effect.sync(() => {
            for (const row of rows) if (row.created !== undefined) terminateCreated(row.pid, row.created);
          }),
      )
    : Effect.sync(() => {
        const kill = (target: number, identity: string | undefined) => {
          if (identity === undefined || identityOf(system, Math.abs(target)) !== identity) return;
          try {
            process.kill(target, "SIGKILL");
          } catch {}
        };
        kill(-recorded.pid, recorded.created);
        for (const row of rows) kill(row.pid, row.created);
      });

const holdingNow = (system: NodeJS.Platform, layout: Layout) => Effect.map(processTable(system), (rows) => holdersOf(system, rows, layout.profile));

export type ProcessTable = Effect.Effect<ReadonlyArray<Row>, SetupFailed>;

export const settledRows = (system: NodeJS.Platform, layouts: ReadonlyArray<Layout>, within: Duration.Duration, table: ProcessTable = processTable(system)) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(within);
    let rows = yield* table;
    for (;;) {
      if (layouts.every((layout) => holdersOf(system, rows, layout.profile).unreadable.length === 0)) return rows;
      const remaining = deadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) return rows;
      const next = yield* Effect.timeoutOption(Effect.andThen(Effect.sleep(Duration.millis(Math.min(100, remaining))), table), Duration.millis(remaining));
      if (Option.isNone(next)) return rows;
      rows = next.value;
    }
  });

const lockHolders = (layout: Layout) =>
  Effect.flatMap(
    Effect.promise(() => import("./windows.ts")),
    ({ holdersOfFile }) => Effect.try(() => holdersOfFile(path.join(layout.profile, "lockfile"))),
  );

export const profileReleased = (layout: Layout, system: NodeJS.Platform = process.platform) =>
  system === "win32"
    ? Effect.match(lockHolders(layout), { onFailure: () => false, onSuccess: (holders) => holders.length === 0 })
    : Effect.match(holdingNow(system, layout), { onFailure: () => false, onSuccess: ({ holders, unreadable }) => holders.length === 0 && unreadable.length === 0 });

export const clearLeftovers = (layout: Layout, system: NodeJS.Platform = process.platform, table: ProcessTable = processTable(system), within: Duration.Duration = settleWithin) =>
  Effect.gen(function* () {
    const recorded = Option.getOrUndefined(yield* readRecord(layout));
    const rows = yield* settledRows(system, [layout], within, table);
    const { holders, unreadable } = holdersOf(system, rows, layout.profile);
    if (unreadable.length > 0) return yield* new ProfileHeld({ profile: layout.profile, reason: "unverifiable" });
    const ours = holders.filter(recordedBy(system, recorded, rows));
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

export type Reset = { readonly _tag: "Cleared"; readonly profiles: ReadonlyArray<string> } | { readonly _tag: "Pending"; readonly profile: string };

export const resetProfiles = (layouts: ReadonlyArray<Layout>, system: NodeJS.Platform = process.platform, table: ProcessTable = processTable(system)) =>
  Effect.gen(function* () {
    const rows = yield* settledRows(system, layouts, settleWithin, table);
    for (const layout of layouts) {
      const { holders, unreadable } = holdersOf(system, rows, layout.profile);
      if (holders.length > 0 || unreadable.length > 0) return { _tag: "Pending", profile: layout.profile } satisfies Reset;
    }
    for (const layout of layouts) {
      yield* Effect.try({
        try: () => rmSync(layout.profile, { recursive: true, force: true }),
        catch: (cause) => new SetupFailed({ setup: "the profile removal", detail: cause instanceof Error ? cause.message : String(cause) }),
      });
    }
    return { _tag: "Cleared", profiles: layouts.map((layout) => layout.profile) } satisfies Reset;
  });
