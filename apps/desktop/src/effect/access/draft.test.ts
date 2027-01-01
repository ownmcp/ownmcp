import { describe, expect, test } from "bun:test";
import type { Grant, Level } from "@ownmcp.dev/contracts/grant";
import { type Account, type Action, cycle, type Draft, dirty, isNew, levelOf, mixedReason, payload, rebase, saveNote, setLevels, setNewAccounts, start, stateOf, toggle } from "./draft.ts";
import { accounts, actions, alex, apply, consulting, entry, grantOf, inbox, label, people, sam, send } from "./fixture.ts";
import { received } from "./reads.ts";
import { setSection } from "./sections.ts";

const setLevel = (draft: Draft, account: Account, level: Level) => setLevels(draft, [[account, level]]);

const seen = (draft: Draft, action: Action) => accounts.map((account) => stateOf({ ...draft, checked: [account] }, accounts, action)._tag);

const withLevel = (grant: Grant, account: Account, level: Level): Grant => ({ ...grant, entries: grant.entries.map((held) => (held.kind === "account" && held.account === account.account ? { ...held, level } : held)) });

const after = (draft: Draft, grant: Grant, revision = "r2") => rebase(draft, { grant, revision }, accounts).draft;

const reread = (draft: Draft, grant: Grant, revision: string, enrolled: ReadonlyArray<Account> = accounts): Draft => {
  const listed = enrolled.map((held) => ({ selector: held.account, label: label(held), integration: held.integration, executionPlacement: "device", state: "active" as const, integrationInstalled: true }));
  return { ...received(draft, [], { access: { grant, revision }, accounts: listed, offered: {}, refused: {} }).draft, checked: draft.checked };
};

describe("a row's state over the checked accounts", () => {
  test("names the one account an action is on for, or counts them from three accounts", () => {
    const grant = grantOf({ entries: [entry(consulting, "readWrite", [send.name])] });
    expect(stateOf(start(grant, "r1", [alex, consulting]), accounts, send)).toEqual({ _tag: "mixed", on: [alex] });
    expect(mixedReason([alex], [alex, consulting], label)).toBe("On for Alex Morgan only");
    const three = grantOf({ entries: [entry(sam, "readWrite", [send.name])] });
    expect(stateOf(start(three, "r1", accounts), accounts, send)).toEqual({ _tag: "mixed", on: [alex, consulting] });
    expect(mixedReason([alex, consulting], accounts, label)).toBe("On for 2 of 3 accounts");
  });

  test("locks a write that a checked account's level blocks, ahead of the mixed reason", () => {
    const grant = grantOf({ entries: [entry(consulting, "read")] });
    expect(stateOf(start(grant, "r1", [alex, consulting]), accounts, send)).toEqual({ _tag: "locked", reason: "Writes not allowed" });
    expect(stateOf(start(grant, "r1", [alex, consulting]), accounts, inbox)).toEqual({ _tag: "on" });
  });

  test("takes the lock from the level, so an exception alone leaves an empty box", () => {
    const blocked = grantOf({ entries: [entry(consulting, "read", [send.name])] });
    expect(stateOf(start(blocked, "r1", [consulting]), accounts, send)).toEqual({ _tag: "locked", reason: "Writes not allowed" });
    const excepted = grantOf({ entries: [entry(consulting, "readWrite", [send.name])] });
    expect(stateOf(start(excepted, "r1", [consulting]), accounts, send)).toEqual({ _tag: "off" });
  });
});

describe("an edit that returns to the saved state", () => {
  test("leaves no entry behind on an account the default covered", () => {
    const grant = grantOf({ entries: [entry(consulting, "read")] });
    const draft = start(grant, "r1", [alex]);
    expect(payload(toggle(toggle(draft, alex, send, false), alex, send, true)).grant).toEqual(grant);
    expect(payload(cycle(cycle(draft, accounts, [send]), accounts, [send])).grant).toEqual(grant);
    expect(setLevel(setLevel(draft, alex, "read"), alex, "readWrite").grant).toEqual(grant);
  });

  test("keeps the saved order of an account's exceptions", () => {
    const grant = grantOf({ entries: [entry(alex, "readWrite", [send.name, inbox.name])] });
    const draft = start(grant, "r1", [alex]);
    expect(payload(toggle(toggle(draft, alex, send, true), alex, send, false)).grant).toEqual(grant);
  });
});

