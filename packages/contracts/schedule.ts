import { Schema } from "effect";
import { timeZoneNames } from "./time-zones.ts";

export { timeZoneNames } from "./time-zones.ts";

export const weekdayNames = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;

export const Weekday = Schema.Literals(weekdayNames);

export type Weekday = typeof Weekday.Type;

export const TimeZone = Schema.Literals(timeZoneNames).annotate({ identifier: "TimeZone" });

export type TimeZone = typeof TimeZone.Type;

const LocalTime = Schema.String.check(Schema.isPattern(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/u));

export const CalendarDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));

export const ActionClass = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u));

export const Rule = Schema.Struct({
  weekdays: Schema.NonEmptyArray(Weekday),
  start: LocalTime,
  end: LocalTime,
  zone: TimeZone,
  interval: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 52 })),
  anchor: CalendarDate,
  classes: Schema.optionalKey(Schema.NonEmptyArray(ActionClass)),
});

export type Rule = typeof Rule.Type;

export const RuleAnswered = Schema.Struct({ ...Rule.fields, zone: Schema.String });

export type RuleAnswered = typeof RuleAnswered.Type;

export const Schedule = Schema.Struct({ on: Schema.Boolean, closedDates: Schema.Array(CalendarDate), rules: Schema.Array(Rule) });

export type Schedule = typeof Schedule.Type;

export const ScheduleAnswered = Schema.Struct({ ...Schedule.fields, rules: Schema.Array(RuleAnswered) });
