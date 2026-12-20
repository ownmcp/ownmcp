import { describe, expect, test } from "bun:test";
import { cycle, levelOf, mixedReason, payload, rebase, saveNote, setLevel, setNewAccounts, start, stateOf, toggle } from "./draft.ts";
import { accounts, actions, alex, apply, consulting, entry, grantOf, inbox, label, people, sam, send } from "./fixture.ts";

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
    expect(toggle(toggle(draft, alex, send, false), alex, send, true).grant).toEqual(grant);
    expect(cycle(cycle(draft, accounts, [send]), accounts, [send]).grant).toEqual(grant);
    expect(setLevel(setLevel(draft, alex, "read"), alex, "readWrite").grant).toEqual(grant);
  });

  test("keeps the saved order of an account's exceptions", () => {
    const grant = grantOf({ entries: [entry(alex, "readWrite", [send.name, inbox.name])] });
    const draft = start(grant, "r1", [alex]);
    expect(toggle(toggle(draft, alex, send, true), alex, send, false).grant).toEqual(grant);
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
    expect(accepted.grant.known).toContain(send.name);
    expect(payload(accepted).edit.accepted).toEqual([{ resource: alex, names: [send.name] }]);
    expect(stateOf({ ...accepted, checked: [consulting] }, accounts, send)).toEqual({ _tag: "off" });
    expect(stateOf({ ...accepted, checked: [sam] }, accounts, send)).toEqual({ _tag: "off" });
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
    expect(rebased.draft.grant.entries).toEqual([entry(alex, "readWrite", [send.name]), entry(consulting, "read")]);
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
    expect(rebased.draft.grant.entries).toEqual([entry(consulting, "readWrite")]);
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

describe("a refused Save after the owner made a pending action known", () => {
  test("keeps the action on for the account that accepted it and saves it as a level edit", () => {
    const grant = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite"), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
    const draft = toggle(start(grant, "r1", [alex]), alex, send, true);
    const fresh = grantOf({ newTools: "off", known: [send.name], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite"), entry(sam, "readWrite", [send.name])] });
    const rebased = rebase(draft, { grant: fresh, revision: "r2" }, accounts).draft;
    expect(stateOf(rebased, accounts, send)).toEqual({ _tag: "on" });
    expect(payload(rebased).grant.entries).toEqual([entry(alex, "readWrite"), entry(consulting, "readWrite"), entry(sam, "readWrite", [send.name])]);
    expect(payload(rebased).edit.accepted).toEqual([]);
  });

  test("keeps the acceptance when a second refusal makes the action unknown again", () => {
    const grant = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite"), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
    const draft = toggle(start(grant, "r1", [alex]), alex, send, true);
    const known = grantOf({ newTools: "off", known: [send.name], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite"), entry(sam, "readWrite", [send.name])] });
    const once = rebase(draft, { grant: known, revision: "r2" }, accounts).draft;
    const unknown = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite"), entry(sam, "readWrite", [send.name])] });
    const twice = rebase(once, { grant: unknown, revision: "r3" }, accounts).draft;
    expect(stateOf(twice, accounts, send)).toEqual({ _tag: "on" });
    expect(payload(twice).edit.accepted).toEqual([{ resource: alex, names: [send.name] }]);
  });

  test("keeps the acceptance through a three-click cycle and a second refusal", () => {
    const grant = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite"), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
    const draft = toggle(start(grant, "r1", [alex]), alex, send, true);
    const known = grantOf({ newTools: "off", known: [send.name], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite"), entry(sam, "readWrite", [send.name])] });
    const once = { ...rebase(draft, { grant: known, revision: "r2" }, accounts).draft, checked: [alex, sam] };
    const cycled = cycle(cycle(cycle(once, accounts, [send]), accounts, [send]), accounts, [send]);
    expect(stateOf(cycled, accounts, send)).toEqual({ _tag: "mixed", on: [alex] });
    const unknown = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite"), entry(sam, "readWrite", [send.name])] });
    const twice = rebase(cycled, { grant: unknown, revision: "r3" }, accounts).draft;
    expect(stateOf(twice, accounts, send)).toEqual({ _tag: "mixed", on: [alex] });
    expect(payload(twice).edit.accepted).toEqual([{ resource: alex, names: [send.name] }]);
  });

  test("clears an exception the owner set on an action the account accepted", () => {
    const grant = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite"), entry(consulting, "readWrite")] });
    const draft = toggle(start(grant, "r1", [alex]), alex, send, true);
    const unknown = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite")] });
    const rebased = rebase(draft, { grant: unknown, revision: "r2" }, accounts).draft;
    expect(stateOf(rebased, accounts, send)).toEqual({ _tag: "on" });
    expect(payload(rebased).grant.entries).toEqual([entry(alex, "readWrite"), entry(consulting, "readWrite")]);
    expect(payload(rebased).edit.accepted).toEqual([{ resource: alex, names: [send.name] }]);
  });

  test("keeps an exception the owner added on a known action after the account accepted it", () => {
    const grant = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite"), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
    const draft = toggle(start(grant, "r1", [alex]), alex, send, true);
    const known = grantOf({ newTools: "off", known: [send.name], entries: [entry(alex, "readWrite"), entry(consulting, "readWrite", [send.name]), entry(sam, "readWrite", [send.name])] });
    const once = rebase(draft, { grant: known, revision: "r2" }, accounts).draft;
    const denied = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite", [send.name]), entry(sam, "readWrite", [send.name])] });
    const twice = rebase(once, { grant: denied, revision: "r3" }, accounts).draft;
    expect(payload(twice).grant.entries).toEqual(denied.entries);
  });

  test("records no acceptance when a cycle restores an action the saved grant already allowed", () => {
    const grant = grantOf({ newTools: "off", known: [send.name], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
    const cycled = cycle(cycle(cycle(start(grant, "r1", [alex, sam]), accounts, [send]), accounts, [send]), accounts, [send]);
    const denied = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite", [send.name]), entry(sam, "readWrite", [send.name])] });
    const rebased = rebase(cycled, { grant: denied, revision: "r2" }, accounts).draft;
    expect(payload(rebased).grant.entries).toEqual(denied.entries);
    expect(payload(rebased).edit.accepted).toEqual([]);
  });

  test("drops the acceptance when the user turns the now known action off again", () => {
    const grant = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite"), entry(consulting, "readWrite"), entry(sam, "readWrite")] });
    const draft = toggle(start(grant, "r1", [alex]), alex, send, true);
    const known = grantOf({ newTools: "off", known: [send.name], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite"), entry(sam, "readWrite", [send.name])] });
    const off = toggle(rebase(draft, { grant: known, revision: "r2" }, accounts).draft, alex, send, false);
    expect(off.grant).toEqual(known);
    const unknown = grantOf({ newTools: "off", known: [], entries: [entry(alex, "readWrite", [send.name]), entry(consulting, "readWrite"), entry(sam, "readWrite", [send.name])] });
    const again = rebase(off, { grant: unknown, revision: "r3" }, accounts).draft;
    expect(stateOf(again, accounts, send)).toEqual({ _tag: "new" });
    expect(payload(again).edit.accepted).toEqual([]);
  });
});
