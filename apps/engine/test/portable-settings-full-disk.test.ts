import { describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { PortableSettings, SettingsImported } from "@ownmcp/contracts/portable-settings";
import { ActivityPage } from "@ownmcp/contracts/settings";
import { Effect, Result, Schema } from "effect";
import { settingsFile } from "../src/platform.ts";
import { type Disk, onDisk } from "./full-disk.ts";
import { scratch } from "./harness.ts";
import { actionOver, callAction, enrolled, enrolmentOf, integration, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "./platform-engine.ts";

const limit = (name: string) => ({ key: "class" as const, name, limit: 7 });

const file: Schema.JsonObject = {
  format: "ownmcp-settings",
  version: 1,
  accounts: [
    { account: "a", integration, label: "Fixture site 1", limits: [limit("read"), limit("message")], schedule: { on: false, closedDates: [], rules: [] } },
    { account: "b", integration, label: "Fixture site 2", limits: [limit("read")] },
  ],
};

const started = async (disk: Disk) => {
  await seedAccounts(disk.root);
  const before = new Map<number, () => unknown>();
  let writes = 0;
  const executed = (store: string, statement: string) => {
    if (store !== settingsFile(disk.root) || !statement.startsWith("BEGIN IMMEDIATE")) return;
    writes += 1;
    before.get(writes)?.();
  };
  const target = testEndpoint(scratch("portable-full-endpoint"));
  const { lease } = scriptedLease(() => Effect.die(new Error("No browser starts here.")));
  const engine = runDaemon(platformAt(disk.root, { carrier: disk.carrier, executed }).place, target, undefined, enrolmentOf(sourceWith([enrolled("a"), enrolled("b")]), lease));
  await engine.announced;
  const changesOf = async (account: string) => Schema.decodeUnknownSync(Schema.toType(ActivityPage))(await callAction(target, "activity list", { account })).changes.map(({ change }) => change);
  return {
    stop: engine.stop,
    beforeWrite: (count: number, work: () => unknown) => void before.set(writes + count, work),
    imported: async (): Promise<unknown> => {
      const answer = await actionOver(target, "settings import", file);
      return Result.isSuccess(answer) ? Schema.decodeUnknownSync(SettingsImported)(answer.success).accounts : answer.failure;
    },
    held: async () => ({
      limits: Schema.decodeUnknownSync(PortableSettings)(await callAction(target, "settings export", {})).accounts.map(({ account, limits, schedule }) => [account, limits, schedule]),
      changes: [await changesOf("a"), await changesOf("b")],
    }),
  };
};

const holding = (root: string) => {
  const marker = path.join(scratch("portable-holder"), "held");
  const script = `import { lockSettings } from ${JSON.stringify(path.join(import.meta.dir, "platform-engine.ts"))}; const release = lockSettings(${JSON.stringify(realpathSync(root))}); await Bun.write(${JSON.stringify(marker)}, ""); await Bun.stdin.text(); release();`;
  const holder = Bun.spawn([process.execPath, "-e", script], { stdin: "pipe", stdout: "inherit", stderr: "inherit" });
  for (const deadline = Date.now() + 30_000; !existsSync(marker); Bun.sleepSync(10)) if (Date.now() > deadline) throw new Error("The other process does not hold the settings file.");
  return async () => {
    await holder.stdin.end();
    await holder.exited;
  };
};

type Hindrance = { readonly reason: string; readonly failure: unknown; readonly hinder: (disk: Disk) => () => unknown };

const hindrances: ReadonlyArray<readonly [string, Hindrance]> = [
  ["the disk is full", { reason: "storageFull", failure: { _tag: "StorageFull", store: "the settings store", limit: "volume" }, hinder: (disk) => (disk.fill(), disk.free) }],
  ["another process holds the settings file", { reason: "notSaved", failure: { _tag: "NotSaved" }, hinder: ({ root }) => holding(root) }],
];

const applied = { status: "applied", change: expect.any(String) };

const itemsWith = (rest: unknown) => [
  { account: "a", label: "Fixture site 1", items: [{ setting: "limit", key: "class", name: "read", outcome: applied }, { setting: "limit", key: "class", name: "message", outcome: rest }, { setting: "schedule", outcome: rest }] },
  { account: "b", label: "Fixture site 2", items: [{ setting: "limit", key: "class", name: "read", outcome: rest }] },
];

describe("settings import", () => {
  test.each(hindrances)("names the applied value and every later one as skipped when %s after the first write, also once that is over, and keeps just that value", (_, { reason, hinder }) =>
    onDisk("portable-midway", async (disk) => {
      const { stop, beforeWrite, imported, held } = await started(disk);
      let release: () => unknown = () => {};
      beforeWrite(2, () => {
        release = hinder(disk);
      });
      beforeWrite(3, () => release());
      const answer = await imported();
      await release();
      const kept = await held();
      await stop();
      expect(answer).toEqual(itemsWith({ status: "skipped", reason }));
      expect(kept).toEqual({ limits: [["a", [limit("read")], undefined], ["b", [], undefined]], changes: [[expect.any(String)], []] });
    }));

  test.each(hindrances)("fails and changes nothing when %s from the start, and applies every value afterwards", (_, { failure, hinder }) =>
    onDisk("portable-start", async (disk) => {
      const { stop, imported, held } = await started(disk);
      const before = await held();
      const release = hinder(disk);
      const answer = await imported();
      await release();
      const kept = await held();
      const after = await imported();
      await stop();
      expect({ answer, kept, before }).toEqual({ answer: failure, kept: before, before: { limits: [["a", [], undefined], ["b", [], undefined]], changes: [[], []] } });
      expect(after).toEqual(itemsWith(applied));
    }));
});
