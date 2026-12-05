import { describe, expect, test } from "bun:test";
import { tzdb } from "clockworktz/tzdb";
import { Result, Schema } from "effect";
import { dataVersion, offsetAt, offsetChanges, readerOf, supportedRange, TimeZone, timeZoneNames } from "./time.ts";

const isTimeZone = Schema.is(TimeZone);
const hour = 3_600_000;
const valueOf = <A, E>(result: Result.Result<A, E>) => Result.getOrThrow(result);
const failureTag = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => (Result.isFailure(result) ? result.failure._tag : "success");

describe("time zone reader", () => {
  test("allows the 597 names of IANA 2026f and refuses Factory", () => {
    const bundled = [...Object.keys(tzdb.zones), ...Object.keys(tzdb.links)];
    expect(dataVersion).toBe("2026f");
    expect(timeZoneNames.length).toBe(597);
    expect(bundled.filter((name) => !isTimeZone(name))).toEqual(["Factory"]);
    expect(timeZoneNames.every((name) => bundled.includes(name))).toBe(true);
    expect(isTimeZone("Mars/Olympus_Mons")).toBe(false);
  });

  test("reads Vancouver at 09:00 local on 2027-01-15 as 16:00Z and a link like its target", () => {
    expect(valueOf(offsetAt("America/Vancouver", Date.UTC(2027, 0, 15, 16)))).toBe(-7 * 3600);
    expect(valueOf(offsetAt("US/Eastern", Date.UTC(2027, 6, 1)))).toBe(valueOf(offsetAt("America/New_York", Date.UTC(2027, 6, 1))));
  });

  test("names the Berlin spring change of 2027 as the one offset change of that day", () => {
    const day = Date.UTC(2027, 2, 28);
    expect(valueOf(offsetChanges("Europe/Berlin", day, day + 24 * hour))).toEqual([{ at: day + hour, before: 3600, after: 7200 }]);
  });

  test("reads the supported range to its boundary and refuses each instant outside it", () => {
    expect(valueOf(offsetAt("Etc/UTC", supportedRange.from))).toBe(0);
    expect(valueOf(offsetAt("Etc/UTC", supportedRange.until - 1))).toBe(0);
    expect(failureTag(offsetAt("Etc/UTC", supportedRange.from - 1))).toBe("TimeOutOfRange");
    expect(failureTag(offsetAt("Etc/UTC", supportedRange.until))).toBe("TimeOutOfRange");
    expect(failureTag(offsetAt("Europe/Berlin", 8.64e15 + 1))).toBe("TimeOutOfRange");
    expect(failureTag(offsetAt("Europe/Berlin", Number.NaN))).toBe("TimeOutOfRange");
    expect(Result.isSuccess(offsetChanges("Europe/Berlin", supportedRange.until - 24 * hour, supportedRange.until))).toBe(true);
    expect(failureTag(offsetChanges("Europe/Berlin", supportedRange.from - 1, supportedRange.from + hour))).toBe("TimeOutOfRange");
    expect(failureTag(offsetChanges("Europe/Berlin", supportedRange.from, supportedRange.until + 1))).toBe("TimeOutOfRange");
  });

  test("reads whichever release it is given", () => {
    const reader = readerOf({ ...tzdb, version: "test", zones: { ...tzdb.zones, "America/Vancouver": tzdb.zones["Etc/GMT+8"] } });
    const wall = Date.UTC(2027, 0, 15, 17);
    expect(reader.dataVersion).toBe("test");
    expect(valueOf(reader.offsetAt("America/Vancouver", wall))).toBe(-8 * 3600);
    expect(valueOf(offsetAt("America/Vancouver", wall))).toBe(-7 * 3600);
  });
});
