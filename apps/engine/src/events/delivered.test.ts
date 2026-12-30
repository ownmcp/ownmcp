import { describe, expect, test } from "bun:test";
import { registrations } from "../../test/tailscale-route/harness.ts";
import { type Feed, type Listen, makeDelivered, type Session, sessionOf, subscriptionIn } from "./delivered.ts";

const feed: Feed = { integration: "site", account: "a" };

const other: Feed = { integration: "site", account: "b" };

const rank = { logGeneration: 2, grant: 7 };

const profile = () => sessionOf({ _tag: "Profile", profile: "default" });

const registration = (name: keyof typeof registrations = "A") => sessionOf({ _tag: "Registration", ...registrations[name] });

const opened = (session: Session, ...listens: ReadonlyArray<readonly [string, Feed]>) => {
  const delivered = makeDelivered();
  const ends = listens.map(([subscription, of]) => delivered.opened({ session, subscription, feed: of }));
  const at = (subscription: string | undefined, of = feed, now = rank) => delivered.at(session, of, subscription, now);
  const read = (sequence: number, subscription?: string, of = feed, reached = rank) => delivered.read(session, of, subscription, { ...reached, sequence });
  return { delivered, ends, at, read };
};

describe("the position that an assistant has read to", () => {
  test("moves by a read that names the listen, and another listen of the same assistant stays", () => {
    for (const session of [profile(), registration()]) {
      const { at, read } = opened(session, ["1", feed], ["2", feed], ["3", other]);
      const before = at("1");
      read(5, "1");
      expect({ before, one: at("1"), two: at("2"), other: at("3", other) }).toEqual({ before: undefined, one: 5, two: undefined, other: undefined });
    }
  });

  test("stays for a read that names no open listen, an ended one included", () => {
    for (const session of [profile(), registration()]) {
      const { ends, at, read } = opened(session, ["1", feed], ["2", feed]);
      read(5, "1");
      ends[0]?.();
      read(9, "1");
      read(9, "unknown");
      expect({ one: at("1"), two: at("2") }).toEqual({ one: undefined, two: undefined });
    }
  });

  test("moves on stdio by a read without a name while the connection has one listen on the account, and by none while it has two", () => {
    const alone = opened(profile(), ["1", feed], ["2", other]);
    alone.read(5);
    const pair = opened(profile(), ["1", feed], ["2", feed]);
    pair.read(5);
    expect({ alone: [alone.at("1"), alone.at("2", other)], pair: [pair.at("1"), pair.at("2")] }).toEqual({ alone: [5, undefined], pair: [undefined, undefined] });
  });

  test("stays on the private network for a read without a name, since two programs can share a registration", () => {
    const { at, read } = opened(registration(), ["1", feed]);
    read(5);
    expect(at("1")).toBeUndefined();
  });

  test("stays for a read on another connection of the same profile and of another registration", () => {
    for (const [mine, theirs] of [[profile(), profile()], [registration("A"), registration("B")]] as const) {
      const { delivered, at } = opened(mine, ["1", feed]);
      delivered.read(theirs, feed, "1", { ...rank, sequence: 5 });
      delivered.read(theirs, feed, undefined, { ...rank, sequence: 5 });
      delivered.read(undefined, feed, "1", { ...rank, sequence: 5 });
      expect(at("1")).toBeUndefined();
    }
  });

  test("belongs to one registration on each of its connections", () => {
    const { delivered, at } = opened(registration(), ["1", feed]);
    delivered.read(registration(), feed, "1", { ...rank, sequence: 5 });
    expect(at("1")).toBe(5);
  });

  test("never moves back", () => {
    const { at, read } = opened(profile(), ["1", feed]);
    read(9, "1");
    read(5, "1");
    expect(at("1")).toBe(9);
  });

  test("is gone under a new grant and in a new log, and a late read of the former one sets nothing", () => {
    for (const next of [{ ...rank, grant: 8 }, { ...rank, logGeneration: 3 }]) {
      const { at, read } = opened(profile(), ["1", feed]);
      read(9, "1");
      const cleared = at("1", feed, next);
      read(1, "1", feed, next);
      read(12, "1");
      expect({ cleared, now: at("1", feed, next), former: at("1") }).toEqual({ cleared: undefined, now: 1, former: undefined });
    }
  });

  test("ends with its listen alone", () => {
    const session = profile();
    const { delivered, ends, at, read } = opened(session, ["1", feed]);
    read(5, "1");
    const later: Listen = { session, subscription: "1", feed };
    delivered.opened(later);
    ends[0]?.();
    expect(at("1")).toBeUndefined();
    read(6, "1");
    expect(at("1")).toBe(6);
  });
});

test("a read names its listen by the subscription of the request, as a text or a number", () => {
  const key = "io.modelcontextprotocol/subscriptionId";
  expect([{ [key]: "s-1" }, { [key]: 4 }, { [key]: null }, {}, undefined, "s-1"].map(subscriptionIn)).toEqual(["s-1", "4", undefined, undefined, undefined, undefined]);
});
