import type { RuleShown } from "@ownmcp.dev/contracts/settings";
import type { MockedShell } from "./ipc.ts";

type Row = typeof RuleShown.Encoded;

type Rule = Row["rule"];

const local = (offset: string) => (time: string) => ({ at: new Date(`${time}:00${offset}`).toISOString(), local: time, offset });

const winter = local("+01:00");

const summer = local("+02:00");

const auckland = local("+13:00");

const row = (id: string, rule: Partial<Rule>, next: Row["next"]): Row => ({
  id,
  revision: `${id}.1`,
  rule: { weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"], start: "08:00", end: "18:00", zone: "Europe/Berlin", interval: 1, anchor: "2026-01-05", ...rule },
  next,
});

const thursday = "2026-12-24T09:30:00.000Z";

const thursdayEvening = "2026-12-24T19:00:00.000Z";

const today = { opensAt: winter("2026-12-25T08:00"), closesAt: winter("2026-12-24T18:00") };

const tomorrow = { opensAt: winter("2026-12-25T08:00"), closesAt: winter("2026-12-25T18:00") };

const schedule = (from: string, ...rules: readonly Row[]): MockedShell["schedule"] => ({ on: true, rules, closedDates: [], revision: "schedule.4", from, unread: null, refused: null });

export const schedules = {
  open: schedule(thursday, row("r1", {}, today)),
  evening: schedule(thursdayEvening, row("r1", {}, tomorrow)),
  weekend: schedule("2026-12-25T19:00:00.000Z", row("r1", {}, { opensAt: winter("2026-12-28T08:00"), closesAt: winter("2026-12-28T18:00") })),
  inSixDays: schedule(thursdayEvening, row("r1", { weekdays: ["wednesday"] }, { opensAt: winter("2026-12-30T08:00"), closesAt: winter("2026-12-30T18:00") })),
  inSevenDays: schedule(thursdayEvening, row("r1", { weekdays: ["thursday"] }, { opensAt: winter("2026-12-31T08:00"), closesAt: winter("2026-12-31T18:00") })),
  everyTwoWeeks: schedule(thursday, row("r1", { interval: 2, anchor: "2027-01-04" }, { opensAt: winter("2027-01-04T08:00"), closesAt: winter("2027-01-04T18:00") })),
  openInBerlin: schedule("2026-12-24T16:30:00.000Z", row("r1", {}, today)),
  closedInBerlin: schedule("2026-12-24T17:30:00.000Z", row("r1", {}, tomorrow)),
  twoZones: schedule("2026-12-24T12:00:00.000Z", row("r1", {}, tomorrow), row("r2", { zone: "Pacific/Auckland" }, { opensAt: auckland("2026-12-25T08:00"), closesAt: auckland("2026-12-25T18:00") })),
  newZone: schedule(thursday, row("r1", { zone: "Mars/Olympus" }, tomorrow)),
  summerTime: schedule("2026-03-28T22:30:00.000Z", row("r1", { weekdays: ["sunday"] }, { opensAt: summer("2026-03-29T08:00"), closesAt: summer("2026-03-29T18:00") })),
  untilMidnight: schedule(thursday, row("r1", { end: "24:00" }, { opensAt: winter("2026-12-25T08:00"), closesAt: winter("2026-12-25T00:00") })),
  always: schedule(thursday, row("r1", { weekdays: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"], start: "00:00", end: "24:00" }, { opensAt: null, closesAt: null })),
  holidays: { ...schedule("2026-12-23T19:00:00.000Z", row("r1", {}, { opensAt: winter("2026-12-28T08:00"), closesAt: winter("2026-12-28T18:00") })), closedDates: ["2026-12-31", "2026-12-24", "2026-12-25", "2026-12-01"] },
  kinds: schedule(
    thursday,
    row("r1", { classes: ["message"] }, today),
    row("r2", { weekdays: ["friday", "monday", "wednesday"], start: "10:00", end: "12:00", classes: ["invite"] }, { opensAt: winter("2026-12-25T10:00"), closesAt: winter("2026-12-25T12:00") }),
  ),
  onlyMessages: schedule(thursday, row("r1", { classes: ["message"] }, today)),
} as const satisfies Readonly<Record<string, MockedShell["schedule"]>>;
