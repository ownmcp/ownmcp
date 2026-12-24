import { expect, test } from "bun:test";
import { type Account, type AccountEvent, markOf, next } from "./account.ts";

const minute = 60_000;

const first = 10 * minute;

const plain = { connection: 4, signedOut: false, checkpoint: false, unauthorizedAt: undefined };

const accounts: { readonly [name: string]: Account } = {
  active: { _tag: "Active", ...plain },
  "active after one 401": { _tag: "Active", ...plain, unauthorizedAt: first },
  "active, signed out": { _tag: "Active", ...plain, signedOut: true },
  "active, at a check": { _tag: "Active", ...plain, checkpoint: true },
  paused: { _tag: "Paused", ...plain },
  "paused, signed out": { _tag: "Paused", ...plain, signedOut: true },
  disconnected: { _tag: "Disconnected", connection: 4 },
  deleting: { _tag: "Deleting", connection: 4 },
  erased: { _tag: "Erased", connection: 4 },
};

const events: { readonly [name: string]: AccountEvent } = {
  pause: { _tag: "Pause" },
  resume: { _tag: "Resume" },
  disconnect: { _tag: "Disconnect" },
  delete: { _tag: "Delete" },
  forget: { _tag: "Forget" },
  erase: { _tag: "Erase" },
  "new recipe": { _tag: "RecipeReplaced" },
  connect: { _tag: "Connect", connection: 4 },
  "signed out": { _tag: "SignedOutSeen", connection: 4 },
  "at a check": { _tag: "CheckpointSeen", connection: 4 },
  "a 401": { _tag: "UnauthorizedSeen", connection: 4, at: first + minute },
  "signed in": { _tag: "SignedInSeen", connection: 4 },
};

const shown = (account: Account) => {
  if (!("signedOut" in account)) return `${account._tag} ${account.connection}`;
  const words = [...(account.signedOut ? ["signed out"] : []), ...(account.checkpoint ? ["at a check"] : []), ...(account.unauthorizedAt === undefined ? [] : [`401 at ${account.unauthorizedAt / minute}`])];
  return [`${account._tag} ${account.connection}`, ...words].join(", ");
};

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
    active: { pause: "Paused 4", resume: "unchanged", disconnect: "Disconnected 5", delete: "refused: connected", forget: "stale", erase: "stale", "new recipe": "unchanged", connect: "Active 5", "signed out": "Active 4, signed out", "at a check": "Active 4, at a check", "a 401": "Active 4, 401 at 11", "signed in": "unchanged" },
    "active after one 401": { pause: "Paused 4, 401 at 10", resume: "unchanged", disconnect: "Disconnected 5", delete: "refused: connected", forget: "stale", erase: "stale", "new recipe": "Active 4", connect: "Active 5", "signed out": "Active 4, signed out", "at a check": "Active 4, at a check, 401 at 10", "a 401": "Active 4, signed out", "signed in": "Active 4" },
    "active, signed out": { pause: "Paused 4, signed out", resume: "unchanged", disconnect: "Disconnected 5", delete: "refused: connected", forget: "stale", erase: "stale", "new recipe": "Active 4", connect: "Active 5", "signed out": "unchanged", "at a check": "Active 4, signed out, at a check", "a 401": "unchanged", "signed in": "unchanged" },
    "active, at a check": { pause: "Paused 4, at a check", resume: "unchanged", disconnect: "Disconnected 5", delete: "refused: connected", forget: "stale", erase: "stale", "new recipe": "Active 4", connect: "Active 5", "signed out": "Active 4, signed out, at a check", "at a check": "unchanged", "a 401": "Active 4, at a check, 401 at 11", "signed in": "unchanged" },
    paused: { pause: "unchanged", resume: "Active 4", disconnect: "Disconnected 5", delete: "refused: connected", forget: "stale", erase: "stale", "new recipe": "unchanged", connect: "Paused 5", "signed out": "Paused 4, signed out", "at a check": "Paused 4, at a check", "a 401": "Paused 4, 401 at 11", "signed in": "unchanged" },
    "paused, signed out": { pause: "unchanged", resume: "Active 4, signed out", disconnect: "Disconnected 5", delete: "refused: connected", forget: "stale", erase: "stale", "new recipe": "Paused 4", connect: "Paused 5", "signed out": "unchanged", "at a check": "Paused 4, signed out, at a check", "a 401": "unchanged", "signed in": "unchanged" },
    disconnected: { pause: "refused: disconnected", resume: "refused: disconnected", disconnect: "unchanged", delete: "Disconnected 5", forget: "Deleting 4", erase: "Erased 4", "new recipe": "unchanged", connect: "Active 5", "signed out": "stale", "at a check": "stale", "a 401": "stale", "signed in": "stale" },
    deleting: { pause: "refused: deleting", resume: "refused: deleting", disconnect: "refused: deleting", delete: "unchanged", forget: "unchanged", erase: "Erased 4", "new recipe": "unchanged", connect: "stale", "signed out": "stale", "at a check": "stale", "a 401": "stale", "signed in": "stale" },
    erased: { pause: "refused: erased", resume: "refused: erased", disconnect: "refused: erased", delete: "refused: erased", forget: "refused: erased", erase: "refused: erased", "new recipe": "refused: erased", connect: "stale", "signed out": "stale", "at a check": "stale", "a 401": "stale", "signed in": "stale" },
  });
});

test("a second 401 marks an account from 60 seconds after the first one, and starts anew when the clock went back", () => {
  const once: Account = { _tag: "Active", ...plain, unauthorizedAt: first };
  const at = (millis: number) => after(once, { _tag: "UnauthorizedSeen", connection: 4, at: first + millis });
  expect([-1, 0, minute - 1, minute, 100 * minute].map(at)).toEqual([`Active 4, 401 at ${(first - 1) / minute}`, "unchanged", "unchanged", "Active 4, signed out", "Active 4, signed out"]);
});

test("the mark of an account names the check before the sign-out", () => {
  const both: Account = { _tag: "Active", ...plain, signedOut: true, checkpoint: true };
  expect([undefined, both, ...Object.values(accounts)].map(markOf)).toEqual([undefined, "AccountCheckpoint", undefined, undefined, "SignedOut", "AccountCheckpoint", undefined, "SignedOut", undefined, undefined, undefined]);
});

test("an event of another connection changes no account", () => {
  const others = Object.fromEntries(
    [3, 5].flatMap((connection) =>
      ([{ _tag: "Connect", connection }, { _tag: "SignedOutSeen", connection }, { _tag: "CheckpointSeen", connection }, { _tag: "UnauthorizedSeen", connection, at: 100 * minute }, { _tag: "SignedInSeen", connection }] as const).map((event): [string, AccountEvent] => [`${event._tag} ${connection}`, event]),
    ),
  );
  expect([...new Set(Object.values(rows(others)).flatMap((row) => Object.values(row)))]).toEqual(["stale"]);
});
