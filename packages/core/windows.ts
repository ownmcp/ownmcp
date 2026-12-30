import type { Period } from "@ownmcp.dev/contracts/settings";
import { Effect, Result } from "effect";
import type { Budget, Window } from "./journal.ts";
import { type Segment, segmentsOf, type ZoneReader, Zones } from "./schedule.ts";
import type { TimeZone } from "./time.ts";

const day = 86_400_000;
const week = 7 * day;
const firstMonday = 4 * day;

export type Limits = Pick<Budget, "classLimit" | "routeLimit" | "dayLimit"> & { readonly classPeriod: Period };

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

export const periodWindow =
  (period: Period) =>
  (at: number): Window => {
    const span = period === "utcDay" ? day : week;
    const origin = period === "utcDay" ? 0 : firstMonday;
    const start = Math.floor((at - origin) / span) * span + origin;
    return { start, end: start + span };
  };

export const zonedBudget = (reader: ZoneReader, zone: TimeZone, { classPeriod, ...limits }: Limits): Budget => ({
  ...limits,
  classWindow: periodWindow(classPeriod),
  dayWindow: dayWindowIn(reader, zone),
});

export const budgetIn = (zone: TimeZone, limits: Limits) =>
  Effect.gen(function* () {
    return zonedBudget(yield* Zones, zone, limits);
  });
