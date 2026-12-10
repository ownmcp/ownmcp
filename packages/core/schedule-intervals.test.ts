import { describe, expect, test } from "bun:test";
import { DateTime, Option, Result, Schema } from "effect";
import { admit, Schedule, windows } from "./schedule.ts";
import { dataVersion, offsetAt, offsetChanges } from "./time.ts";
import vectors from "./test/schedule-intervals.json";

const reader = { dataVersion, offsetAt, offsetChanges };
const decodeSchedule = Schema.decodeUnknownSync(Schedule);
const iso = DateTime.formatIso;
const classesOf = Schema.decodeUnknownSync(Schema.NonEmptyArray(Schema.String));

const windowsOf = (group: string) =>
  vectors.windows
    .filter((vector) => vector.group === group)
    .map((vector) => {
      const found = windows(reader, decodeSchedule(vector.schedule), classesOf(vector.classes), DateTime.makeUnsafe(vector.from), DateTime.makeUnsafe(vector.until));
      return [vector.name, Result.map(found, (intervals) => intervals.map(([start, end]) => [iso(start), iso(end)]))] as const;
    });

const expectedOf = (group: string) => vectors.windows.filter((vector) => vector.group === group).map((vector) => [vector.name, Result.succeed(vector.windows)] as const);

const admitted = (vector: (typeof vectors.admissions)[number]): { readonly [field: string]: string | null } => {
  const result = admit(reader, decodeSchedule(vector.schedule), classesOf(vector.classes), DateTime.makeUnsafe(vector.at));
  if (Result.isSuccess(result)) return { closesAt: Option.getOrNull(Option.map(result.success.closesAt, iso)) };
  const failure = result.failure;
  if (failure._tag !== "OutsideSchedule") return { failure: failure._tag };
  return "reason" in failure ? { reason: failure.reason } : { opensAt: iso(failure.opensAt.until) };
};

describe("the interval vectors of gaps, folds, anchored weeks and closed dates on the shipped reader", () => {
  test("open nothing inside a spring gap and keep what lies after it, also for Apia's skipped day and named zones", () => {
    expect(dataVersion).toBe(vectors.data);
    expect(windowsOf("gap")).toEqual(expectedOf("gap"));
  });

  test("open a narrow rule in both repeated hours of a fold", () => {
    expect(windowsOf("fold")).toEqual(expectedOf("fold"));
  });

  test("join touching spans of one class and give no opening where classes only touch", () => {
    expect(windowsOf("touching")).toEqual(expectedOf("touching"));
  });

  test("start the anchor week on its Monday and apply an interval of two weeks from it", () => {
    expect(windowsOf("anchor")).toEqual(expectedOf("anchor"));
  });

  test("close each rule on the closed date in its own zone", () => {
    expect(windowsOf("closed")).toEqual(expectedOf("closed"));
  });

  test("admit inside joint openings and name the next opening, the closing or the reason", () => {
    expect(vectors.admissions.map((vector) => [vector.name, admitted(vector)])).toEqual(vectors.admissions.map((vector) => [vector.name, vector.admission]));
  });
});