describe("the three-click cycle", () => {
  test("turns a group on, then off, then restores each action's own mask", () => {
    const grant = grantOf({ entries: [entry(alex, "readWrite", [apply.name]), entry(consulting, "readWrite", [send.name])] });
    const group = [send, apply];
    const first = cycle(start(grant, "r1", [alex, consulting]), accounts, group);
    expect(group.map((action) => stateOf(first, accounts, action))).toEqual([{ _tag: "on" }, { _tag: "on" }]);
    const second = cycle(first, accounts, group);
    expect(group.map((action) => stateOf(second, accounts, action))).toEqual([{ _tag: "off" }, { _tag: "off" }]);
    const third = cycle(second, accounts, group);
    expect(group.map((action) => stateOf(third, accounts, action))).toEqual([
      { _tag: "mixed", on: [alex] },
      { _tag: "mixed", on: [consulting] },
    ]);
  });
});

describe("an action outside known while new tools start off", () => {
  test("shows New, and checking it accepts it on the checked accounts only", () => {
    const grant = grantOf({ newTools: "off", known: [inbox.name, people.name, apply.name], entries: [entry(consulting, "readWrite")] });
    const draft = start(grant, "r1", [alex]);
    expect(stateOf(draft, accounts, send)).toEqual({ _tag: "new" });
    const accepted = toggle(draft, alex, send, true);
    expect(stateOf(accepted, accounts, send)).toEqual({ _tag: "on" });
    expect(payload(accepted).grant.known).toContain(send.name);
    expect(payload(accepted).edit.accepted).toEqual([{ resource: alex, names: [send.name] }]);
    expect(stateOf({ ...accepted, checked: [consulting] }, accounts, send)).toEqual({ _tag: "off" });
    expect(stateOf({ ...accepted, checked: [sam] }, accounts, send)).toEqual({ _tag: "off" });
  });
});

describe("the actions an unsaved change adds", () => {
  const grant = grantOf({ entries: [entry(alex, "read"), entry(consulting, "readWrite", [send.name])] });
  const marked = (draft: Draft) => actions.filter((action) => isNew(draft, accounts, action)).map((action) => action.name);

  test("are marked when the change turns one on or allows writes, and only then", () => {
    const one = start(grant, "r1", [consulting]);
    expect(marked(one)).toEqual([]);
    expect(marked(toggle(one, consulting, send, true))).toEqual([send.name]);
    expect(marked(toggle(one, consulting, inbox, false))).toEqual([]);
    const level = start(grant, "r1", [alex]);
    expect(marked(setLevel(level, alex, "readWrite"))).toEqual(actions.filter((action) => action.effect === "write").map((action) => action.name));
    expect(marked(setLevel(level, alex, "none"))).toEqual([]);
  });

  test("count for the checked accounts alone", () => {
    const draft = toggle(start(grant, "r1", [consulting]), consulting, send, true);
    expect(marked({ ...draft, checked: [sam] })).toEqual([]);
    expect(marked({ ...draft, checked: [consulting, sam] })).toEqual([send.name]);
  });
});

describe("the New accounts row", () => {
  test("keeps every current account at the level it shows", () => {
    const grant = grantOf({ entries: [entry(alex, "read")] });
    const draft = setNewAccounts(start(grant, "r1", [alex]), accounts, "none");
    expect(draft.grant.selection).toEqual({ kind: "namedAccounts" });
    expect(accounts.map((held) => levelOf(draft.grant, held))).toEqual(["read", "readWrite", "readWrite"]);
  });
});

describe("New accounts back at its saved level", () => {
  test("leaves the saved selection and entries, for named and for all accounts", () => {
    const named = grantOf({ selection: { kind: "namedAccounts" }, entries: [entry(consulting, "read")] });
    const there = setNewAccounts(start(named, "r1", [consulting]), accounts, "read");
    expect(setNewAccounts(there, accounts, "none").grant).toEqual(named);
    const all = grantOf({ entries: [entry(consulting, "read", [send.name])] });
    const away = setNewAccounts(start(all, "r1", [consulting]), accounts, "none");
    expect(setNewAccounts(away, accounts, "readWrite").grant).toEqual(all);
  });
});

