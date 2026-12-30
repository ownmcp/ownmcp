import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PortableSettings, SettingsImported } from "@ownmcp.dev/contracts/portable-settings";
import type { Rule } from "@ownmcp.dev/contracts/schedule";
import { ActivityPage, type LimitKey, LimitShown, ScheduleShown } from "@ownmcp.dev/contracts/settings";
import { Effect, Result, Schema } from "effect";
import type { Enrolled } from "../src/accounts.ts";
import { settingsFile } from "../src/platform.ts";
import { actionOver, callAction, enrolled, enrolledOpen, enrolmentOf, entryEngine, fixtureSite, type FixtureOptions, grantOver, integration, mcpAt, openIntegration, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "./platform-engine.ts";

const directories: Array<string> = [];

const stops: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-portable-"));
  directories.push(directory);
  return directory;
};

type Target = Parameters<typeof actionOver>[0];

const profile = { id: "work-laptop", label: "Assistant at work", desktopControl: true };

const engineWith = async (accounts: ReadonlyArray<Enrolled>, options: FixtureOptions = {}, root = made()) => {
  await seedAccounts(root);
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, profile] }));
  const target = testEndpoint(made());
  const { lease } = scriptedLease(() => Effect.die(new Error("No browser starts here.")));
  const daemon = runDaemon(platformAt(root, options).place, target, undefined, enrolmentOf(sourceWith(accounts), lease));
  await daemon.announced;
  stops.push(daemon.stop);
  return target;
};

const decodeFile = Schema.decodeUnknownSync(PortableSettings, { onExcessProperty: "error" });
const decodeImported = Schema.decodeUnknownSync(SettingsImported);
const decodeLimits = Schema.decodeUnknownSync(Schema.toType(LimitShown));
const decodeSchedule = Schema.decodeUnknownSync(Schema.toType(ScheduleShown));
const decodeActivity = Schema.decodeUnknownSync(Schema.toType(ActivityPage));

const exported = async (target: Target) => decodeFile(await callAction(target, "settings export", {}));

const imported = async (target: Target, file: Schema.JsonObject) => decodeImported(await callAction(target, "settings import", file)).accounts;

const changesOf = async (target: Target, account: string) => decodeActivity(await callAction(target, "activity list", { account, limit: 100 })).changes;

const revisionOf = async (target: Target, account: string, key: LimitKey, name: string | null) => decodeLimits(await callAction(target, "limit show", { account })).limits.find((row) => row.key === key && row.name === name)?.configured.revision ?? "";

const limitTo = async (target: Target, account: string, key: LimitKey, name: string | null, limit: number) =>
  callAction(target, "limit set", { account, key, ...(name === null ? {} : { name }), limit, expectedRevision: await revisionOf(target, account, key, name) });

const scheduleTo = async (target: Target, account: string, rules: ReadonlyArray<Rule>, closedDates: ReadonlyArray<string> = []) =>
  callAction(target, "schedule set", { account, rules: rules.map((rule) => ({ rule })), closedDates, expectedRevision: decodeSchedule(await callAction(target, "schedule show", { account })).revision });

const monday: Rule = { weekdays: ["monday"], start: "09:00", end: "16:00", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04" };

const sunday: Rule = { ...monday, weekdays: ["sunday"], classes: ["read"] };

const outcomes = (accounts: Awaited<ReturnType<typeof imported>>) =>
  accounts.flatMap(({ account, items }) =>
    items.map((item) => {
      const setting = item.setting === "limit" ? (item.name ?? item.key) : item.setting;
      const { outcome } = item;
      if (outcome.status === "skipped") return `${account} ${setting} ${outcome.reason}`;
      return `${account} ${setting} ${outcome.status}${outcome.status === "refused" ? `: ${outcome.text}` : ""}`;
    }),
  );

const receiptsIn = (accounts: Awaited<ReturnType<typeof imported>>) => accounts.flatMap(({ items }) => items.flatMap(({ outcome }) => (outcome.status === "applied" ? [outcome.change] : [])));

const fileWith = (accounts: ReadonlyArray<Schema.JsonObject>, fields: Schema.JsonObject = {}): Schema.JsonObject => ({ format: "ownmcp-settings", version: 1, accounts, ...fields });

const entry = (account: string, limits: ReadonlyArray<readonly [LimitKey, string | null, number]>, fields: Schema.JsonObject = {}): Schema.JsonObject => ({
  account,
  integration,
  label: account === "a" ? "Fixture site 1" : "Fixture site 2",
  limits: limits.map(([key, name, limit]) => ({ key, name, limit })),
  ...fields,
});

const reversed = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) return value.map(reversed);
  return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).reverse().map(([key, held]) => [key, reversed(held)])) : value;
};

