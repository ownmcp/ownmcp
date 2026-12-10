import type { CatalogError } from "@ownmcp/contracts/errors";
import { Context, DateTime, Effect, Layer, Option, Result, Schema } from "effect";
import { type Interval, intersectAll, union } from "./interval.ts";
import { dataVersion, offsetAt, offsetChanges, type readerOf, supportedRange, TimeOutOfRange, TimeZone } from "./time.ts";

const minute = 60_000;
const day = 86_400_000;
const chunk = 31 * day;

const weekdayNames = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;

export const Weekday = Schema.Literals(weekdayNames);

export type Weekday = typeof Weekday.Type;

const LocalTime = Schema.String.check(Schema.isPattern(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/u));

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

const epochDayOf = (date: string) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / day;

const isCalendarDate = (date: string) => new Date(epochDayOf(date) * day).toISOString().slice(0, 10) === date;

const CalendarDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u), Schema.makeFilter(isCalendarDate, { expected: "a calendar date YYYY-MM-DD" }));

const ActionClass = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u));

export const Rule = Schema.Struct({
  weekdays: Schema.NonEmptyArray(Weekday),
  start: LocalTime,
  end: LocalTime,
  zone: TimeZone,
  interval: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 52 })),
  anchor: CalendarDate,
  classes: Schema.optionalKey(Schema.NonEmptyArray(ActionClass)),
}).check(Schema.makeFilter((rule) => minutesOf(rule.end) > minutesOf(rule.start) || { path: ["end"], issue: "the end must come after the start" }));

export type Rule = typeof Rule.Type;

export const Schedule = Schema.Struct({ on: Schema.Boolean, closedDates: Schema.Array(CalendarDate), rules: Schema.Array(Rule) });

export type Schedule = typeof Schedule.Type;

export type Classes = readonly [string, ...Array<string>];

export type ZoneReader = ReturnType<typeof readerOf>;

export class Zones extends Context.Service<Zones, ZoneReader>()("ownmcp/core/Zones") {}

export const layerZones = Layer.succeed(Zones, { dataVersion, offsetAt, offsetChanges });

export type Open = { readonly _tag: "Open"; readonly closesAt: Option.Option<DateTime.Utc> };

export type OutsideSchedule = Extract<CatalogError, { readonly _tag: "OutsideSchedule" }>;

export type Segment = { readonly from: number; readonly until: number; readonly offset: number };

export const segmentsOf = (reader: ZoneReader, zone: TimeZone, from: number, until: number): Result.Result<ReadonlyArray<Segment>, TimeOutOfRange> =>
  Result.gen(function* () {
    const segments: Array<Segment> = [];
    let start = from;
    let offset = yield* reader.offsetAt(zone, from);
    for (const change of yield* reader.offsetChanges(zone, from, until)) {
      if (change.at <= from || change.at >= until) continue;
      segments.push({ from: start, until: change.at, offset: offset * 1000 });
      start = change.at;
      offset = change.after;
    }
    segments.push({ from: start, until, offset: offset * 1000 });
    return segments;
  });

const weekdayIndexOf = (epochDay: number) => (((epochDay + 3) % 7) + 7) % 7;

const weekdayIndex = (weekday: Weekday) => weekdayNames.indexOf(weekday);

const mondayOf = (epochDay: number) => epochDay - weekdayIndexOf(epochDay);

const passes = (rule: Rule, closed: ReadonlySet<number>, epochDay: number) => {
  const weeks = (mondayOf(epochDay) - mondayOf(epochDayOf(rule.anchor))) / 7;
  return rule.weekdays.some((weekday) => weekdayIndex(weekday) === weekdayIndexOf(epochDay)) && weeks >= 0 && weeks % rule.interval === 0 && !closed.has(epochDay);
};

