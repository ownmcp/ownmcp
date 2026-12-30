import type { TimeZone as Zone } from "@ownmcp.dev/core/time";
import { Console, Duration, Effect, Result, Schema } from "effect";
import { Argument, Command } from "effect/cli";

const Change = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]);
const Table = Schema.Struct({ initial: Schema.Number, changes: Schema.Array(Change) });
const Reference = Schema.Struct({
  zones: Schema.Record(Schema.String, Schema.Struct({ ...Table.fields, seams: Schema.Array(Schema.Number) })),
  links: Schema.Record(Schema.String, Schema.String),
  old: Schema.Record(Schema.String, Table),
});
type Table = typeof Table.Type;

export class ProbeFailed extends Schema.TaggedError<ProbeFailed>()("ProbeFailed", { failures: Schema.Number }) {}

class Check {
  assertions = 0;
  failures = 0;
  readonly first: Array<{ readonly where: string; readonly expected: unknown; readonly actual: unknown }> = [];

  expect(where: string, expected: unknown, actual: unknown) {
    this.assertions++;
    if (JSON.stringify(expected) === JSON.stringify(actual)) return;
    this.failures++;
    if (this.first.length < 5) this.first.push({ where, expected, actual });
  }
}

const year = (number: number) => Date.UTC(number, 0, 1);

const referenceOffset = ({ initial, changes }: Table, at: number) => {
  let low = 0;
  let high = changes.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((changes[middle]?.[0] ?? 0) * 1000 <= at) low = middle + 1;
    else high = middle;
  }
  return low === 0 ? initial : (changes[low - 1]?.[2] ?? initial);
};

const settled = <A>(result: Result.Result<A, { readonly _tag: string }>) => (Result.isSuccess(result) ? result.success : result.failure._tag);

const blockHostLookup = () => {
  const calls = { count: 0 };
  function blocked(): never {
    calls.count++;
    throw new Error("host time-zone lookup is disabled");
  }
  Object.defineProperty(Intl, "DateTimeFormat", { value: blocked });
  Object.defineProperty(Intl, "supportedValuesOf", { value: blocked });
  Object.defineProperty(globalThis, "Temporal", { get: blocked });
  Object.defineProperty(Date.prototype, "getTimezoneOffset", { value: blocked });
  return calls;
};

