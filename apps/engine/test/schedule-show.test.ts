import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import type { Clock } from "effect";
import { DateTime, Result, Schema } from "effect";
import { actionOver, callAction, grantOver, enrolled, entryEngine, fixtureSite, shifted } from "./platform-engine.ts";

const directories: Array<string> = [];

const stops: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-schedule-show-"));
  directories.push(directory);
  return directory;
};

const StoredSchedule = Schema.Struct({ on: Schema.Boolean, closedDates: Schema.Array(Schema.String), rules: Schema.Array(Schema.Json) });

const Fixture = Schema.Struct({
  data: Schema.String,
  windows: Schema.Array(Schema.Struct({ name: Schema.String, schedule: StoredSchedule, classes: Schema.Array(Schema.String), from: Schema.String, until: Schema.String, windows: Schema.Array(Schema.Array(Schema.String)) })),
  admissions: Schema.Array(Schema.Struct({ name: Schema.String, schedule: StoredSchedule, classes: Schema.Array(Schema.String), at: Schema.String, admission: Schema.Json })),
});

const fixture = Schema.decodeUnknownSync(Fixture)(JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "..", "packages", "core", "test", "schedule-intervals.json"), "utf8")));

type Stored = typeof StoredSchedule.Type;

const isRecord = (value: unknown): value is { readonly [key: string]: unknown } => typeof value === "object" && value !== null;

const fieldOf = (value: unknown, ...keys: ReadonlyArray<string>): unknown => keys.reduce<unknown>((held, key) => (isRecord(held) ? held[key] : undefined), value);

const isoOf = (value: unknown) => (DateTime.isDateTime(value) ? DateTime.formatIso(value) : value);

const granted = (profile: string): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] });

const started = async (clock?: Clock.Clock) => {
  const engine = await entryEngine(made, [enrolled("a")], fixtureSite(), clock);
  stops.push(engine.stop);
  await grantOver(engine.target, granted("default"), ["a"]);
  await callAction(engine.target, "client group", { id: "default", desktopControl: true });
  const client = await engine.stdio("default");
  return { ...engine, client };
};

type Engine = Awaited<ReturnType<typeof started>>;

const succeeded = (answer: Result.Result<unknown, unknown>) => {
  if (Result.isFailure(answer)) throw new Error(`The action failed: ${JSON.stringify(answer.failure)}`);
  return answer.success;
};

const store = async (engine: Engine, schedule: Stored) => {
  const expectedRevision = fieldOf(succeeded(await actionOver(engine.target, "schedule show", { account: "a" })), "revision");
  return succeeded(await actionOver(engine.target, "schedule set", { account: "a", rules: schedule.rules.map((rule) => ({ rule })), on: schedule.on, closedDates: schedule.closedDates, expectedRevision }));
};

const viaCli = async (engine: Engine, input: object) => (await engine.cli(["schedule", "show", "--input", "-"], JSON.stringify(input))).output;

const viaMcp = async (engine: Engine, input: { readonly [key: string]: string | ReadonlyArray<string> }) => (await engine.client.callTool({ name: "ownmcp_schedule_show", arguments: input })).structuredContent;

const windowsOf = (shown: unknown) => {
  const windows = fieldOf(shown, "windows");
  return Array.isArray(windows) ? windows.map((window: unknown) => [fieldOf(window, "from"), fieldOf(window, "until")]) : shown;
};

const admissionOf = (shown: unknown) => {
  const admission = fieldOf(shown, "admission");
  if (fieldOf(admission, "open") === true) return { closesAt: fieldOf(admission, "closesAt") };
  if (fieldOf(admission, "opensAt") !== undefined) return { opensAt: fieldOf(admission, "opensAt") };
  if (fieldOf(admission, "reason") !== undefined) return { reason: fieldOf(admission, "reason") };
  return shown;
};