describe("the Save payload", () => {
  test("sends one exception change and leaves the rest of the grant as saved", () => {
    const grant = grantOf({ known: [inbox.name], entries: [entry(alex, "readWrite"), entry(sam, "read", [apply.name])] });
    const draft = toggle(start(grant, "r1", [alex]), alex, send, false);
    expect(payload(draft)).toEqual({
      grant: { ...grant, entries: [entry(alex, "readWrite", [send.name]), entry(sam, "read", [apply.name])] },
      expectedRevision: "r1",
      edit: { accepted: [], removed: [] },
    });
    expect(saveNote(draft, accounts, actions, label)).toBe("1 change on Alex Morgan");
  });

  test("No access keeps the account's entry and the selection kind", () => {
    const grant = grantOf({ entries: [entry(alex, "readWrite")] });
    const none = setLevel(start(grant, "r1", [alex]), alex, "none");
    expect(payload(none).grant.entries).toEqual([entry(alex, "none")]);
    expect(payload(none).grant.selection).toEqual(grant.selection);
  });
});

describe("a refused Save", () => {
  test("puts the draft's edits on the fresh grant and names the accounts that changed", () => {
    const grant = grantOf({ entries: [entry(alex, "readWrite")] });
    const draft = toggle(start(grant, "r1", [alex]), alex, send, false);
    const fresh = grantOf({ entries: [entry(alex, "readWrite"), entry(consulting, "read")] });
    const rebased = rebase(draft, { grant: fresh, revision: "r2" }, accounts);
    expect(rebased.draft.revision).toBe("r2");
    expect(payload(rebased.draft).grant.entries).toEqual([entry(alex, "readWrite", [send.name]), entry(consulting, "read")]);
    expect(rebased.changed).toEqual(["linkedin/alex-morgan-consulting"]);
  });

  test("keeps an account out that the command line removed after a level edit", () => {
    const grant = grantOf({ selection: { kind: "namedAccounts" }, entries: [entry(alex, "readWrite", [apply.name]), entry(consulting, "readWrite")] });
    const draft = setLevel(start(grant, "r1", [alex]), alex, "read");
    const fresh = grantOf({ selection: { kind: "namedAccounts" }, entries: [entry(consulting, "readWrite")] });
    const rebased = rebase(draft, { grant: fresh, revision: "r2" }, accounts);
    expect(rebased.draft.grant.entries).toEqual([entry(consulting, "readWrite")]);
    expect(rebased.changed).toEqual(["linkedin/alex-morgan"]);
  });

  test("keeps the edit of an account that still has no entry of its own", () => {
    const draft = setLevel(start(grantOf({}), "r1", [alex]), alex, "read");
    const fresh = grantOf({ entries: [entry(consulting, "read")] });
    expect(rebase(draft, { grant: fresh, revision: "r2" }, accounts).draft.grant.entries).toEqual([entry(consulting, "read"), entry(alex, "read")]);
  });

  test("keeps an account out that the command line removed while it also switched to named accounts", () => {
    const grant = grantOf({ entries: [entry(consulting, "readWrite")] });
    const draft = setNewAccounts(start(grant, "r1", [alex]), accounts, "none");
    const fresh = grantOf({ selection: { kind: "namedAccounts" }, entries: [entry(consulting, "readWrite"), entry(sam, "readWrite")] });
    const rebased = rebase(draft, { grant: fresh, revision: "r2" }, accounts);
    expect(rebased.draft.grant).toEqual(fresh);
    expect(levelOf(rebased.draft.grant, alex)).toBe("none");
  });

  test("names an account that loses an action dropped from known, and every account when new tools switch", () => {
    const grant = grantOf({ newTools: "off", known: [inbox.name, send.name], entries: [entry(consulting, "read", [send.name])] });
    const draft = setNewAccounts(start(grant, "r1", [alex]), accounts, "none");
    expect(rebase(draft, { grant: { ...grant, known: [inbox.name] }, revision: "r2" }, accounts).changed).toEqual(["linkedin/alex-morgan", "linkedin/sam-lee"]);
    expect(rebase(draft, { grant: { ...grant, newTools: "level" }, revision: "r2" }, accounts).changed).toEqual(["linkedin/alex-morgan", "linkedin/alex-morgan-consulting", "linkedin/sam-lee"]);
    const open = grantOf({ entries: [entry(consulting, "read", [send.name])] });
    const opened = setNewAccounts(start(open, "r1", [alex]), accounts, "none");
    expect(rebase(opened, { grant: { ...open, newTools: "off", known: [] }, revision: "r3" }, accounts).changed).toEqual(["linkedin/alex-morgan", "linkedin/alex-morgan-consulting", "linkedin/sam-lee"]);
  });

  test("names an account that gains a newly known action", () => {
    const grant = grantOf({ selection: { kind: "namedAccounts" }, newTools: "off", known: [inbox.name], entries: [entry(alex, "readWrite"), entry(consulting, "readWrite", [send.name])] });
    const draft = setNewAccounts(start(grant, "r1", [alex]), accounts, "read");
    const fresh = { ...grant, known: [inbox.name, send.name] };
    expect(rebase(draft, { grant: fresh, revision: "r2" }, accounts).changed).toEqual(["linkedin/alex-morgan"]);
  });

  test("leaves out an exception edit on an account the command line removed", () => {
    const grant = grantOf({ selection: { kind: "namedAccounts" }, entries: [entry(alex, "readWrite"), entry(consulting, "readWrite")] });
    const draft = toggle(start(grant, "r1", [alex]), alex, send, false);
    const fresh = grantOf({ selection: { kind: "namedAccounts" }, entries: [entry(consulting, "readWrite")] });
    const rebased = rebase(draft, { grant: fresh, revision: "r2" }, accounts);
    expect(payload(rebased.draft).grant.entries).toEqual([entry(consulting, "readWrite")]);
    expect(levelOf(rebased.draft.grant, alex)).toBe("none");
    expect(rebased.changed).toEqual(["linkedin/alex-morgan"]);
  });
});