const spansOf = (rule: Rule, closed: ReadonlySet<number>, segment: Segment): ReadonlyArray<Interval> => {
  const spans: Array<Interval> = [];
  const last = Math.floor((segment.until - 1 + segment.offset) / day);
  for (let epochDay = Math.floor((segment.from + segment.offset) / day); epochDay <= last; epochDay += 1) {
    if (!passes(rule, closed, epochDay)) continue;
    const local = epochDay * day - segment.offset;
    spans.push([Math.max(local + minutesOf(rule.start) * minute, segment.from), Math.min(local + minutesOf(rule.end) * minute, segment.until)]);
  }
  return spans;
};

const covers = (rule: Rule, actionClass: string) => rule.classes === undefined || rule.classes.includes(actionClass);

const jointOf = (reader: ZoneReader, schedule: Schedule, classes: Classes, from: number, until: number): Result.Result<ReadonlyArray<Interval>, TimeOutOfRange> =>
  Result.gen(function* () {
    const closed = new Set(schedule.closedDates.map(epochDayOf));
    const ruled: Array<{ readonly rule: Rule; readonly spans: ReadonlyArray<Interval> }> = [];
    for (const rule of schedule.rules) {
      const segments = yield* segmentsOf(reader, rule.zone, from, until);
      ruled.push({ rule, spans: segments.flatMap((segment) => spansOf(rule, closed, segment)) });
    }
    return intersectAll(classes.map((actionClass) => union(ruled.flatMap(({ rule, spans }) => (covers(rule, actionClass) ? spans : [])))));
  });

const utc = (at: number) => DateTime.makeUnsafe(at);

export const windows = (reader: ZoneReader, schedule: Schedule, classes: Classes, from: DateTime.Utc, until: DateTime.Utc) =>
  Result.map(jointOf(reader, schedule, classes, DateTime.toEpochMillis(from), DateTime.toEpochMillis(until)), (intervals) => intervals.map(([start, end]) => [utc(start), utc(end)] as const));

const outside = (reason: "noRule" | "noJointOpening"): OutsideSchedule => ({ _tag: "OutsideSchedule", reason });

const decided = (at: number, [start, end]: Interval): Result.Result<Open, OutsideSchedule> =>
  start === at
    ? Result.succeed({ _tag: "Open", closesAt: end === supportedRange.until ? Option.none() : Option.some(utc(end)) })
    : Result.fail({ _tag: "OutsideSchedule", opensAt: { until: utc(start), untilOrigin: "core" } });

const open: Open = { _tag: "Open", closesAt: Option.none() };

export const admit = (reader: ZoneReader, schedule: Schedule, classes: Classes, instant: DateTime.Utc): Result.Result<Open, OutsideSchedule | TimeOutOfRange> => {
  if (!schedule.on || schedule.rules.length === 0) return Result.succeed(open);
  if (classes.some((actionClass) => !schedule.rules.some((rule) => covers(rule, actionClass)))) return Result.fail(outside("noRule"));
  const at = DateTime.toEpochMillis(instant);
  if (at < supportedRange.from || at >= supportedRange.until) return Result.fail(new TimeOutOfRange({ at }));
  let pending: Interval | undefined;
  for (let from = at; from < supportedRange.until; ) {
    const until = Math.min(from + chunk, supportedRange.until);
    const found = jointOf(reader, schedule, classes, from, until);
    if (Result.isFailure(found)) return Result.fail(found.failure);
    for (const interval of found.success) {
      if (pending === undefined) pending = interval;
      else if (interval[0] === pending[1]) pending = [pending[0], interval[1]];
      else break;
    }
    if (pending !== undefined && pending[1] < until) return decided(at, pending);
    from = until;
  }
  return pending === undefined ? Result.fail(outside("noJointOpening")) : decided(at, pending);
};

export const admission = Effect.fnUntraced(function* (schedule: Schedule, classes: Classes) {
  const zones = yield* Zones;
  const now = yield* DateTime.now;
  return yield* Effect.fromResult(admit(zones, schedule, classes, now));
});
