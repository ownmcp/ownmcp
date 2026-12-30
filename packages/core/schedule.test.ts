import { describe, expect, test } from "bun:test";
import { invalidInput } from "@ownmcp.dev/contracts/errors";
import { DateTime, Effect, Layer, Option, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { admission, admit, layerZones, type Rule, Schedule } from "./schedule.ts";
import { dataVersion, offsetAt, offsetChanges, supportedRange } from "./time.ts";

const reader = { dataVersion, offsetAt, offsetChanges };
const decodeSchedule = Schema.decodeUnknownResult(Schedule);
const at = (text: string) => DateTime.makeUnsafe(text);
const ms = (text: string) => DateTime.toEpochMillis(at(text));

const rule = (fields: Partial<Rule> = {}): Rule => ({ weekdays: ["monday"], start: "09:00", end: "10:00", zone: "Etc/UTC", interval: 1, anchor: "2027-01-04", ...fields });
const schedule = (...rules: ReadonlyArray<Rule>): Schedule => ({ on: true, closedDates: [], rules });

const refusal = (fields: { readonly [key: string]: unknown }) => {
  const decoded = decodeSchedule({ on: true, closedDates: [], rules: [{ ...rule(), ...fields }] });
  if (Result.isSuccess(decoded)) return "accepted";
  const { _tag, paths } = invalidInput(decoded.failure);
  return { _tag, paths };
};

const outcome = (result: ReturnType<typeof admit>) => {
  if (Result.isSuccess(result)) return { closesAt: Option.getOrNull(Option.map(result.success.closesAt, DateTime.formatIso)) };
  const failure = result.failure;
  if (failure._tag === "TimeOutOfRange") return { failure: failure._tag };
  return "reason" in failure ? { reason: failure.reason } : { opensAt: DateTime.formatIso(failure.opensAt.until) };
};

const disjoint = schedule(rule({ classes: ["read"] }), rule({ weekdays: ["tuesday"], classes: ["write"] }));

describe("schedule rules", () => {
  test("refuse an end at or before the start and every zone outside the shipped names with InputInvalid at the field", () => {
    const zone = { _tag: "InputInvalid", paths: ["/rules/0/zone"] } as const;
    const end = { _tag: "InputInvalid", paths: ["/rules/0/end"] } as const;
    expect([
      refusal({ start: "10:00", end: "09:00" }),
      refusal({ start: "10:00", end: "10:00" }),
      refusal({ zone: "Mars/Olympus_Mons" }),
      refusal({ zone: "+02:00" }),
      refusal({ zone: "2027-01-01T00:00:00+01:00[Europe/Berlin]" }),
      refusal({ zone: "Europe-Berlin" }),
      refusal({ zone: "Factory" }),
      refusal({ zone: "factory" }),
      refusal({ zone: "FACTORY" }),
      refusal({ zone: "Europe/Berlin", start: "09:00", end: "24:00" }),
    ]).toEqual([
      end,
      end,
      zone,
      zone,
      zone,
      zone,
      zone,
      zone,
      zone,
      "accepted",
    ]);
  });
});

describe("admission", () => {
  test("finds an opening that lies two years ahead", () => {
    expect(outcome(admit(reader, schedule(rule({ anchor: "2029-03-05" })), ["read"], at("2027-05-07T00:00:00.000Z")))).toEqual({ opensAt: "2029-03-05T09:00:00.000Z" });
  });

  test("scans to the end of the supported range and refuses an instant outside it", () => {
    const allDay = schedule(rule({ weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"], start: "23:00", end: "24:00" }));
    expect([
      outcome(admit(reader, disjoint, ["read", "write"], at("2900-12-24T00:00:00.000Z"))),
      outcome(admit(reader, allDay, ["read"], at("2900-12-31T23:30:00.000Z"))),
      outcome(admit(reader, disjoint, ["read"], DateTime.makeUnsafe(supportedRange.until))),
      outcome(admit(reader, disjoint, ["read"], DateTime.makeUnsafe(supportedRange.from - 1))),
    ]).toEqual([{ reason: "noJointOpening" }, { closesAt: null }, { failure: "TimeOutOfRange" }, { failure: "TimeOutOfRange" }]);
  });

  test("reads the instant from the clock of the zone service's caller and passes at the opening it named", async () => {
    const requester: Schedule = {
      on: true,
      closedDates: ["2027-03-29"],
      rules: [
        rule({ weekdays: ["monday", "tuesday", "thursday", "friday"], end: "16:00", zone: "Europe/Berlin", interval: 2, anchor: "2027-03-15" }),
        rule({ weekdays: ["wednesday"], start: "08:00", end: "18:00", zone: "Europe/Berlin", interval: 2, anchor: "2027-03-15" }),
      ],
    };
    const seen = await Effect.gen(function* () {
      yield* TestClock.setTime(ms("2027-03-19T16:00:00.000Z"));
      const refused = yield* Effect.flip(admission(requester, ["read"]));
      yield* TestClock.setTime(ms("2027-03-30T07:00:00.000Z"));
      const passed = yield* admission(requester, ["read"]);
      return { refused: outcome(Result.fail(refused)), passed: outcome(Result.succeed(passed)) };
    }).pipe(Effect.provide(Layer.merge(layerZones, TestClock.layer())), Effect.runPromise);
    expect(seen).toEqual({ refused: { opensAt: "2027-03-30T07:00:00.000Z" }, passed: { closesAt: "2027-03-30T14:00:00.000Z" } });
  });
});