const refusalOf = async (target: Target, file: unknown) => {
  const answer = await actionOver(target, "settings import", file);
  if (Result.isSuccess(answer)) return "imported";
  const { failure } = answer;
  return failure._tag === "InputInvalid" ? { text: failure.details[0].text, paths: failure.paths } : failure._tag;
};

describe("settings export and settings import", () => {
  test("bring back a saved limit and a schedule with two equal rules with receipts that activity list shows, and a second import changes nothing", async () => {
    const target = await engineWith([enrolled("a"), enrolled("b")]);
    await limitTo(target, "a", "class", "message", 30);
    await limitTo(target, "a", "day", null, 900);
    await scheduleTo(target, "a", [monday, sunday, monday], ["2027-12-24", "2027-12-31"]);
    const file = await exported(target);
    await limitTo(target, "a", "class", "message", 12);
    await scheduleTo(target, "a", [sunday]);
    const before = (await changesOf(target, "a")).map(({ change }) => change);
    const first = await imported(target, file);
    const changes = await changesOf(target, "a");
    const again = await exported(target);
    const second = await imported(target, file);
    const datesReversed = await imported(target, fileWith(file.accounts.map(({ schedule, ...account }) => ({ ...account, ...(schedule === undefined ? {} : { schedule: { ...schedule, closedDates: [...schedule.closedDates].reverse() } }) }))));
    const shuffled = await imported(target, fileWith(file.accounts.map((account) => Object.fromEntries(Object.entries(account).map(([key, value]) => [key, reversed(value)])))));
    expect(file).toEqual({
      format: "ownmcp-settings",
      version: 1,
      accounts: [
        { account: "a", integration, label: "Fixture site 1", limits: [{ key: "class", name: "message", limit: 30 }, { key: "day", name: null, limit: 900 }], schedule: { on: true, closedDates: ["2027-12-24", "2027-12-31"], rules: [monday, sunday, monday] } },
        { account: "b", integration, label: "Fixture site 2", limits: [] },
      ],
    });
    expect(outcomes(first)).toEqual(["a message applied", "a day unchanged", "a schedule applied"]);
    expect(changes.map(({ change }) => change).filter((change) => !before.includes(change)).sort()).toEqual([...receiptsIn(first)].sort());
    expect(changes.filter(({ change }) => receiptsIn(first).includes(change)).map(({ setting, by }) => [setting, by.kind])).toEqual([["schedule", "owner"], ["limit", "owner"]]);
    expect(again).toEqual(file);
    expect([outcomes(second), outcomes(datesReversed), outcomes(shuffled)]).toEqual([1, 2, 3].map(() => ["a message unchanged", "a day unchanged", "a schedule unchanged"]));
    expect(await changesOf(target, "a")).toEqual(changes);
  });

  test("refuse a limit above its maximum and a rule that ends before it starts with the sentence of the check, skip a limit the recipe does not name, and apply the others", async () => {
    const target = await engineWith([enrolled("a"), enrolled("b")]);
    const answer = await imported(
      target,
      fileWith([
        entry("a", [["class", "read", 700], ["class", "message", 51], ["class", "constructor", 9], ["day", "read", 9], ["route", "api", 20]], { schedule: { on: true, closedDates: [], rules: [monday, { ...monday, end: "08:00" }] } }),
        entry("b", [["class", "message", 50]], { label: "Work" }),
      ]),
    );
    const refused = answer[0]?.items.find(({ setting }) => setting === "schedule")?.outcome;
    expect(outcomes(answer).filter((line) => !line.startsWith("a schedule"))).toEqual(["a read applied", "a message refused: The limit 51 exceeds the maximum 50 of this class.", "a constructor unknownLimit", "a read unknownLimit", "a api applied", "b message applied", "b label labelsNotImported"]);
    expect(refused).toEqual({ status: "refused", text: expect.stringContaining("the end must come after the start"), paths: ["/accounts/0/schedule/rules/1/end"] });
    expect(answer[0]?.items.map(({ outcome }) => ("paths" in outcome ? outcome.paths : [])).slice(0, 2)).toEqual([[], ["/accounts/0/limits/1/limit"]]);
    expect((await exported(target)).accounts.map(({ label, limits, schedule }) => [label, limits, schedule])).toEqual([
      ["Fixture site 1", [{ key: "class", name: "read", limit: 700 }, { key: "route", name: "api", limit: 20 }], undefined],
      ["Fixture site 2", [{ key: "class", name: "message", limit: 50 }], undefined],
    ]);
  });

  test("switch the active times off with a file that says so, and keep them off in the next export", async () => {
    const target = await engineWith([enrolled("a")]);
    await scheduleTo(target, "a", [monday]);
    const off = { on: false, closedDates: [], rules: [monday] };
    const answers = [await imported(target, fileWith([entry("a", [], { schedule: off })])), await imported(target, fileWith([entry("a", [], { schedule: off })]))];
    expect(answers.map(outcomes)).toEqual([["a schedule applied"], ["a schedule unchanged"]]);
    expect((await exported(target)).accounts[0]?.schedule).toEqual(off);
  });

  test("list an account without a recipe between two others without its settings, and skip only that account on an import", async () => {
    const target = await engineWith([enrolled("a"), { ...enrolled("u"), integration: "site-gone" }, enrolledOpen("b")]);
    const before = await exported(target);
    const schedule = { on: false, closedDates: [], rules: [] };
    const answer = await imported(target, fileWith([entry("a", [["class", "read", 7]]), { ...entry("u", [["class", "read", 7]], { schedule }), integration: "site-gone", label: "site-gone 2" }, { ...entry("b", [["class", "read", 7]]), integration: openIntegration, label: "Fixture site open 3" }]));
    expect(before.accounts).toEqual([
      { account: "a", integration, label: "Fixture site 1", limits: [] },
      { account: "u", integration: "site-gone", label: "site-gone 2" },
      { account: "b", integration: openIntegration, label: "Fixture site open 3", limits: [] },
    ]);
    expect(outcomes(answer)).toEqual(["a read applied", "u read uncoveredAccount", "u schedule uncoveredAccount", "b read applied"]);
  });

  test("skip an account of another device and name the accounts of its integration here, and take a selector under another integration for unknown", async () => {
    const target = await engineWith([enrolled("a"), { ...enrolled("u"), integration: "gone" }, enrolled("b")]);
    const answer = await imported(target, fileWith([entry("elsewhere", [["class", "read", 7]], { schedule: { on: false, closedDates: [], rules: [] } }), { ...entry("a", [["class", "read", 7]]), integration: "gone" }]));
    expect(outcomes(answer)).toEqual(["elsewhere read unknownAccount", "elsewhere schedule unknownAccount", "a read unknownAccount"]);
    expect(answer.map(({ accountsHere }) => accountsHere)).toEqual([[{ account: "a", label: "Fixture site 1" }, { account: "b", label: "Fixture site 3" }], [{ account: "u", label: "gone 2" }]]);
    expect(await changesOf(target, "a")).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("keep what was applied in the answer when the store locks midway, and fail when it is locked from the start", async () => {
    const root = made();
    const away = `${settingsFile(root)}.away`;
    let armed = false;
    const commit = (file: string) => {
      if (!armed || file !== settingsFile(root)) return undefined;
      armed = false;
      renameSync(file, away);
      return undefined;
    };
    const target = await engineWith([enrolled("a"), enrolled("b")], { commit }, root);
    const file = fileWith([entry("a", [["class", "read", 7], ["class", "message", 7]], { schedule: { on: false, closedDates: [], rules: [] } }), entry("b", [["class", "read", 7]])]);
    armed = true;
    const answer = await imported(target, file);
    const locked = [await refusalOf(target, file), Result.isFailure(await actionOver(target, "settings export", {}))];
    renameSync(away, settingsFile(root));
    expect(outcomes(answer)).toEqual(["a read applied", "a message storeLocked", "a schedule storeLocked", "b read storeLocked"]);
    expect(locked).toEqual(["StoreMissing", true]);
    expect((await changesOf(target, "a")).map(({ change }) => change)).toEqual(receiptsIn(answer));
    expect(await changesOf(target, "b")).toEqual([]);
  });

  test("refuse a whole file with another format, a newer version, an unknown field or a doubled name before the first write", async () => {
    const target = await engineWith([enrolled("a"), enrolled("b")]);
    const good = entry("a", [["class", "read", 7]]);
    const refusals = [
      await refusalOf(target, { ...fileWith([good]), format: "other" }),
      await refusalOf(target, {}),
      await refusalOf(target, fileWith([good], { version: 2, later: true })),
      await refusalOf(target, fileWith([good], { version: 0 })),
      await refusalOf(target, fileWith([good, { ...entry("b", []), paused: true }])),
      await refusalOf(target, fileWith([good, entry("b", []), good])),
      await refusalOf(target, fileWith([good, entry("b", [["class", "read", 7], ["class", "message", 7], ["class", "read", 8]])])),
    ];
    const noFile = "This is no settings file of OwnMCP, so nothing was imported. Create one with settings export.";
    const differs = "The file differs from what settings export writes, so nothing was imported. Correct the named place, then import it again.";
    expect(refusals).toEqual([
      { text: noFile, paths: ["/format"] },
      { text: noFile, paths: ["/format"] },
      { text: "This file was made by a newer version of OwnMCP, so nothing was imported. Update OwnMCP, then import it again.", paths: ["/version"] },
      { text: differs, paths: ["/version"] },
      { text: differs, paths: ["/accounts/1/paused"] },
      { text: "The file names an account twice, so nothing was imported. Keep one entry for each account, then import it again.", paths: ["/accounts/2/account"] },
      { text: "The file names a limit of one account twice, so nothing was imported. Keep one value for each limit, then import it again.", paths: ["/accounts/1/limits/2"] },
    ]);
    expect([await changesOf(target, "a"), await changesOf(target, "b")]).toEqual([[], []]);
  });

  test("export no sign-in, receipt, revision, earlier value, state, client, grant or path of an installation that holds them all", async () => {
    const root = made();
    const signedIn: Enrolled = { ...enrolled("a", true), folder: "folder-of-the-browser", bindings: [{ origin: "http://127.0.0.1:8787", subject: "pat@example.org" }] };
    const target = await engineWith([signedIn], {}, root);
    await grantOver(target, { principal: { entry: "stdio", profile: profile.id }, selection: { kind: "namedAccounts" }, newTools: "off", known: ["send_message"], entries: [] }, ["a"]);
    await limitTo(target, "a", "class", "message", 41);
    await limitTo(target, "a", "class", "message", 30);
    await scheduleTo(target, "a", [sunday]);
    await scheduleTo(target, "a", [monday]);
    const changes = await changesOf(target, "a");
    const held = ["41", "sunday", "paused", "device-1", root, signedIn.folder ?? "", "pat@example.org", "127.0.0.1", profile.id, profile.label, "send_message", "local-user", ...changes.flatMap(({ change, before, after }) => [change, before, after])];
    const file = await exported(target);
    expect(changes).toHaveLength(4);
    expect(held.filter((value) => JSON.stringify(file).includes(value))).toEqual([]);
    expect(file.accounts).toEqual([{ account: "a", integration, label: "Fixture site 1", limits: [{ key: "class", name: "message", limit: 30 }], schedule: { on: true, closedDates: [], rules: [monday] } }]);
  });

  test("are absent from the tools of an assistant with desktop control, and a call by name changes nothing", async () => {
    const target = await engineWith([enrolled("a")]);
    await grantOver(target, { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] }, ["a"]);
    const client = await mcpAt(target, "default");
    stops.unshift(async () => client.close());
    const listed = await client.listed();
    const replies = [await client.called("ownmcp_settings_export", {}), await client.called("ownmcp_settings_import", fileWith([entry("a", [["class", "read", 7]])]))];
    expect({ controls: listed.includes("ownmcp_limit_set"), portable: listed.filter((name) => /export|import/u.test(name)) }).toEqual({ controls: true, portable: [] });
    expect(replies.map(({ error, result }) => [error?.code, result])).toEqual([1, 2].map(() => [-32602, undefined]));
    expect(await changesOf(target, "a")).toEqual([]);
  });

  test("work from the command line with a file, where a folder, a broken file and a newer file change nothing", async () => {
    const engine = await entryEngine(made, [enrolled("a"), enrolled("b")], fixtureSite());
    stops.push(engine.stop);
    const files = made();
    const written = (name: string, text: string) => {
      const file = path.join(files, name);
      writeFileSync(file, text);
      return file;
    };
    const importing = (file: string) => engine.cli(["settings", "import", "--input", file]);
    await limitTo(engine.target, "a", "class", "read", 7);
    const saved = await engine.cli(["settings", "export"]);
    const file = written("settings.json", JSON.stringify(saved.output));
    await limitTo(engine.target, "a", "class", "read", 9);
    const before = await changesOf(engine.target, "a");
    const refused = [await importing(files), await importing(written("broken.json", '{"format": "ownmcp-settings"')), await importing(written("newer.json", JSON.stringify(fileWith([entry("a", [["class", "read", 8]])], { version: 2, later: 1 }))))];
    const untouched = await changesOf(engine.target, "a");
    const done = await importing(file);
    expect(refused.map(({ exitCode, output }) => [exitCode, JSON.stringify(output)])).toEqual(["The file cannot be read.", "The file holds no JSON.", "This file was made by a newer version of OwnMCP"].map((text) => [1, expect.stringContaining(text)]));
    expect(untouched).toEqual(before);
    expect([saved.exitCode, done.exitCode, outcomes(decodeImported(done.output).accounts)]).toEqual([0, 0, ["a read applied"]]);
  });
});