describe("the schedule that schedule show returns", () => {
  test("each windows case of the interval fixture stored through schedule set names the same joint openings on the command line and over MCP", async () => {
    const engine = await started();
    const seen: Array<unknown> = [];
    for (const shown of fixture.windows) {
      await store(engine, shown.schedule);
      const input = { account: "a", classes: shown.classes, from: shown.from, until: shown.until };
      seen.push({ name: shown.name, cli: windowsOf(await viaCli(engine, input)), mcp: windowsOf(await viaMcp(engine, input)) });
    }
    expect(seen).toEqual(fixture.windows.map(({ name, windows }) => ({ name, cli: windows, mcp: windows })));
  });

  test("each admissions case of the interval fixture stored through schedule set names the same admission at its instant on the command line and over MCP", async () => {
    const engine = await started();
    const seen: Array<unknown> = [];
    for (const decided of fixture.admissions) {
      await store(engine, decided.schedule);
      const input = { account: "a", classes: decided.classes, from: decided.at };
      seen.push({ name: decided.name, cli: admissionOf(await viaCli(engine, input)), mcp: admissionOf(await viaMcp(engine, input)) });
    }
    expect(seen).toEqual(fixture.admissions.map(({ name, admission }) => ({ name, cli: admission, mcp: admission })));
  });
});

const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday"] as const;

const everyDay = [...weekdays, "saturday", "sunday"] as const;

