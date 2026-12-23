import { expect, test } from "bun:test";
import { type Account, type AccountEvent, next } from "./account.ts";

const accounts: { readonly [name: string]: Account } = {
  active: { _tag: "Active", connection: 4, signedOut: false },
  "active, signed out": { _tag: "Active", connection: 4, signedOut: true },
  paused: { _tag: "Paused", connection: 4, signedOut: false },
  "paused, signed out": { _tag: "Paused", connection: 4, signedOut: true },
  disconnected: { _tag: "Disconnected", connection: 4 },
};

const events: { readonly [name: string]: AccountEvent } = {
  pause: { _tag: "Pause" },
  resume: { _tag: "Resume" },
  disconnect: { _tag: "Disconnect" },
  connect: { _tag: "Connect", connection: 4 },
  "signed out": { _tag: "SignedOutSeen", connection: 4 },
  "signed in": { _tag: "SignedInSeen", connection: 4 },
};

const shown = (account: Account) => `${account._tag} ${account.connection}${account._tag !== "Disconnected" && account.signedOut ? " signed out" : ""}`;

const after = (account: Account, event: AccountEvent) => {
  const step = next(account, event);
  switch (step._tag) {
    case "Moved":
      return shown(step.account);
    case "Refused":
      return `refused: ${step.reason}`;
    case "Unchanged":
      return "unchanged";
    case "Stale":
      return "stale";
  }
};

const rows = (over: { readonly [name: string]: AccountEvent }) =>
  Object.fromEntries(Object.entries(accounts).map(([name, account]) => [name, Object.fromEntries(Object.entries(over).map(([event, sent]) => [event, after(account, sent)]))]));

test("each event of the present connection moves an account as the table says", () => {
  expect(rows(events)).toEqual({
    active: { pause: "Paused 4", resume: "unchanged", disconnect: "Disconnected 5", connect: "Active 5", "signed out": "Active 4 signed out", "signed in": "unchanged" },
    "active, signed out": { pause: "Paused 4 signed out", resume: "unchanged", disconnect: "Disconnected 5", connect: "Active 5", "signed out": "unchanged", "signed in": "Active 4" },
    paused: { pause: "unchanged", resume: "Active 4", disconnect: "Disconnected 5", connect: "Paused 5", "signed out": "Paused 4 signed out", "signed in": "unchanged" },
    "paused, signed out": { pause: "unchanged", resume: "Active 4 signed out", disconnect: "Disconnected 5", connect: "Paused 5", "signed out": "unchanged", "signed in": "Paused 4" },
    disconnected: { pause: "refused: disconnected", resume: "refused: disconnected", disconnect: "unchanged", connect: "Active 5", "signed out": "stale", "signed in": "stale" },
  });
});

test("an event of another connection changes no account", () => {
  const others = Object.fromEntries(
    [3, 5].flatMap((connection) => (["Connect", "SignedOutSeen", "SignedInSeen"] as const).map((tag): [string, AccountEvent] => [`${tag} ${connection}`, { _tag: tag, connection }])),
  );
  expect([...new Set(Object.values(rows(others)).flatMap((row) => Object.values(row)))]).toEqual(["stale"]);
});
