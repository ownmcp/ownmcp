import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Clock, Context, Duration, Effect, Option, Schedule, Schema } from "effect";
import { ProfileHeld, SetupFailed } from "./errors.ts";
import { holdersOf, identitiesOf, processTable, type Row } from "./processes.ts";

export type Layout = { readonly root: string; readonly profile: string; readonly generations: string; readonly record: string };

export type AccountLayout = Layout & { readonly account: string };

const layoutAt = (root: string, profile: string): Layout => ({ root, profile, generations: path.join(root, "generations"), record: path.join(root, "chrome.json") });

export const legacyLayout = (data: string): Layout => layoutAt(path.join(data, "browser"), path.join(data, "profile"));

export const accountLayout = (data: string, folder: string): AccountLayout => {
  const root = path.join(data, "browser", Buffer.from(folder, "utf8").toString("hex"));
  return { ...layoutAt(root, path.join(root, "profile")), account: folder };
};

const signInRoot = (data: string) => path.join(data, "sign-in");

export const signInLayout = (data: string, attempt: string): Layout => {
  const root = path.join(signInRoot(data), attempt);
  return layoutAt(root, path.join(root, "profile"));
};

export const signInLayouts = (data: string): ReadonlyArray<Layout> => {
  try {
    return readdirSync(signInRoot(data)).map((attempt) => signInLayout(data, attempt));
  } catch {
    return [];
  }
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

const Recorded = Schema.Struct({ pid: Schema.Number, created: Schema.optionalKey(Schema.String), profile: Schema.String });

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

export const removeRecord = (layout: Layout) => Effect.ignore(Effect.try(() => rmSync(layout.record, { force: true })));

const settleWithin = Duration.seconds(25);

const recordedBy = (system: NodeJS.Platform, recorded: Recorded | undefined, rows: ReadonlyArray<Row>, holders: ReadonlyArray<Row>) => {
  if (recorded === undefined) return () => false;
  const { created } = recorded;
  const leads = (row: Row) => (created === undefined ? holders.includes(row) : row.created === created);
  const leader = rows.find((row) => row.pid === recorded.pid);
  const sameLeader = leader === undefined ? created !== undefined : leads(leader);
  const bornAfter = (row: Row) => {
    if (row.created === undefined) return false;
    if (created !== undefined) return BigInt(row.created) >= BigInt(created);
    return leader?.created !== undefined && BigInt(row.created) > BigInt(leader.created);
  };
  return (row: Row) => {
    if (row.pid === recorded.pid) return leads(row);
    if (!sameLeader) return false;
    return system === "win32" ? row.parent === recorded.pid && bornAfter(row) : row.group === recorded.pid;
  };
};

export const WindowsEnd = Context.Reference<(pid: number, created: string) => Effect.Effect<void>>("ownmcp/browser/WindowsEnd", {
  defaultValue: () => (pid, created) =>
    Effect.flatMap(
      Effect.promise(() => import("./windows.ts")),
      ({ terminateCreated }) =>
        Effect.sync(() => {
          terminateCreated(pid, created);
        }),
    ),
});

const endProcesses = (system: NodeJS.Platform, recorded: Recorded, rows: ReadonlyArray<Row>) =>
  system === "win32"
    ? Effect.gen(function* () {
        const end = yield* WindowsEnd;
        for (const row of rows) if (row.created !== undefined) yield* end(row.pid, row.created);
      })
    : Effect.map(identitiesOf(system, [recorded.pid, ...rows.map((row) => row.pid)]), (identities) => {
        const kill = (pid: number, created: string | undefined, target = pid) => {
          if (created === undefined || identities.get(pid) !== created) return;
          try {
            process.kill(target, "SIGKILL");
          } catch {}
        };
        kill(recorded.pid, recorded.created ?? rows.find((row) => row.pid === recorded.pid)?.created, -recorded.pid);
        for (const row of rows) kill(row.pid, row.created);
      });

export const LockHolders = Context.Reference<(file: string) => Effect.Effect<ReadonlyArray<number>, unknown>>("ownmcp/browser/LockHolders", {
  defaultValue: () => (file) => Effect.tryPromise(async () => (await import("./windows.ts")).holdersOfFile(file)),
});

const heldOnlyBy = (layout: Layout, pids: ReadonlyArray<number>) =>
  Effect.flatMap(LockHolders, (holdersOfLock) =>
    Effect.match(holdersOfLock(path.join(layout.profile, "lockfile")), { onFailure: () => false, onSuccess: (holders) => holders.every((pid) => pids.includes(pid)) }),
  );

const lockTakenWithin = Duration.seconds(10);

export const fileTimeOf = (millis: number) => (BigInt(millis) + 11_644_473_600_000n) * 10_000n;

const mayTakeLock = (rows: ReadonlyArray<Row>, unreadable: ReadonlyArray<Row>, now: number) => {
  const chromes = new Set(rows.filter((row) => /chrome/i.test(row.name ?? "")).map((row) => row.pid));
  const youngSince = fileTimeOf(now - Duration.toMillis(lockTakenWithin));
  return unreadable.some((row) => (row.parent === undefined || !chromes.has(row.parent)) && (row.created === undefined || BigInt(row.created) > youngSince));
};

const holdingIn = (system: NodeJS.Platform, rows: ReadonlyArray<Row>, layout: Layout) =>
  Effect.gen(function* () {
    const listed = holdersOf(system, rows, layout.profile);
    if (system !== "win32" || listed.unreadable.length === 0) return listed;
    if (mayTakeLock(rows, listed.unreadable, yield* Clock.currentTimeMillis)) return listed;
    const readable = listed.holders.map((row) => row.pid);
    return (yield* heldOnlyBy(layout, readable)) ? { ...listed, unreadable: [] } : listed;
  });

const holdingNow = (system: NodeJS.Platform, layout: Layout, table: ProcessTable = processTable(system)) => Effect.flatMap(table, (rows) => holdingIn(system, rows, layout));

export type ProcessTable = Effect.Effect<ReadonlyArray<Row>, SetupFailed>;

const listedBy = <A, E>(listing: Effect.Effect<A, E>, deadline: number) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => (now >= deadline ? Effect.succeedNone : Effect.timeoutOption(listing, Duration.millis(deadline - now))));