const rounds = [
  {
    zone: "Europe/Berlin",
    rules: [
      { weekdays, start: "09:00", end: "10:00", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04", classes: ["read"] },
      { weekdays, start: "14:00", end: "15:00", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04", classes: ["message"] },
    ],
    closedDates: ["2027-03-29"],
    at: "2027-03-28T12:00:00.000Z",
    next: { opensAt: { at: "2027-03-30T07:00:00.000Z", local: "2027-03-30T09:00", offset: "+02:00" }, closesAt: { at: "2027-03-30T08:00:00.000Z", local: "2027-03-30T10:00", offset: "+02:00" } },
  },
  {
    zone: "Australia/Lord_Howe",
    rules: [
      { weekdays: everyDay, start: "02:00", end: "03:00", zone: "Australia/Lord_Howe", interval: 1, anchor: "2027-01-04", classes: ["read"] },
      { weekdays: everyDay, start: "12:00", end: "13:00", zone: "Australia/Lord_Howe", interval: 1, anchor: "2027-01-04", classes: ["message"] },
    ],
    closedDates: [],
    at: "2027-10-02T12:00:00.000Z",
    next: { opensAt: { at: "2027-10-02T15:30:00.000Z", local: "2027-10-03T02:30", offset: "+11:00" }, closesAt: { at: "2027-10-02T16:00:00.000Z", local: "2027-10-03T03:00", offset: "+11:00" } },
  },
  {
    zone: "Pacific/Apia",
    rules: [
      { weekdays: ["friday"], start: "08:00", end: "16:00", zone: "Pacific/Apia", interval: 1, anchor: "2011-01-03", classes: ["read"] },
      { weekdays: ["friday"], start: "17:00", end: "18:00", zone: "Pacific/Apia", interval: 1, anchor: "2011-01-03", classes: ["message"] },
    ],
    closedDates: [],
    at: "2011-12-29T12:00:00.000Z",
    next: { opensAt: { at: "2012-01-05T18:00:00.000Z", local: "2012-01-06T08:00", offset: "+14:00" }, closesAt: { at: "2012-01-06T02:00:00.000Z", local: "2012-01-06T16:00", offset: "+14:00" } },
  },
] as const;

const whoami = (engine: Engine) => actionOver(engine.target, "tool call", { tool: "whoami", account: "a", input: {} });

const localOf = (value: unknown) => (isRecord(value) ? { ...value, at: isoOf(value["at"]) } : value);

describe("the next opening of each rule", () => {
  test("in Berlin, Lord Howe and Apia the next opening of a read rule is the instant a refused read names, a read passes there, its closing is the closing of the admission, and both class selections round-trip", async () => {
    const time = shifted();
    const engine = await started(time.clock);
    const seen: Array<unknown> = [];
    for (const round of rounds) {
      time.at(round.at);
      await store(engine, { on: true, closedDates: round.closedDates, rules: round.rules });
      const shown = succeeded(await actionOver(engine.target, "schedule show", { account: "a" }));
      const rules = fieldOf(shown, "rules");
      const [read] = Array.isArray(rules) ? rules : [];
      const refused = await whoami(engine);
      const opensAt = fieldOf(read, "next", "opensAt", "at");
      if (DateTime.isDateTime(opensAt)) time.at(DateTime.formatIso(opensAt));
      const passed = await whoami(engine);
      const admitted = succeeded(await actionOver(engine.target, "schedule show", { account: "a", classes: ["read"] }));
      seen.push({
        zone: round.zone,
        rules: Array.isArray(rules) ? rules.map((entry: unknown) => fieldOf(entry, "rule")) : rules,
        next: { opensAt: localOf(fieldOf(read, "next", "opensAt")), closesAt: localOf(fieldOf(read, "next", "closesAt")) },
        refused: Result.isFailure(refused) ? [fieldOf(refused.failure, "_tag"), isoOf(fieldOf(refused.failure, "opensAt", "until"))] : "passed",
        passed: Result.isSuccess(passed) ? "passed" : fieldOf(passed.failure, "_tag"),
        closes: isoOf(fieldOf(admitted, "admission", "closesAt")),
      });
    }
    expect(seen).toEqual(
      rounds.map((round) => ({ zone: round.zone, rules: round.rules, next: round.next, refused: ["OutsideSchedule", round.next.opensAt.at], passed: "passed", closes: round.next.closesAt.at })),
    );
  });
});

describe("the next opening across the fall-back change", () => {
  test("a Sunday rule from 02:15 to 02:45 in Berlin, open at 2027-10-31T00:30Z, closes at 00:45Z and opens again at 01:15Z in the repeated hour", async () => {
    const engine = await started();
    await store(engine, { on: true, closedDates: [], rules: [{ weekdays: ["sunday"], start: "02:15", end: "02:45", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04" }] });
    const shown = succeeded(await actionOver(engine.target, "schedule show", { account: "a", from: DateTime.makeUnsafe("2027-10-31T00:30:00.000Z") }));
    const rules = fieldOf(shown, "rules");
    const [rule] = Array.isArray(rules) ? rules : [];
    expect({ opensAt: localOf(fieldOf(rule, "next", "opensAt")), closesAt: localOf(fieldOf(rule, "next", "closesAt")) }).toEqual({
      opensAt: { at: "2027-10-31T01:15:00.000Z", local: "2027-10-31T02:15", offset: "+01:00" },
      closesAt: { at: "2027-10-31T00:45:00.000Z", local: "2027-10-31T02:45", offset: "+02:00" },
    });
  });
});

describe("the span schedule show reads", () => {
  test("without from and until it reads seven days from now, it refuses a span over 366 days, an until not after from and a from before 1800, and schedule set refuses an unknown zone", async () => {
    const time = shifted();
    time.at("2027-03-10T10:00:00.000Z");
    const engine = await started(time.clock);
    const refusalOf = (answer: Result.Result<unknown, unknown>) => (Result.isFailure(answer) ? [fieldOf(answer.failure, "_tag"), fieldOf(answer.failure, "paths")] : "passed");
    const shown = succeeded(await actionOver(engine.target, "schedule show", { account: "a" }));
    const show = (from: string, until: string) => actionOver(engine.target, "schedule show", { account: "a", classes: ["read"], from: DateTime.makeUnsafe(from), until: DateTime.makeUnsafe(until) });
    const from = fieldOf(shown, "from");
    const until = fieldOf(shown, "until");
    const expectedRevision = fieldOf(shown, "revision");
    const zoned = await actionOver(engine.target, "schedule set", { account: "a", rules: [{ rule: { ...rounds[0].rules[0], zone: "Mars/Olympus" } }], expectedRevision });
    expect({
      span: DateTime.isDateTime(from) && DateTime.isDateTime(until) ? [DateTime.formatIso(from).slice(0, 16), DateTime.toEpochMillis(until) - DateTime.toEpochMillis(from)] : [from, until],
      year: refusalOf(await show("2027-01-01T00:00:00.000Z", "2028-01-02T00:00:00.000Z")),
      longer: refusalOf(await show("2027-01-01T00:00:00.000Z", "2028-01-02T00:00:00.001Z")),
      empty: refusalOf(await show("2027-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z")),
      early: refusalOf(await show("1799-12-31T00:00:00.000Z", "1800-01-02T00:00:00.000Z")),
      zone: Result.isFailure(zoned) ? fieldOf(zoned.failure, "_tag") : "passed",
    }).toEqual({
      span: ["2027-03-10T10:00", 7 * 86_400_000],
      year: "passed",
      longer: ["InputInvalid", ["/until"]],
      empty: ["InputInvalid", ["/until"]],
      early: ["InputInvalid", ["/from"]],
      zone: "InputInvalid",
    });
  });
});
