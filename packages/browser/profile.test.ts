import { describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duration, Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { processTable, type Row } from "./processes.ts";
import { accountLayout, accountLayouts, clearLeftovers, type Layout, legacyLayout, LockHolders, resetProfiles, WindowsEnd, writeRecord } from "./profile.ts";
import { longRunning, run, undeletable, withData, withEnvironment } from "./test/support.ts";

const hashes = (directory: string) => {
  const found: Record<string, string> = {};
  const walk = (current: string) => {
    if (!existsSync(current)) return;
    for (const name of readdirSync(current).toSorted()) {
      const file = path.join(current, name);
      if (statSync(file).isDirectory()) walk(file);
      else found[path.relative(directory, file)] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  };
  walk(directory);
  return found;
};

const filled = (layout: Layout) => {
  for (const [file, body] of [
    [path.join(layout.profile, "Default", "Cookies"), "session"],
    [path.join(layout.generations, "g-1", "crash-dumps", "kept.txt"), "generation"],
    [layout.record, "record"],
  ] as const) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
};

const within = (directory: string, file: string) => {
  const relative = path.relative(directory, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

const createdOf = async (pid: number) => Option.getOrThrow(Option.fromUndefinedOr((await Effect.runPromise(processTable())).find((row) => row.pid === pid)?.created));

describe("the browser profile of each account", () => {
  test("R1: a reset over two account layouts and the legacy layout waits for a holder and removes nothing, then clears the three profiles and keeps generations and records", async () => {
    await withData(async (data) => {
      const layouts = [accountLayout(data, "a"), accountLayout(data, "b"), legacyLayout(data)];
      for (const layout of layouts) filled(layout);
      const before = hashes(data);
      const holder = longRunning([`--user-data-dir=${layouts[1]?.profile}`]);
      try {
        await Bun.sleep(300);
        const held = await run(resetProfiles(layouts));
        expect({ held, files: hashes(data) }).toEqual({ held: { _tag: "Pending", profile: accountLayout(data, "b").profile }, files: before });
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
      }
      const cleared = await run(resetProfiles(layouts));
      const kept = Object.fromEntries(Object.entries(before).filter(([file]) => !layouts.some((layout) => within(layout.profile, path.join(data, file)))));
      expect({ cleared, profiles: layouts.map((layout) => existsSync(layout.profile)), files: hashes(data) }).toEqual({
        cleared: { _tag: "Cleared", profiles: layouts.map((layout) => layout.profile) },
        profiles: [false, false, false],
        files: kept,
      });
      expect(Object.keys(kept)).toHaveLength(6);
    });
  }, 60_000);

  test("R2: the accounts A, a and ä/b get three distinct directories under the browser directory, each holding its own paths, and are listed back by name", async () => {
    await withData(async (data) => {
      const accounts = ["A", "a", "ä/b"];
      const layouts = accounts.map((account) => accountLayout(data, account));
      for (const layout of layouts) mkdirSync(layout.root, { recursive: true });
      mkdirSync(legacyLayout(data).generations, { recursive: true });
      const listed = await run(accountLayouts(data));
      expect({
        roots: new Set(layouts.map((layout) => layout.root)).size,
        parents: layouts.map((layout) => path.dirname(layout.root)),
        contained: layouts.map((layout) => [layout.profile, layout.generations, layout.record].every((file) => within(layout.root, file))),
        listed: listed.map((layout) => layout.account).toSorted(),
        same: listed.every((layout) => layout.root === accountLayout(data, layout.account).root),
      }).toEqual({
        roots: 3,
        parents: [path.join(data, "browser"), path.join(data, "browser"), path.join(data, "browser")],
        contained: [true, true, true],
        listed: accounts.toSorted(),
        same: true,
      });
    });
  });

  test("R4: the account directories list in account order, whatever order the file system gives", async () => {
    await withData(async (data) => {
      const accounts = ["f", "a", "e", "b", "c", "d"];
      for (const account of accounts) mkdirSync(accountLayout(data, account).root, { recursive: true });
      expect((await run(accountLayouts(data))).map((layout) => layout.account)).toEqual(accounts.toSorted());
    });
  });

  test("R3: a record whose profile leaves its account directory is refused, and the recorded holder keeps running", async () => {
    await withData(async (data) => {
      const layout = accountLayout(data, "a");
      const cleared = async (profile: string) => {
        const holder = longRunning([`--user-data-dir=${layout.profile}`]);
        try {
          await Bun.sleep(300);
          await run(writeRecord(layout, { pid: holder.pid, created: await createdOf(holder.pid), profile }));
          const exit = await run(Effect.exit(clearLeftovers(layout)));
          const ended = await Promise.race([holder.exited.then(() => true), Bun.sleep(1_000).then(() => false)]);
          return { cleared: Exit.isSuccess(exit) ? exit.value : Exit.findErrorOption(exit).pipe(Option.map((error) => error._tag), Option.getOrUndefined), ended };
        } finally {
          holder.kill("SIGKILL");
          await holder.exited;
        }
      };
      expect({ outside: await cleared(path.join(layout.root, "..", "62", "profile")), own: await cleared(layout.profile) }).toEqual({
        outside: { cleared: "ProfileHeld", ended: false },
        own: { cleared: 1, ended: true },
      });
    });
  }, 60_000);
});

const exiting: Row = { pid: 4242, name: undefined, owner: undefined, parent: 1, group: 4242, created: "1", zombie: false, args: undefined };

const tableOf = (unreadableReads: number) => {
  let reads = 0;
  return Effect.sync((): ReadonlyArray<Row> => (reads++ < unreadableReads ? [exiting] : []));
};

const stalledAfter = (unreadableReads: number) => {
  let reads = 0;
  return Effect.suspend((): Effect.Effect<ReadonlyArray<Row>> => (reads++ < unreadableReads ? Effect.succeed([exiting]) : Effect.never));
};

const outcomeOf = <A>(exit: Exit.Exit<A, { readonly _tag: string; readonly reason?: string }> | undefined) => {
  if (exit === undefined) return "waiting";
  if (Exit.isSuccess(exit)) return exit.value;
  return Option.match(Exit.findErrorOption(exit), { onNone: () => "defect", onSome: (error) => `${error._tag} ${error.reason ?? ""}`.trim() });
};

const observed = <A>(check: Effect.Effect<A, { readonly _tag: string; readonly reason?: string }>, steps: ReadonlyArray<Duration.Duration>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(check);
    const seen: Array<unknown> = [];
    for (const step of steps) {
      yield* TestClock.adjust(step);
      seen.push(outcomeOf(fiber.pollUnsafe()));
    }
    yield* Fiber.interrupt(fiber);
    return seen;
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

describe("the profile checks while a Chrome process exits", () => {
  test("U1: a Chrome row that is unreadable while it exits and then leaves the table lets the check clear the profile", async () => {
    await withData(async (_, layout) => {
      expect(await observed(clearLeftovers(layout, "linux", tableOf(3)), [Duration.millis(350)])).toEqual([0]);
    });
  });

  test("U2: a row that stays unreadable fails the check before a generation start as unverifiable once 25 s end, and not before", async () => {
    await withData(async (_, layout) => {
      expect(await observed(clearLeftovers(layout, "linux", tableOf(Number.POSITIVE_INFINITY)), [Duration.millis(24_850), Duration.millis(200)])).toEqual(["waiting", "ProfileHeld unverifiable"]);
    });
  });

  test("U3: a reset over two layouts waits out a Chrome row that is unreadable while it exits and then clears both profiles", async () => {
    await withData(async (data) => {
      const layouts = [accountLayout(data, "a"), legacyLayout(data)];
      expect(await observed(resetProfiles(layouts, "linux", tableOf(3)), [Duration.millis(350)])).toEqual([{ _tag: "Cleared", profiles: layouts.map((layout) => layout.profile) }]);
    });
  });

  test("U4: a listing that stalls after an unreadable row ends the check before a generation start and the reset once 25 s end, and not before", async () => {
    await withData(async (data, layout) => {
      const steps = [Duration.millis(24_950), Duration.millis(50)];
      expect({
        start: await observed(clearLeftovers(layout, "linux", stalledAfter(1)), steps),
        reset: await observed(resetProfiles([layout], "linux", stalledAfter(1)), steps),
      }).toEqual({ start: ["waiting", "ProfileHeld unverifiable"], reset: ["waiting", { _tag: "Pending", profile: legacyLayout(data).profile }] });
    });
  });

  test("U5: a recorded holder that outlives its end after a long unreadable row fails the check as lingering once 25 s end from the call, and not before", async () => {
    await withData(async (_, layout) => {
      const holder: Row = { pid: 4243, name: undefined, owner: undefined, parent: 1, group: 4243, created: "1", zombie: false, args: ["chrome", `--user-data-dir=${layout.profile}`] };
      await run(writeRecord(layout, { pid: holder.pid, created: "1", profile: layout.profile }));
      let reads = 0;
      const table = Effect.sync((): ReadonlyArray<Row> => (reads++ < 200 ? [exiting, holder] : [holder]));
      const check = clearLeftovers(layout, "linux", table, Duration.seconds(25), Duration.seconds(25), Effect.succeed([holder]));
      expect(await observed(check, [Duration.millis(24_950), Duration.millis(100)])).toEqual(["waiting", "ProfileHeld lingering"]);
    });
  });

  test("U6: a first listing that stalls ends the check before a generation start and the reset once 25 s end, and not before", async () => {
    await withData(async (data, layout) => {
      const steps = [Duration.millis(24_950), Duration.millis(100)];
      expect({
        start: await observed(clearLeftovers(layout, "linux", Effect.never), steps),
        reset: await observed(resetProfiles([layout], "linux", Effect.never), steps),
      }).toEqual({ start: ["waiting", "SetupFailed"], reset: ["waiting", "SetupFailed"] });
    });
  });
});

const sleeping = async (count: number) => {
  const children = Array.from({ length: count }, () => spawn("sleep", ["300"], { detached: true, stdio: "ignore" }));
  const rows = await Effect.runPromise(processTable());
  return { children, rows: children.map(({ pid }) => Option.getOrThrow(Option.fromUndefinedOr(rows.find((row) => row.pid === pid)))) };
};

const signalled = async (children: ReadonlyArray<ChildProcess>) => {
  await Bun.sleep(300);
  return children.map(({ signalCode }) => signalCode);
};

describe.skipIf(process.platform === "win32")("the end of a recorded Chrome and its processes", () => {
  test("K1: a number that another process has taken since the listing gets no signal, as a member or as the leader of the group", async () => {
    await withData(async (_, layout) => {
      const { children, rows } = await sleeping(3);
      try {
        const [leader, member, taken] = rows.map((row): Row => ({ ...row, group: rows[0]?.pid, args: ["chrome", `--user-data-dir=${layout.profile}`] }));
        if (leader === undefined || member === undefined || taken === undefined) throw new Error("three processes are listed");
        const before = (row: Row): Row => ({ ...row, created: "an earlier start" });
        const cleared = async (recorded: Row, listed: ReadonlyArray<Row>) => {
          await run(writeRecord(layout, { pid: recorded.pid, created: recorded.created ?? "", profile: layout.profile }));
          return run(clearLeftovers(layout, process.platform, Effect.succeed(listed), Duration.seconds(25), Duration.zero, Effect.succeed([])));
        };
        const asLeader = { cleared: await cleared(before(taken), [before(taken)]), signals: await signalled(children) };
        const asMember = { cleared: await cleared(leader, [leader, member, before(taken)]), signals: await signalled(children) };
        expect({ asLeader, asMember }).toEqual({
          asLeader: { cleared: 1, signals: [null, null, null] },
          asMember: { cleared: 3, signals: ["SIGKILL", "SIGKILL", null] },
        });
      } finally {
        for (const child of children) child.kill("SIGKILL");
      }
    });
  }, 60_000);

  test("K4: a number that ps has no answer for gets no signal", async () => {
    await withData(async (data, layout) => {
      const { children, rows } = await sleeping(2);
      try {
        const listed = rows.map((row): Row => ({ ...row, group: rows[0]?.pid, args: ["chrome", `--user-data-dir=${layout.profile}`] }));
        await run(writeRecord(layout, { pid: listed[0]?.pid ?? 0, created: listed[0]?.created ?? "", profile: layout.profile }));
        const silent = path.join(data, "silent");
        mkdirSync(silent);
        writeFileSync(path.join(silent, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        const cleared = await withEnvironment({ PATH: `${silent}${path.delimiter}${process.env["PATH"] ?? ""}` }, () =>
          run(clearLeftovers(layout, "darwin", Effect.succeed(listed), Duration.seconds(25), Duration.zero, Effect.succeed([]))),
        );
        expect({ cleared, signals: await signalled(children) }).toEqual({ cleared: 2, signals: [null, null] });
      } finally {
        for (const child of children) child.kill("SIGKILL");
      }
    });
  }, 60_000);

  test.skipIf(process.platform !== "darwin")("K2: twelve processes are ended within 3 s on a Mac where each ps takes 300 ms", async () => {
    await withData(async (data, layout) => {
      const { children, rows } = await sleeping(12);
      try {
        const listed = rows.map((row): Row => ({ ...row, group: rows[0]?.pid, args: ["chrome", `--user-data-dir=${layout.profile}`] }));
        await run(writeRecord(layout, { pid: listed[0]?.pid ?? 0, created: listed[0]?.created ?? "", profile: layout.profile }));
        const slow = path.join(data, "slow");
        mkdirSync(slow);
        writeFileSync(path.join(slow, "ps"), '#!/bin/sh\nsleep 0.3\nexec /bin/ps "$@"\n', { mode: 0o755 });
        const exit = await withEnvironment({ PATH: `${slow}${path.delimiter}${process.env["PATH"] ?? ""}` }, () =>
          run(Effect.exit(clearLeftovers(layout, "darwin", Effect.succeed(listed), Duration.seconds(3), Duration.zero, Effect.succeed([])))),
        );
        expect({ outcome: outcomeOf(exit), signals: await signalled(children) }).toEqual({ outcome: 12, signals: children.map(() => "SIGKILL") });
      } finally {
        for (const child of children) child.kill("SIGKILL");
      }
    });
  }, 60_000);
});

const windowsTime = (millis: number) => String((BigInt(millis) + 11_644_473_600_000n) * 10_000n);

const windowsChrome = (pid: number, parent: number, bornAt: number | undefined, args?: ReadonlyArray<string>): Row => ({
  pid,
  name: "chrome.exe",
  owner: undefined,
  parent,
  group: undefined,
  created: bornAt === undefined ? undefined : windowsTime(bornAt),
  zombie: false,
  args,
});

const foreignChrome = [windowsChrome(5000, 1, -60_000), windowsChrome(5001, 5000, 0)];

const lockedBy = (holders: (file: string) => ReadonlyArray<number>) => (file: string) => Effect.sync(() => holders(file));

const nobody = lockedBy(() => []);

describe("a Chrome on Windows whose command line is unreadable", () => {
  const start = (layout: Layout, table: Effect.Effect<ReadonlyArray<Row>>, holders: typeof LockHolders.Service) => Effect.provideService(clearLeftovers(layout, "win32", table), LockHolders, holders);
  const reset = (layouts: ReadonlyArray<Layout>, table: Effect.Effect<ReadonlyArray<Row>>, holders: typeof LockHolders.Service) =>
    Effect.provideService(resetProfiles(layouts, "win32", table), LockHolders, holders);

  test("L1: blocks neither a start nor a reset while the lock file of the profile has no holder, although a child process of that Chrome has just started", async () => {
    await withData(async (_, layout) => {
      const table = Effect.succeed(foreignChrome);
      expect({ start: await observed(start(layout, table, nobody), [Duration.zero]), reset: await observed(reset([layout], table, nobody), [Duration.zero]) }).toEqual({
        start: [0],
        reset: [{ _tag: "Cleared", profiles: [layout.profile] }],
      });
    });
  });

  test("L2: leaves the recorded Chrome on the profile to be ended, although that Chrome holds the lock file", async () => {
    await withData(async (_, layout) => {
      await run(writeRecord(layout, { pid: 4000, created: windowsTime(-90_000), profile: layout.profile }));
      const own = windowsChrome(4000, 1, -90_000, ["chrome.exe", `--user-data-dir=${layout.profile}`]);
      const ended: Array<number> = [];
      const table = Effect.sync(() => (ended.includes(own.pid) ? foreignChrome : [own, ...foreignChrome]));
      const check = clearLeftovers(layout, "win32", table, Duration.seconds(25), Duration.seconds(25), table).pipe(
        Effect.provideService(LockHolders, lockedBy(() => (ended.includes(own.pid) ? [] : [own.pid]))),
        Effect.provideService(WindowsEnd, (pid) => Effect.sync(() => ended.push(pid))),
      );
      expect({ cleared: await observed(check, [Duration.zero]), ended }).toEqual({ cleared: [1], ended: [4000] });
    });
  });

  test("L3: blocks the account whose lock file it holds and no other account", async () => {
    await withData(async (data) => {
      const [a, b] = [accountLayout(data, "a"), accountLayout(data, "b")];
      const table = Effect.succeed(foreignChrome);
      const holders = lockedBy((file) => (file === path.join(a.profile, "lockfile") ? [5000] : []));
      const steps = [Duration.millis(24_950), Duration.millis(50)];
      expect({
        a: await observed(start(a, table, holders), steps),
        b: await observed(start(b, table, holders), steps),
        reset: await observed(reset([b, a], table, holders), steps),
      }).toEqual({ a: ["waiting", "ProfileHeld unverifiable"], b: [0, 0], reset: ["waiting", { _tag: "Pending", profile: a.profile }] });
    });
  });

  test("L4: blocks for the first 10 s of its browser process while the lock file has no holder yet, or until that process ends", async () => {
    await withData(async (_, layout) => {
      const young = [windowsChrome(5000, 1, -4_000)];
      let reads = 0;
      const ending = Effect.sync(() => (reads++ < 3 ? young : []));
      expect({
        aging: await observed(start(layout, Effect.succeed(young), nobody), [Duration.millis(5_950), Duration.millis(100)]),
        ending: await observed(start(layout, ending, nobody), [Duration.millis(250), Duration.millis(100)]),
      }).toEqual({ aging: ["waiting", 0], ending: ["waiting", 0] });
    });
  });

  test.each<[string, ReadonlyArray<Row>, typeof LockHolders.Service]>([
    ["the holders of the lock file cannot be read", foreignChrome, () => Effect.fail("RmGetList failed")],
    ["the lock file is held by a process outside the list", foreignChrome, lockedBy(() => [7000])],
    ["the start time of its browser process is unknown", [windowsChrome(5000, 1, undefined)], nobody],
  ])("L5: blocks when %s", async (_, rows, holders) => {
    await withData(async (__, layout) => {
      expect(await observed(start(layout, Effect.succeed(rows), holders), [Duration.millis(24_950), Duration.millis(50)])).toEqual(["waiting", "ProfileHeld unverifiable"]);
    });
  });

  test.each(["darwin", "linux"] as const)("L6: on %s an unreadable Chrome blocks as before, and no lock file is read", async (system) => {
    await withData(async (_, layout) => {
      let asked = 0;
      const check = Effect.provideService(clearLeftovers(layout, system, Effect.succeed(foreignChrome)), LockHolders, lockedBy(() => ((asked += 1), [])));
      expect({ seen: await observed(check, [Duration.millis(24_950), Duration.millis(50)]), asked }).toEqual({ seen: ["waiting", "ProfileHeld unverifiable"], asked: 0 });
    });
  });
});

test.skipIf(process.getuid?.() === 0)("R8: a reset that cannot delete a file of the profile fails, and clears the profile once the file can be deleted", async () => {
  await withData(async (_, layout) => {
    filled(layout);
    const cookies = path.join(layout.profile, "Default", "Cookies");
    const release = await undeletable(cookies);
    try {
      const refused = outcomeOf(await run(Effect.exit(resetProfiles([layout]))));
      expect({ refused, kept: existsSync(cookies) }).toEqual({ refused: "SetupFailed", kept: true });
    } finally {
      await release();
    }
    expect({ cleared: await run(resetProfiles([layout])), kept: existsSync(layout.profile) }).toEqual({ cleared: { _tag: "Cleared", profiles: [layout.profile] }, kept: false });
  });
}, 60_000);

describe("a record without the creation time", () => {
  const leader = 99_000;
  const rowOf = (pid: number, args: ReadonlyArray<string>): Row => ({ pid, name: undefined, owner: process.getuid?.(), parent: leader, group: leader, created: String(pid - leader + 1), zombie: false, args });

  const cleared = (holdsProfile: boolean) =>
    withData(async (_, layout) => {
      await run(writeRecord(layout, { pid: leader, profile: layout.profile }));
      const table = Effect.succeed([
        rowOf(leader, ["chrome", holdsProfile ? `--user-data-dir=${layout.profile}` : "--user-data-dir=/elsewhere"]),
        rowOf(leader + 1, ["chrome", "--type=renderer", `--user-data-dir=${layout.profile}`]),
      ]);
      const exit = await run(Effect.exit(clearLeftovers(layout, process.platform, table)));
      return Exit.isSuccess(exit) ? exit.value : Exit.findErrorOption(exit).pipe(Option.map((error) => `${error._tag} ${"reason" in error ? error.reason : ""}`), Option.getOrUndefined);
    });

  test("R5: claims the recorded process and its helper only while that process holds the profile", async () => {
    expect({ holds: await cleared(true), elsewhere: await cleared(false) }).toEqual({ holds: 2, elsewhere: "ProfileHeld foreign" });
  });

  const windowsOutcome = (recordCreated: string | undefined, leaderCreated: string | undefined) =>
    withData(async (_, layout) => {
      await run(writeRecord(layout, { pid: 4000, ...(recordCreated === undefined ? {} : { created: recordCreated }), profile: layout.profile }));
      const holding = ["chrome", `--user-data-dir=${layout.profile}`];
      const table = Effect.succeed<ReadonlyArray<Row>>([
        { pid: 4000, name: "chrome.exe", owner: undefined, parent: 1, group: undefined, created: leaderCreated, zombie: false, args: holding },
        { pid: 6000, name: "chrome.exe", owner: undefined, parent: 4000, group: undefined, created: "100", zombie: false, args: holding },
      ]);
      const ended: Array<number> = [];
      const exit = await run(Effect.exit(Effect.provideService(clearLeftovers(layout, "win32", table), WindowsEnd, (pid) => Effect.sync(() => ended.push(pid)))));
      const outcome = Option.match(Exit.isSuccess(exit) ? Option.none() : Exit.findErrorOption(exit), { onNone: () => "listed", onSome: (error) => `${error._tag} ${"reason" in error ? error.reason : ""}` });
      return { outcome, ended };
    });

  test("R6: on Windows claims no child of the recorded process that is older than that process, as old as it, or whose age is unknown", async () => {
    const foreign = { outcome: "ProfileHeld foreign", ended: [] };
    expect({ older: await windowsOutcome(undefined, "200"), same: await windowsOutcome(undefined, "100"), unknown: await windowsOutcome(undefined, undefined) }).toEqual({ older: foreign, same: foreign, unknown: foreign });
  });

  test("R7: on Windows a record with the creation time still ends a child as old as the recorded process, and a record without it ends nothing", async () => {
    expect({ complete: (await windowsOutcome("100", "100")).ended, partial: await windowsOutcome(undefined, "100") }).toEqual({ complete: [4000, 6000], partial: { outcome: "ProfileHeld foreign", ended: [] } });
  });
});