describe("a reread during the three-click cycle", () => {
  test("restores the mix after another account changed outside the page", () => {
    const grant = grantOf({ entries: [entry(alex, "readWrite", [apply.name]), entry(consulting, "readWrite", [send.name])] });
    const group = [send, apply];
    const second = cycle(cycle(start(grant, "r1", [alex, consulting]), accounts, group), accounts, group);
    const fresh = grantOf({ entries: [entry(alex, "readWrite", [apply.name]), entry(consulting, "readWrite", [send.name]), entry(sam, "read")] });
    const third = cycle(rebase(second, { grant: fresh, revision: "r2" }, accounts).draft, accounts, group);
    expect(group.map((action) => stateOf(third, accounts, action))).toEqual([
      { _tag: "mixed", on: [alex] },
      { _tag: "mixed", on: [consulting] },
    ]);
  });
});

describe("a reread that repeats a known action during the three-click cycle", () => {
  test("restores the mix on the third click", () => {
    const grant = grantOf({ known: [send.name, apply.name], entries: [entry(alex, "readWrite", [apply.name]), entry(consulting, "readWrite", [send.name])] });
    const group = [send, apply];
    const second = cycle(cycle(start(grant, "r1", [alex, consulting]), accounts, group), accounts, group);
    const fresh = grantOf({ ...grant, known: [send.name, apply.name, send.name] });
    const third = cycle(rebase(second, { grant: fresh, revision: "r2" }, accounts).draft, accounts, group);
    expect(group.map((action) => stateOf(third, accounts, action))).toEqual([
      { _tag: "mixed", on: [alex] },
      { _tag: "mixed", on: [consulting] },
    ]);
  });
});

describe("a reread that changes a checked account during the three-click cycle", () => {
  test("starts a fresh cycle, so the next click turns the group on", () => {
    const grant = grantOf({ entries: [entry(alex, "readWrite", [apply.name]), entry(consulting, "readWrite", [send.name])] });
    const group = [send, apply];
    const second = cycle(cycle(start(grant, "r1", [alex, consulting]), accounts, group), accounts, group);
    const fresh = grantOf({ entries: [entry(alex, "readWrite", [apply.name, send.name]), entry(consulting, "readWrite", [send.name])] });
    const third = cycle(rebase(second, { grant: fresh, revision: "r2" }, accounts).draft, accounts, group);
    expect(group.map((action) => stateOf(third, accounts, action))).toEqual([{ _tag: "on" }, { _tag: "on" }]);
  });
});

