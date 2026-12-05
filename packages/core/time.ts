import { createEmbeddedTzdbEngine } from "clockworktz";
import { tzdb } from "clockworktz/tzdb";
import { Result, Schema } from "effect";
import { timeZoneNames } from "./time-zones.ts";

export { timeZoneNames } from "./time-zones.ts";

export const TimeZone = Schema.Literals(timeZoneNames).annotate({ identifier: "TimeZone" });

export type TimeZone = typeof TimeZone.Type;

export const supportedRange = { from: Date.UTC(1800, 0, 1), until: Date.UTC(2901, 0, 1) } as const;

export class TimeOutOfRange extends Schema.TaggedError<TimeOutOfRange>()("TimeOutOfRange", { at: Schema.Number }) {}

export interface OffsetChange {
  readonly at: number;
  readonly before: number;
  readonly after: number;
}

const supported = (at: number) => Number.isInteger(at) && at >= supportedRange.from && at < supportedRange.until;

export const readerOf = (data: Parameters<typeof createEmbeddedTzdbEngine>[0]) => {
  const engine = createEmbeddedTzdbEngine(data);
  return {
    dataVersion: engine.getVersion(),
    offsetAt: (zone: TimeZone, at: number): Result.Result<number, TimeOutOfRange> =>
      supported(at) ? Result.succeed(engine.getZoneInfo(at, zone).offsetSeconds) : Result.fail(new TimeOutOfRange({ at })),
    offsetChanges: (zone: TimeZone, from: number, until: number): Result.Result<ReadonlyArray<OffsetChange>, TimeOutOfRange> => {
      if (!supported(from)) return Result.fail(new TimeOutOfRange({ at: from }));
      if (!(supported(until) || until === supportedRange.until)) return Result.fail(new TimeOutOfRange({ at: until }));
      return Result.succeed(
        engine
          .getTransitions(zone, from, until)
          .filter(({ before, after }) => before.offsetSeconds !== after.offsetSeconds)
          .map(({ at, before, after }) => ({ at, before: before.offsetSeconds, after: after.offsetSeconds })),
      );
    },
  };
};

export const { dataVersion, offsetAt, offsetChanges } = readerOf(tzdb);
