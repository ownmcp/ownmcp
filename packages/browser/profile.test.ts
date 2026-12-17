import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Exit, Option } from "effect";
import { processTable, type Row } from "./processes.ts";
import { accountLayout, accountLayouts, clearLeftovers, type Layout, legacyLayout, resetProfiles, writeRecord } from "./profile.ts";
import { longRunning, run, withData } from "./test/support.ts";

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

describe("a record without the creation time", () => {
  const leader = 99_000;
  const rowOf = (pid: number, args: ReadonlyArray<string>): Row => ({ pid, name: undefined, owner: process.getuid?.(), parent: leader, group: leader, created: "1", zombie: false, args });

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
});
