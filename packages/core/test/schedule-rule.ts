import { Schema } from "effect";
import type { ScheduleShape } from "../schedule-store.ts";
import { TimeZone } from "../time.ts";

const day = 86_400_000;

const LocalTime = Schema.String.check(Schema.isPattern(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/u));

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

const epochDayOf = (date: string) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / day;

const CalendarDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u),
  Schema.makeFilter((date: string) => new Date(epochDayOf(date) * day).toISOString().slice(0, 10) === date, { expected: "a calendar date YYYY-MM-DD" }),
);

export const Rule = Schema.Struct({
  weekdays: Schema.NonEmptyArray(Schema.Literals(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"])),
  start: LocalTime,
  end: LocalTime,
  zone: TimeZone,
  interval: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 52 })),
  anchor: CalendarDate,
  classes: Schema.optionalKey(Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u)))),
}).check(Schema.makeFilter((rule) => minutesOf(rule.end) > minutesOf(rule.start) || { path: ["end"], issue: "the end must come after the start" }));

export type Rule = typeof Rule.Type;
export type RuleInput = typeof Rule.Encoded;

export const shape: ScheduleShape<Rule, RuleInput> = { rule: Rule, closedDate: CalendarDate };