describe("a reread that changes known actions during the three-click cycle", () => {
  test("starts a fresh cycle, so the next click turns the action on for every checked account", () => {
    const grant = grantOf({ newTools: "off", known: [inbox.name, people.name], selection: { kind: "namedAccounts" }, entries: [entry(alex, "none"), entry(consulting, "none", [inbox.name])] });
    const raised = setLevel(setLevel(start(grant, "r1", [alex, consulting]), alex, "read"), consulting, "read");
    const first = cycle(raised, accounts, [inbox]);
    expect(stateOf(first, accounts, inbox)).toEqual({ _tag: "on" });
    const fresh = grantOf({ ...grant, known: [people.name] });
    const next = cycle(rebase(first, { grant: fresh, revision: "r2" }, accounts).draft, accounts, [inbox]);
    expect(stateOf(next, accounts, inbox)).toEqual({ _tag: "on" });
  });
});

describe("a refused Save after the owner decided on a pending action", () => {
  const pending = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite"), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
  const accepted = toggle(start(pending, "r1", [alex]), alex, send, true);
  const othersOnly = grantOf({ ...pending, known: [send.name], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite"), entry(sam, "readWrite", [send.name])] });
  const denied = grantOf({ ...pending, entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite"), entry(sam, "readWrite")] });

  test("keeps the action on for the picked account after the owner accepts it for another account only", () => {
    const rebased = rebase(accepted, { grant: othersOnly, revision: "r2" }, accounts);
    expect(seen(rebased.draft, send)).toEqual(["on", "on", "off"]);
    expect(rebased.changed).toContain("linkedin/alex-morgan");
    expect(saveNote(rebased.draft, accounts, actions, label)).toBe("1 change on Alex Morgan");
    expect(payload(rebased.draft).grant).toEqual({ ...othersOnly, entries: [entry(alex, "readWrite"), entry(consulting, "readWrite"), entry(sam, "readWrite", [send.name])] });
    expect(payload(rebased.draft).edit.accepted).toEqual([]);
  });

  test("leaves nothing to save once the owner turns new actions on by level", () => {
    const level = grantOf({ ...pending, newTools: "level" });
    const rebased = rebase(accepted, { grant: level, revision: "r2" }, accounts).draft;
    expect(payload(rebased).grant).toEqual(level);
    expect(payload(rebased).edit.accepted).toEqual([]);
  });

  test("keeps the action on for the picked account after the owner excepts it there while it stays unknown", () => {
    const rebased = after(accepted, denied);
    expect(seen(rebased, send)).toEqual(["on", "off", "off"]);
    expect(payload(rebased).grant).toEqual({ ...pending, known: [send.name] });
    expect(payload(rebased).edit.accepted).toEqual([{ resource: alex, names: [send.name] }]);
  });

  test("keeps the acceptance while the action stays unknown and open", () => {
    const other = grantOf({ ...pending, entries: [entry(alex, "readWrite"), entry(consulting, "read"), entry(sam, "readWrite")] });
    const rebased = rebase(accepted, { grant: other, revision: "r2" }, accounts).draft;
    expect(stateOf(rebased, accounts, send)).toEqual({ _tag: "on" });
    expect(payload(rebased).edit.accepted).toEqual([{ resource: alex, names: [send.name] }]);
  });

  test("names an action accepted on two accounts once", () => {
    const both = toggle(toggle(start(pending, "r1", [alex, sam]), alex, send, true), sam, send, true);
    const other = grantOf({ ...pending, entries: [entry(alex, "readWrite"), entry(consulting, "read"), entry(sam, "readWrite")] });
    const rebased = rebase(both, { grant: other, revision: "r2" }, accounts).draft;
    expect(payload(rebased).grant.known).toEqual([send.name]);
  });

  test("accepts the action again after the owner makes it known and then unknown", () => {
    const twice = after(after(accepted, othersOnly), pending, "r3");
    expect(seen(twice, send)).toEqual(["on", "off", "off"]);
    expect(payload(twice).edit.accepted).toEqual([{ resource: alex, names: [send.name] }]);
  });

  test("keeps a second turned-on action as an acceptance after the owner decides on the first", () => {
    const rebased = after(toggle(accepted, alex, people, true), othersOnly);
    expect([seen(rebased, send)[0], seen(rebased, people)[0]]).toEqual(["on", "on"]);
    expect(payload(rebased).edit.accepted).toEqual([{ resource: alex, names: [people.name] }]);
  });

  test("keeps a restored mix after the owner makes the action unknown again", () => {
    const mixed = { ...after(accepted, othersOnly), checked: [alex, sam] };
    const on = cycle(mixed, accounts, [send]);
    const off = cycle(on, accounts, [send]);
    const restored = cycle(off, accounts, [send]);
    expect([mixed, on, off, restored].map((draft) => stateOf(draft, accounts, send)._tag)).toEqual(["mixed", "on", "off", "mixed"]);
    expect(seen(after(restored, pending, "r3"), send)).toEqual(["on", "off", "off"]);
  });

  test("leaves nothing to save once the owner accepts the action for the picked account", () => {
    const rebased = after(accepted, grantOf({ ...pending, known: [send.name] }));
    expect(dirty(rebased)).toBe(false);
    expect(seen(rebased, send)).toEqual(["on", "on", "on"]);
  });

  const alexOnly = grantOf({ ...pending, known: [send.name], entries: [entry(alex, "readWrite"), entry(consulting, "readWrite", [send.name]), entry(sam, "readWrite", [send.name])] });
  const matched = after(toggle(accepted, alex, people, true), alexOnly);

  test.each([
    ["right away", matched, people],
    ["after a read of the same revision", reread(matched, alexOnly, "r2"), people],
    ["after another action replaces the second one", toggle(toggle(matched, alex, people, false), alex, inbox, true), inbox],
  ] as const)("leaves the action off when the owner accepts it, then makes it unknown with an exception, %s", (_, draft, second) => {
    const rebased = after(draft, denied, "r3");
    expect(seen(rebased, send)).toEqual(["new", "new", "new"]);
    expect(payload(rebased).grant).toEqual({ ...denied, known: [second.name] });
    expect(payload(rebased).edit.accepted).toEqual([{ resource: alex, names: [second.name] }]);
  });

  test("keeps the owner's exception once the user turns the action off again, also in a later Save", () => {
    const undone = toggle(after(accepted, denied), alex, send, false);
    expect(dirty(undone)).toBe(false);
    expect(payload(toggle(undone, alex, people, true)).grant).toEqual({ ...denied, known: [people.name] });
  });

  test.each([
    ["accepts it for another account", othersOnly],
    ["excepts it", denied],
  ] as const)("leaves nothing to save when the owner %s and then blocks the picked account", (_, grant) => {
    const blocked = withLevel(grant, alex, "none");
    const rebased = after(after(accepted, grant), blocked, "r3");
    expect(dirty(rebased)).toBe(false);
    expect(payload(rebased).grant).toEqual(blocked);
  });

  test.each(["none", "read"] as const)("leaves nothing to save when the owner's new level %s blocks the action", (level) => {
    const blocked = withLevel(pending, alex, level);
    const rebased = after(accepted, blocked);
    expect(dirty(rebased)).toBe(false);
    expect(saveNote(rebased, accounts, actions, label)).toBeNull();
    expect(payload(rebased).grant).toEqual(blocked);
  });

  test("leaves the action off when the user takes it back and the owner then makes it unknown", () => {
    const undone = toggle(after(accepted, othersOnly), alex, send, false);
    const rebased = after(undone, grantOf({ ...othersOnly, known: [] }), "r3");
    expect(seen(rebased, send)).toEqual(["new", "new", "new"]);
    expect(payload(rebased).edit.accepted).toEqual([]);
  });

  test("follows the owner's later acceptance of an action the user took back", () => {
    const undone = toggle(after(toggle(accepted, alex, people, true), othersOnly), alex, send, false);
    const rebased = after(undone, { ...othersOnly, entries: pending.entries }, "r3");
    expect(seen(rebased, send)).toEqual(["on", "on", "on"]);
  });
});

describe("turning on an unknown action that the owner excepted before the draft", () => {
  test("shows it on, notes one change and accepts it", () => {
    const grant = grantOf({ newTools: "off", entries: [entry(alex, "readWrite", [send.name]), entry(sam, "readWrite")] });
    const draft = toggle(start(grant, "r1", [alex]), alex, send, true);
    expect(stateOf(draft, accounts, send)).toEqual({ _tag: "on" });
    expect(saveNote(draft, accounts, actions, label)).toBe("1 change on Alex Morgan");
    expect(payload(draft).grant.entries).toEqual([entry(alex, "readWrite"), entry(sam, "readWrite")]);
    expect(payload(draft).edit.accepted).toEqual([{ resource: alex, names: [send.name] }]);
  });
});

describe("a turned-on action and the account's level", () => {
  const grant = grantOf({ newTools: "off", entries: [entry(alex, "readWrite"), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
  const pending = toggle(start(grant, "r1", [alex]), alex, people, true);

  test("sends only the level once the user blocks the account", () => {
    const blocked = setLevel(pending, alex, "none");
    expect(payload(blocked).grant).toEqual(withLevel(grant, alex, "none"));
    expect(payload(blocked).edit.accepted).toEqual([]);
  });

  test("comes back when the user blocks Reads and allows them again", () => {
    expect(seen(setSection(setSection(pending, "read", false), "read", true), people)).toEqual(["on", "off", "off"]);
  });

  test("stays off when the user allows Reads after the owner blocked the account", () => {
    const draft = after(toggle(pending, sam, inbox, true), withLevel(grant, alex, "none"));
    const raised = setSection(draft, "read", true);
    expect(seen(raised, people)).toEqual(["new", "new", "new"]);
    expect(payload(raised).grant).toEqual({ ...withLevel(grant, alex, "read"), known: [inbox.name] });
    expect(payload(raised).edit.accepted).toEqual([{ resource: sam, names: [inbox.name] }]);
  });

  test.each([
    ["without a read in between", (draft: Draft) => draft],
    ["with a read of the same revision in between", (draft: Draft) => reread(draft, draft.saved, draft.revision)],
  ] as const)("stays off when the user returns to the owner's No access and allows Reads again, %s", (_, between) => {
    const denied = grantOf({ ...grant, entries: [entry(alex, "none", [people.name]), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
    const blocked = setSection(after(setSection(pending, "write", false), denied), "read", false);
    expect(dirty(blocked)).toBe(false);
    const raised = setSection(between(blocked), "read", true);
    expect(seen(raised, people)).toEqual(["new", "new", "new"]);
    expect(payload(raised).grant).toEqual(grantOf({ ...denied, entries: [entry(alex, "read", [people.name]), entry(consulting, "readWrite"), entry(sam, "readWrite")] }));
    expect(seen(cycle(raised, accounts, [people]), people)).toEqual(["on", "off", "off"]);
  });

  test("keeps an action the user turned off when the owner blocks the account and the user allows Reads", () => {
    const known = grantOf({ ...grant, known: [inbox.name] });
    const draft = toggle(toggle(start(known, "r1", [alex]), alex, inbox, false), sam, people, true);
    const raised = setSection(after(draft, withLevel(known, alex, "none")), "read", true);
    expect(seen(raised, inbox)).toEqual(["off", "on", "on"]);
  });

  test("still saves an action the user turned off while the owner's new level blocks the account", () => {
    const known = grantOf({ ...grant, known: [inbox.name] });
    const blocked = withLevel(known, alex, "none");
    const rebased = after(toggle(start(known, "r1", [alex]), alex, inbox, false), blocked);
    expect(seen(rebased, inbox)).toEqual(["locked", "on", "on"]);
    expect(payload(rebased).grant).toEqual({ ...blocked, entries: [entry(alex, "none", [inbox.name]), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
  });

  test.each([
    ["Alex first", [alex, sam]],
    ["Sam first", [sam, alex]],
  ] as const)("stays on through one level edit that changes another account too, %s", (_, checked) => {
    const saved = grantOf({ ...grant, entries: [entry(alex, "none"), entry(consulting, "readWrite"), entry(sam, "read")] });
    const raised = toggle(setLevel(start(saved, "r1", [alex]), alex, "read"), alex, people, true);
    const blocked = setSection({ ...raised, checked }, "read", false);
    expect(seen(setSection({ ...blocked, checked: [alex] }, "read", true), people)).toEqual(["on", "off", "locked"]);
  });
});

describe("a refused Save on an account without an entry of its own", () => {
  const others = [entry(consulting, "readWrite"), entry(sam, "readWrite")];
  const named = grantOf({ selection: { kind: "namedAccounts" }, newTools: "off", entries: others });
  const samChanged = withLevel(named, sam, "read");
  const blockedDefault = grantOf({ ...named, selection: { kind: "allAccounts", defaultLevel: "none" } });
  const opened = (grant: Grant) => toggle(setLevel(start(grant, "r1", [alex]), alex, "read"), alex, people, true);

  test("keeps the access and the action the user gave it", () => {
    const rebased = after(opened(named), samChanged);
    expect(seen(rebased, people)).toEqual(["on", "off", "off"]);
    expect(saveNote(rebased, accounts, actions, label)).toBe("1 change on Alex Morgan");
    expect(payload(rebased).grant).toEqual({ ...samChanged, known: [people.name], entries: [...samChanged.entries, entry(alex, "read")] });
  });

  test("leaves nothing to save when the owner switched to named accounts", () => {
    const rebased = after(opened(blockedDefault), named);
    expect(dirty(rebased)).toBe(false);
    expect(payload(rebased).grant).toEqual(named);
  });
});

describe("a reread after an account with an unsaved edit was disconnected", () => {
  const others = [entry(consulting, "readWrite"), entry(sam, "readWrite")];
  const named = grantOf({ selection: { kind: "namedAccounts" }, newTools: "off", entries: others });
  const blockedDefault = grantOf({ ...named, selection: { kind: "allAccounts", defaultLevel: "none" } });
  const withEntry = grantOf({ ...named, entries: [entry(alex, "read"), ...others] });
  const edited = (grant: Grant) => toggle(setLevel(start(grant, "r1", [alex]), alex, "readWrite"), alex, people, true);

  test.each([
    ["all accounts", "an owner change", blockedDefault, withLevel(blockedDefault, sam, "read"), "r2"],
    ["all accounts", "no owner change", blockedDefault, blockedDefault, "r1"],
    ["named accounts", "an owner change", named, withLevel(named, sam, "read"), "r2"],
    ["named accounts", "no owner change", named, named, "r1"],
    ["an entry of its own", "an owner change", withEntry, withLevel(withEntry, sam, "read"), "r2"],
    ["an entry of its own", "no owner change", withEntry, withEntry, "r1"],
  ] as const)("leaves nothing to save with %s and %s", (_, __, saved, fresh, revision) => {
    const next = reread(edited(saved), fresh, revision, [consulting, sam]);
    expect(dirty(next)).toBe(false);
    expect(payload(next).grant).toEqual(fresh);
  });

  test("leaves nothing to save after an action was turned off there", () => {
    const grant = grantOf({});
    const next = reread(toggle(start(grant, "r1", [alex]), alex, send, false), grant, "r1", [consulting, sam]);
    expect(dirty(next)).toBe(false);
    expect(payload(next).grant).toEqual(grant);
  });

  test.each([
    ["no owner change", blockedDefault, "r1"],
    ["an owner change", withLevel(blockedDefault, consulting, "none"), "r2"],
  ] as const)("keeps the unsaved edits of an account that is still connected, with %s", (_, fresh, revision) => {
    const draft = toggle(setLevel(edited(blockedDefault), sam, "read"), sam, inbox, true);
    const next = reread(draft, fresh, revision, [consulting, sam]);
    expect(payload(next)).toEqual({ grant: { ...withLevel(fresh, sam, "read"), known: [inbox.name] }, expectedRevision: revision, edit: { accepted: [{ resource: sam, names: [inbox.name] }], removed: [] } });
  });
});

describe("a refused Save during the three-click cycle of a turned-on action", () => {
  test("restores the mixed row after another account changed", () => {
    const grant = grantOf({ newTools: "off", entries: [entry(alex, "readWrite"), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
    const mixed = { ...toggle(start(grant, "r1", [alex]), alex, send, true), checked: [alex, consulting] };
    const first = after(cycle(mixed, accounts, [send]), withLevel(grant, sam, "read"));
    expect(stateOf(first, accounts, send)).toEqual({ _tag: "on" });
    const third = cycle(cycle(first, accounts, [send]), accounts, [send]);
    expect(stateOf(third, accounts, send)).toEqual({ _tag: "mixed", on: [alex] });
  });
});
