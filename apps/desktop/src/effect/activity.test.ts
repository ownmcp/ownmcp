import { describe, expect, test } from "bun:test";
import { dayText, edgeBelow, type Entry, groupsOf, orderOf, type Source, timeText } from "./activity.ts";

const minute = 60_000;

const entry = (id: string, at: number, caller = "claude"): Entry => ({ id, at: at * minute, caller });

const source = (name: string, more: boolean, ...entries: ReadonlyArray<Entry>): Source<Entry> => ({ name, entries, more });

const idsOf = (sources: ReadonlyArray<Source<Entry>>) => orderOf(sources).entries.map(({ entry: { id } }) => id);

const sameDay = () => "today";

const read = (groups: ReturnType<typeof groupsOf<Entry>>) => groups.map(({ caller, day, entries }) => `${caller}, ${day}: ${entries.map(({ id }) => id).join(" ")}`);

describe("the order of the sources", () => {
  test("goes by time over all of them, and equal times keep the order of their source", () => {
    expect(idsOf([source("writes", false, entry("w3", 30), entry("w2", 20), entry("w1", 20)), source("device", false, entry("d2", 25), entry("d1", 20))])).toEqual(["w3", "d2", "d1", "w2", "w1"]);
  });

  test("ends at the newest end of a source that has more, and names that source for the next page", () => {
    const [writes, limits, device] = [source("writes", true, entry("w2", 50), entry("w1", 40)), source("limits", true, entry("l2", 45), entry("l1", 10)), source("device", false, entry("d2", 42), entry("d1", 20))];
    const first = orderOf([writes, limits, device]);
    expect({ shown: first.entries.map(({ entry: { id } }) => id), next: first.next }).toEqual({ shown: ["w2", "l2", "d2", "w1"], next: "writes" });
    const second = orderOf([source("writes", false, ...writes.entries, entry("w0", 5)), limits, device]);
    expect({ shown: second.entries.map(({ entry: { id } }) => id), next: second.next }).toEqual({ shown: ["w2", "l2", "d2", "w1", "d1", "l1"], next: "limits" });
  });

  test("keeps back an entry with the time of that end, since the next page may have more of that time above it", () => {
    const [first, later] = [entry("w2", 40), entry("w1", 40)];
    const other = source("zone", false, entry("z1", 40));
    expect([idsOf([source("writes", true, first), other]), idsOf([source("writes", false, first, later), other])]).toEqual([["w2"], ["w2", "w1", "z1"]]);
  });

  test("keeps a source in its own order after the clock of the device went back", () => {
    expect(idsOf([source("limits", false, entry("after", 60), entry("before", 120), entry("first", 30)), source("writes", false, entry("w1", 90))])).toEqual(["w1", "after", "before", "first"]);
  });
});

describe("the groups", () => {
  test("hold one caller on one day and stand at the time of their newest entry", () => {
    const { entries } = orderOf([source("writes", false, entry("a", 50), entry("b", 40, "you"), entry("c", 30), entry("d", 20, "you"))]);
    const dayOf = (at: number) => (at < 35 * minute && at > 25 * minute ? "yesterday" : "today");
    expect(read(groupsOf(entries, [], dayOf))).toEqual(["claude, today: a", "you, today: b d", "claude, yesterday: c"]);
  });

  test("of earlier entries stand below the shown ones, also after new entries came on top", () => {
    const shown = [entry("a", 50), entry("b", 40, "you")];
    const earlier = [entry("c", 30), entry("d", 20)];
    const first = orderOf([source("writes", true, ...shown)]);
    const edge = edgeBelow(first.entries);
    const edges = edge === null ? [] : [edge];
    const all = (...newer: ReadonlyArray<Entry>) => read(groupsOf(orderOf([source("writes", false, ...newer, ...shown, ...earlier)]).entries, edges, sameDay));
    expect({ first: read(groupsOf(first.entries, [], sameDay)), then: all(), later: all(entry("new", 60, "you")) }).toEqual({
      first: ["claude, today: a", "you, today: b"],
      then: ["claude, today: a", "you, today: b", "claude, today: c d"],
      later: ["you, today: new b", "claude, today: a", "claude, today: c d"],
    });
  });
});

describe("the day and the time of an entry", () => {
  const at = (year: number, month: number, day: number, hour = 12, minutes = 0) => new Date(year, month - 1, day, hour, minutes).getTime();

  const latin = { numberingSystem: "latn" };

  test("a day turns from today into yesterday at midnight, and an older one has its date", () => {
    const evening = at(2027, 1, 1, 23, 59);
    const days = [[evening, at(2027, 1, 1, 23, 59)], [evening, at(2027, 1, 2, 0, 0)], [evening, at(2027, 1, 3)], [at(2026, 12, 31), at(2027, 1, 3)], [at(2027, 1, 4), at(2027, 1, 3)]] as const;
    expect(days.map(([then, now]) => dayText(then, now, latin))).toEqual([
      "today",
      "yesterday",
      "1 January",
      "31 December 2026",
      "4 January",
    ]);
  });

  test("a date has the digits of the device", () => {
    expect(dayText(at(2026, 11, 30), at(2026, 12, 10), { numberingSystem: "arab" })).toBe("٣٠ November");
  });

  test("a time has the hour cycle and the digits of the device, in English", () => {
    const evening = at(2026, 12, 1, 17, 30);
    expect([timeText(evening, { hourCycle: "h23", numberingSystem: "latn" }), timeText(evening, { hourCycle: "h12", numberingSystem: "latn" }).replace(/\s/u, " "), timeText(evening, { hourCycle: "h23", numberingSystem: "arab" })]).toEqual(["17:30", "5:30 PM", "١٧:٣٠"]);
  });
});
