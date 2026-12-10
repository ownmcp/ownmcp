import { Effect, Result } from "effect";
import type { Budget, Window } from "./journal.ts";
import { type Segment, segmentsOf, type ZoneReader, Zones } from "./schedule.ts";
import type { TimeZone } from "./time.ts";

const hour = 3_600_000;
const day = 86_400_000;

export type Limits = Pick<Budget, "classLimit" | "routeLimit" | "dayLimit">;

const around = (reader: ZoneReader, zone: TimeZone, at: number) => {
  const segments = Result.getOrThrow(segmentsOf(reader, zone, at - 2 * day, at + 2 * day));
  const current = segments.find(({ from, until }) => from <= at && at < until);
  if (current === undefined) throw new Error(`No offset segment holds the instant ${at}.`);
  return { segments, current };
};

const firstAt = (segments: ReadonlyArray<Segment>, local: number) =>
  Math.min(...segments.flatMap(({ from, until, offset }) => {
    const candidate = Math.max(from, local - offset);
    return candidate < until ? [candidate] : [];
  }));

export const dayWindowIn =
  (reader: ZoneReader, zone: TimeZone) =>
  (at: number): Window => {
    const { segments, current } = around(reader, zone, at);
    const date = Math.floor((at + current.offset) / day) * day;
    return { start: firstAt(segments, date), end: firstAt(segments, date + day) };
  };

export const classWindowIn =
  (reader: ZoneReader, zone: TimeZone) =>
  (at: number): Window => {
    const { current } = around(reader, zone, at);
    const local = Math.floor((at + current.offset) / hour) * hour;
    return { start: Math.max(current.from, local - current.offset), end: Math.min(current.until, local + hour - current.offset) };
  };

export const zonedBudget = (reader: ZoneReader, zone: TimeZone, limits: Limits): Budget => ({
  ...limits,
  classWindow: classWindowIn(reader, zone),
  dayWindow: dayWindowIn(reader, zone),
});

export const budgetIn = (zone: TimeZone, limits: Limits) =>
  Effect.gen(function* () {
    return zonedBudget(yield* Zones, zone, limits);
  });
