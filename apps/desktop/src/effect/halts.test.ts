import { expect, test } from "bun:test";
import { DateTime } from "effect";
import { haltAt, limitedUntil, openIn } from "./halts.ts";

const at = (time: string) => Date.parse(time);

const utc = (time: string) => DateTime.makeUnsafe(time);

const local = (time: string) => ({ at: utc(time), local: time.slice(0, 16), offset: "+00:00" });

const rule = (opensAt: string | null, closesAt: string | null) => ({ next: { opensAt: opensAt === null ? null : local(opensAt), closesAt: closesAt === null ? null : local(closesAt) } });

const row = (key: "class" | "route" | "day", remaining: number, resetAt: string | null = null) => ({ key, remaining, resetAt: resetAt === null ? null : utc(resetAt) });

const [now, midnight, morning, sunday] = ["2026-12-31T21:00:00Z", "2027-01-01T00:00:00Z", "2027-01-01T08:00:00Z", "2027-01-03T00:00:00Z"] as const;

const open = null;

test.each([
  ["nothing is used up", [row("class", 3, midnight), row("class", 1, sunday), row("day", 5, midnight)], now, null],
  ["one kind of two is used up", [row("class", 0, midnight), row("class", 1, sunday), row("day", 5, midnight)], now, null],
  ["the limit per minute is used up", [row("class", 3, midnight), row("route", 0, "2026-12-31T21:00:40Z"), row("day", 5, midnight)], now, null],
  ["the limit for all actions is used up", [row("class", 3, midnight), row("class", 1, sunday), row("day", 0, midnight)], now, "Limit reached"],
  ["every kind is used up", [row("class", 0, midnight), row("class", 0, sunday), row("day", 5, midnight)], now, "Limit reached"],
  ["the first kind is free again", [row("class", 0, midnight), row("class", 0, sunday), row("day", 5, midnight)], midnight, null],
  ["one second before the reset", [row("class", 3, midnight), row("day", 0, midnight)], "2026-12-31T23:59:59Z", "Limit reached"],
  ["the day is over, and every kind is still used up", [row("class", 0, sunday), row("class", 0, sunday), row("day", 0, midnight)], midnight, "Limit reached"],
  ["the account has no limits", [], now, null],
] as const)("the word for a limit when %s", (_, rows, time, word) => {
  expect(haltAt({ limited: limitedUntil(rows), open }, at(time), "UTC")).toBe(word);
});

test.each([
  ["the times are off", { on: false, rules: [rule(morning, "2027-01-01T18:00:00Z")] }, now, null],
  ["it opens on the next morning", { on: true, rules: [rule(morning, "2027-01-01T18:00:00Z")] }, now, "Back at 08:00"],
  ["one second is left", { on: true, rules: [rule(morning, "2027-01-01T18:00:00Z")] }, "2027-01-01T07:59:59Z", "Back at 08:00"],
  ["it has opened", { on: true, rules: [rule(morning, "2027-01-01T18:00:00Z")] }, morning, null],
  ["it is still open", { on: true, rules: [rule(morning, "2026-12-31T22:00:00Z")] }, now, null],
  ["it has closed since the last read", { on: true, rules: [rule(morning, "2026-12-31T22:00:00Z")] }, "2026-12-31T22:00:00Z", "Back at 08:00"],
  ["it never closes", { on: true, rules: [rule(null, null)] }, now, null],
  ["it closes and never opens again", { on: true, rules: [rule(null, "2026-12-31T22:00:00Z")] }, "2026-12-31T22:00:00Z", null],
  ["one of two rules is open", { on: true, rules: [rule(morning, null), rule(morning, "2026-12-31T22:00:00Z")] }, now, null],
  ["one rule opens and the other opens later", { on: true, rules: [rule(morning, null), rule("2027-01-01T10:00:00Z", null)] }, morning, null],
  ["the earlier of two rules opens first", { on: true, rules: [rule("2027-01-01T10:00:00Z", null), rule(morning, null)] }, now, "Back at 08:00"],
  ["no rule exists", { on: true, rules: [] }, now, null],
  ["a rule never opens", { on: true, rules: [{ next: null }] }, now, null],
  ["a day is left", { on: true, rules: [rule("2027-01-01T21:00:00Z", null)] }, now, "Back Fri 21:00"],
  ["less than a day is left", { on: true, rules: [rule("2027-01-01T20:59:00Z", null)] }, now, "Back at 20:59"],
  ["it opens after the weekend", { on: true, rules: [rule("2027-01-04T08:00:00Z", null)] }, now, "Back Mon 08:00"],
  ["less than 7 days are left", { on: true, rules: [rule("2027-01-07T20:59:00Z", null)] }, now, "Back Thu 20:59"],
  ["7 days are left", { on: true, rules: [rule("2027-01-07T21:00:00Z", null)] }, now, "Back 7 Jan"],
] as const)("the word for active times when %s", (_, schedule, time, word) => {
  expect(haltAt({ limited: 0, open: openIn(schedule) }, at(time), "UTC")).toBe(word);
});

test("the time is in the zone of the device, also across the change to summer time", () => {
  const schedule = openIn({ on: true, rules: [rule("2027-03-28T06:00:00Z", null)] });
  expect(["Europe/Berlin", "Asia/Taipei"].map((zone) => haltAt({ limited: 0, open: schedule }, at("2027-03-27T20:00:00Z"), zone))).toEqual(["Back at 08:00", "Back at 14:00"]);
});

test("a limit that is over at the opening gives way to the time, and one that lasts longer does not", () => {
  const opens = openIn({ on: true, rules: [rule(morning, null)] });
  expect([midnight, morning, sunday].map((reset) => haltAt({ limited: at(reset), open: opens }, at(now), "UTC"))).toEqual(["Back at 08:00", "Back at 08:00", "Limit reached"]);
});