const run = (root: string) =>
  Effect.gen(function* () {
    const host = blockHostLookup();
    const { dataVersion, offsetAt, offsetChanges, readerOf, supportedRange, TimeZone, timeZoneNames } = yield* Effect.promise(() => import("@ownmcp.dev/core/time"));
    const { tzdb } = yield* Effect.promise(() => import("clockworktz/tzdb"));
    const { retryAfter } = yield* Effect.promise(() => import("@ownmcp.dev/core/retry-after"));
    const reference = Schema.decodeUnknownSync(Reference)(yield* Effect.promise(() => Bun.file(`${root}/reference.json`).json()));
    const oldData: unknown = yield* Effect.promise(() => Bun.file(`${root}/tzdb-2026a.json`).json());
    const report = (name: string, check: Check, details: object = {}) =>
      Effect.as(Console.log(JSON.stringify({ name, verdict: check.failures === 0 ? "pass" : "fail", assertions: check.assertions, failures: check.failures, first: check.first, ...details })), check.failures);
    const isZone = Schema.is(TimeZone);
    const required = [...Object.keys(reference.zones), ...Object.keys(reference.links)].sort();
    const names = new Check();
    names.expect("data version", "2026f", dataVersion);
    names.expect("name count", 597, timeZoneNames.length);
    names.expect("missing names", [], required.filter((name) => !isZone(name)));
    names.expect("extra names", [], timeZoneNames.filter((name) => !required.includes(name)));
    names.expect("Factory", false, isZone("Factory"));
    const links: Record<string, string> = tzdb.links;
    names.expect("link targets", reference.links, Object.fromEntries(Object.keys(reference.links).map((alias) => [alias, links[alias]])));
    const zones = required.filter(isZone);
    const tableOf = (zone: Zone) => reference.zones[reference.links[zone] ?? zone];
    const windows = [
      { label: "1800 to 2099", start: year(1800), end: year(2100) },
      { label: "400-year footer cycle", start: year(2100), end: year(2500) },
      { label: "2500", start: year(2500), end: year(2501) },
      { label: "2900", start: year(2900), end: year(2901) },
    ].map((window) => ({ ...window, initial: new Check(), ordered: new Check(), lookups: new Check() }));
    const seams = new Check();
    const range = new Check();
    for (const zone of zones) {
      const table = tableOf(zone);
      if (table === undefined) {
        names.expect(`${zone} reference table`, "present", "missing");
        continue;
      }
      for (const { start, end, initial, ordered, lookups } of windows) {
        initial.expect(zone, referenceOffset(table, start), settled(offsetAt(zone, start)));
        const expected = table.changes.filter(([at]) => start <= at * 1000 && at * 1000 < end);
        const actual = settled(offsetChanges(zone, start, end));
        const changes = typeof actual === "string" ? [] : actual.map(({ at, before, after }) => [at / 1000, before, after]);
        ordered.expect(zone, expected, typeof actual === "string" ? actual : changes);
        for (const at of new Set([...expected, ...changes].map(([second = 0]) => second * 1000))) {
          for (const ms of [at - 1, at, at + 1]) lookups.expect(`${zone} ${ms}`, referenceOffset(table, ms), settled(offsetAt(zone, ms)));
        }
      }
      for (const at of [...table.seams.map((second) => second * 1000), year(2100), year(2500)]) {
        for (const ms of [at - 1, at, at + 1]) seams.expect(`${zone} ${ms}`, referenceOffset(table, ms), settled(offsetAt(zone, ms)));
      }
      range.expect(`${zone} first`, referenceOffset(table, supportedRange.from), settled(offsetAt(zone, supportedRange.from)));
      range.expect(`${zone} last`, referenceOffset(table, supportedRange.until - 1), settled(offsetAt(zone, supportedRange.until - 1)));
      range.expect(`${zone} before`, "TimeOutOfRange", settled(offsetAt(zone, supportedRange.from - 1)));
      range.expect(`${zone} after`, "TimeOutOfRange", settled(offsetAt(zone, supportedRange.until)));
    }
    const berlin = new Check();
    const day = Date.UTC(2027, 2, 28);
    const gapStart = day + 2 * 3_600_000;
    let openMinutes = 0;
    for (let at = day - 3_600_000; at < day + 4 * 3_600_000; at += 60_000) {
      const offset = settled(offsetAt("Europe/Berlin", at));
      const wall = typeof offset === "number" ? at + offset * 1000 : Number.NaN;
      if (wall >= gapStart && wall < gapStart + 3_600_000) openMinutes++;
    }
    berlin.expect("open minutes from 02:00 to 03:00", 0, openMinutes);
    berlin.expect("change", [{ at: day + 3_600_000, before: 3600, after: 7200 }], settled(offsetChanges("Europe/Berlin", day, day + 86_400_000)));
    const swap = new Check();
    const vancouverWall = Date.UTC(2027, 0, 15, 9);
    const localToUtc = (offsetOf: (at: number) => number) => {
      const guess = vancouverWall - offsetOf(vancouverWall) * 1000;
      return new Date(vancouverWall - offsetOf(guess) * 1000).toISOString();
    };
    const offsetOf = (reader: { readonly offsetAt: typeof offsetAt }, zone: Zone) => (at: number) => {
      const offset = settled(reader.offsetAt(zone, at));
      return typeof offset === "number" ? offset : Number.NaN;
    };
    const old = readerOf(oldData);
    const current = { offsetAt };
    swap.expect("2026a version", "2026a", old.dataVersion);
    swap.expect("2026a Vancouver", "2027-01-15T17:00:00.000Z", localToUtc(offsetOf(old, "America/Vancouver")));
    swap.expect("shipped Vancouver", "2027-01-15T16:00:00.000Z", localToUtc(offsetOf(current, "America/Vancouver")));
    const havana = Date.UTC(2026, 10, 2, 12);
    const oldHavana = reference.old["America/Havana"];
    const newHavana = reference.zones["America/Havana"];
    swap.expect("2026a Havana", oldHavana === undefined ? "missing" : referenceOffset(oldHavana, havana), offsetOf(old, "America/Havana")(havana));
    swap.expect("shipped Havana", newHavana === undefined ? "missing" : referenceOffset(newHavana, havana), offsetOf(current, "America/Havana")(havana));
    const retry = new Check();
    for (const [header, receipt, expected] of [
      ["120", "2010-01-01T00:00:00Z", 120_000],
      ["Sun, 06 Nov 1994 08:49:37 GMT", "1994-11-06T08:49:00Z", 37_000],
      ["Sunday, 06-Nov-94 08:49:37 GMT", "1994-11-06T08:49:00Z", 37_000],
      ["Sun Nov  6 08:49:37 1994", "1994-11-06T08:49:00Z", 37_000],
      ["Wednesday, 01-Jan-69 00:00:00 GMT", "2010-01-01T00:00:00Z", 0],
    ] as const) {
      const wait = retryAfter(header, Date.parse(receipt));
      retry.expect(header, expected, Result.isSuccess(wait) ? Duration.toMillis(wait.success) : wait.failure._tag);
    }
    const lookups = new Check();
    lookups.expect("host lookup calls", 0, host.count);
    yield* Console.log(JSON.stringify({ name: "environment", platform: process.platform, arch: process.arch, executable: process.execPath, bun: Bun.version, data: dataVersion, zones: zones.length }));
    const failures = [
      yield* report("name inventory", names),
      ...(yield* Effect.forEach(windows, ({ label, initial, ordered, lookups: direct }) =>
        Effect.map(Effect.all([report(`${label} initial offsets`, initial), report(`${label} ordered changes`, ordered), report(`${label} direct lookups`, direct)]), (counts) => counts.reduce((sum, count) => sum + count, 0)),
      )),
      yield* report("table-to-footer and cycle seams", seams),
      yield* report("supported range boundary", range, supportedRange),
      yield* report("Berlin spring gap", berlin),
      yield* report("data-only 2026a to 2026f", swap),
      yield* report("Retry-After", retry),
      yield* report("host lookup disabled", lookups),
    ].reduce((sum, count) => sum + count, 0);
    yield* Console.log(JSON.stringify({ name: "summary", failures }));
    if (failures > 0) return yield* new ProbeFailed({ failures });
  });

export const probeTime = Command.make("time", { fixtures: Argument.String("fixtures") }, ({ fixtures }) => run(fixtures));
