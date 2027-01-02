import { describe, expect, test } from "bun:test";
import type { ClientRegistration } from "@ownmcp.dev/actions/registry";
import { DateTime } from "effect";
import { groupsOf, listLine, noteOf, pageLine, unusedForLong } from "./registration-state.ts";

const now = new Date(2026, 11, 28, 14, 32).getTime();

const day = 24 * 3_600_000;

const ago = (days: number) => DateTime.makeUnsafe(now - days * day);

const entry = (clientId: string, change: Partial<ClientRegistration> = {}): ClientRegistration => ({ issuer: "https://studio.tail7f3k.ts.net", clientId, name: "Codex", registeredAt: ago(90), signedInAt: ago(50), desktopControl: false, recording: true, ...change });

const { signedInAt: _signedInAt, ...signedOut } = entry("out", { usedAt: ago(4) });

const { usedAt: _usedAt, ...neverUsed } = signedOut;

describe("the line of an assistant on the private network", () => {
  const cases: ReadonlyArray<readonly [string, ClientRegistration, string, string]> = [
    ["lost its access and also signed out", { ...signedOut, disconnected: true }, "Disconnected, used 4 days ago", "On your private network, disconnected, used 4 days ago"],
    ["lost its access without a use", { ...neverUsed, disconnected: true }, "Disconnected, never used", "On your private network, disconnected, never used"],
    ["signed out although its sign-in had also ended", { ...signedOut, endsAt: ago(1) }, "Signed out, used 4 days ago", "On your private network, used 4 days ago"],
    ["ended at this moment", entry("a", { usedAt: ago(30), endsAt: ago(0) }), "Signed out, used last month", "On your private network, used last month"],
    ["ends later", entry("a", { usedAt: ago(29), endsAt: ago(-1) }), "Used 4 weeks ago", "On your private network, used 4 weeks ago"],
    ["signed in yesterday without a use", entry("a", { signedInAt: ago(1) }), "Not used yet, signed in yesterday at 14:32", "On your private network, not used yet"],
    ["signed in long ago without a use", entry("a", { signedInAt: ago(17) }), "Not used yet, signed in on 11 December", "On your private network, not used yet"],
  ];

  for (const [name, registration, list, page] of cases) test(`that ${name}`, () => expect([listLine(registration, now), pageLine(registration, now)]).toEqual([list, page]));
});

test("entries of one name stand together by their last sign of life, a later sign-in and the first sight included", () => {
  const rows = [
    entry("used", { usedAt: ago(3) }),
    entry("mail", { name: "Mail helper", usedAt: ago(2) }),
    entry("again", { usedAt: ago(40), signedInAt: ago(1) }),
    { ...neverUsed, clientId: "seen", name: "codex", registeredAt: ago(0.5) },
  ].map((registration) => ({ registration }));
  expect(groupsOf(rows).map(({ name, entries }) => [name, entries.map(({ registration }) => registration.clientId)])).toEqual([
    ["codex", ["seen"]],
    ["Codex", ["again", "used"]],
    ["Mail helper", ["mail"]],
  ]);
});

describe("older sign-ins", () => {
  const recent = entry("recent", { usedAt: ago(1) });

  test("count as unused after more than 30 days, by their sign-in without a use, and the latest never does", () => {
    expect(unusedForLong([entry("latest", { usedAt: ago(45) }), entry("edge", { usedAt: ago(30) }), entry("over", { usedAt: ago(30.01) }), entry("unused", { signedInAt: ago(31) })], now)).toEqual(["over", "unused"]);
  });

  test("say why nothing is selected", () => {
    const reason = (...entries: ReadonlyArray<ClientRegistration>) => noteOf(entries, now).split(".")[0];
    expect(reason(recent, entry("b", { usedAt: ago(2) }))).toBe("Nothing is selected, because both were used in the last 30 days");
    expect(reason(recent, entry("b", { signedInAt: ago(2) }))).toBe("Nothing is selected, because both were used or signed in during the last 30 days");
    expect(reason(recent, entry("b", { usedAt: ago(2) }), entry("c", { usedAt: ago(3) }))).toBe("Nothing is selected, because all were used or signed in during the last 30 days");
    expect(reason(recent, entry("b", { usedAt: ago(31) }))).toBe("OwnMCP selected what was not used in the last 30 days");
  });
});