const unlisted = new SetupFailed({ setup: "the process table", detail: "no listing before the deadline" });

const settledBy = (system: NodeJS.Platform, layouts: ReadonlyArray<Layout>, table: ProcessTable, settled: number, deadline: number) =>
  Effect.gen(function* () {
    const first = yield* listedBy(table, deadline);
    if (Option.isNone(first)) return yield* unlisted;
    let rows = first.value;
    for (;;) {
      const unsettled = yield* Effect.filter(layouts, (layout) => Effect.map(holdingIn(system, rows, layout), ({ unreadable }) => unreadable.length > 0));
      if (unsettled.length === 0) return rows;
      const remaining = settled - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) return rows;
      const next = yield* listedBy(Effect.andThen(Effect.sleep(Duration.millis(Math.min(100, remaining))), table), settled);
      if (Option.isNone(next)) return rows;
      rows = next.value;
    }
  });

export const settledRows = (system: NodeJS.Platform, layouts: ReadonlyArray<Layout>, within: Duration.Duration, table: ProcessTable = processTable(system)) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => settledBy(system, layouts, table, now + Duration.toMillis(within), now + Duration.toMillis(within)));

export const profileReleased = (layout: Layout, system: NodeJS.Platform = process.platform) =>
  system === "win32"
    ? heldOnlyBy(layout, [])
    : Effect.match(holdingNow(system, layout), { onFailure: () => false, onSuccess: ({ holders, unreadable }) => holders.length === 0 && unreadable.length === 0 });

export const clearLeftovers = (
  layout: Layout,
  system: NodeJS.Platform = process.platform,
  table: ProcessTable = processTable(system),
  ending: Duration.Duration = settleWithin,
  settle: Duration.Duration = ending,
  fresh: ProcessTable = processTable(system),
) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const deadline = started + Duration.toMillis(settleWithin);
    const endBy = Math.min(started + Duration.toMillis(ending), deadline);
    const recorded = Option.getOrUndefined(yield* readRecord(layout));
    const rows = yield* settledBy(system, [layout], table, Math.min(started + Duration.toMillis(settle), endBy), endBy);
    const { holders, unreadable } = yield* holdingIn(system, rows, layout);
    if (unreadable.length > 0) return yield* new ProfileHeld({ profile: layout.profile, reason: "unverifiable" });
    const ours = holders.filter(recordedBy(system, recorded, rows, holders));
    if (ours.length < holders.length) return yield* new ProfileHeld({ profile: layout.profile, reason: "foreign" });
    if (recorded !== undefined && ours.length > 0) {
      const lingering = new ProfileHeld({ profile: layout.profile, reason: "lingering" });
      if (Option.isNone(yield* listedBy(endProcesses(system, recorded, ours), endBy))) return yield* lingering;
      for (;;) {
        const left = yield* listedBy(holdingNow(system, layout, fresh), deadline);
        if (Option.isNone(left)) return yield* lingering;
        if (left.value.holders.length === 0 && left.value.unreadable.length === 0) break;
        const remaining = deadline - (yield* Clock.currentTimeMillis);
        if (remaining <= 0) return yield* lingering;
        yield* Effect.sleep(Duration.millis(Math.min(100, remaining)));
      }
    }
    yield* removeRecord(layout);
    return ours.length;
  });

export const reasonOf = (cause: unknown) => (cause instanceof Error && "code" in cause ? String(cause.code) : String(cause));

export const removed = (layout: Layout, table: ProcessTable) =>
  Effect.andThen(
    clearLeftovers(layout, process.platform, table),
    Effect.try(() => rmSync(layout.root, { recursive: true, force: true })).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced(Duration.millis(50)) })),
  );

export type Reset = { readonly _tag: "Cleared"; readonly profiles: ReadonlyArray<string> } | { readonly _tag: "Pending"; readonly profile: string };

export const resetProfiles = (layouts: ReadonlyArray<Layout>, system: NodeJS.Platform = process.platform, table: ProcessTable = processTable(system)) =>
  Effect.gen(function* () {
    const rows = yield* settledRows(system, layouts, settleWithin, table);
    for (const layout of layouts) {
      const { holders, unreadable } = yield* holdingIn(system, rows, layout);
      if (holders.length > 0 || unreadable.length > 0) return { _tag: "Pending", profile: layout.profile } satisfies Reset;
    }
    for (const layout of layouts) {
      yield* Effect.try({
        try: () => rmSync(layout.profile, { recursive: true, force: true }),
        catch: (cause) => new SetupFailed({ setup: "the profile removal", detail: reasonOf(cause), profile: layout.profile }),
      });
    }
    return { _tag: "Cleared", profiles: layouts.map((layout) => layout.profile) } satisfies Reset;
  });
