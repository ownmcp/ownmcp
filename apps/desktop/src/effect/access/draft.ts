import { type Entry, Grant, type GrantSave, type Level } from "@ownmcp.dev/contracts/grant";
import { checkGrant, type CurrentTool, grants, type Resource } from "@ownmcp.dev/core/grant";
import { Result, Schema } from "effect";

export type Account = Extract<Resource, { readonly kind: "account" }>;

export type Action = CurrentTool & { readonly label: string; readonly group?: string | undefined };

type Choice = { readonly on: boolean; readonly effect: CurrentTool["effect"] };

type Masks = ReadonlyMap<string, ReadonlySet<string>>;

export type Draft = {
  readonly saved: Grant;
  readonly revision: string;
  readonly grant: Grant;
  readonly checked: ReadonlyArray<Account>;
  readonly choices: ReadonlyMap<string, ReadonlyMap<string, Choice>>;
  readonly cycles: ReadonlyMap<string, Masks>;
};

export type Lock = "Writes not allowed" | "Reads not allowed";

export type RowState =
  | { readonly _tag: "on" }
  | { readonly _tag: "off" }
  | { readonly _tag: "new" }
  | { readonly _tag: "mixed"; readonly on: ReadonlyArray<Account> }
  | { readonly _tag: "locked"; readonly reason: Lock };

export type Name = (account: Account) => string;

export const keyOf = (account: Account) => `${account.integration}/${account.account}`;

const entryKey = (entry: Entry) => `${entry.kind}/${entry.integration}/${entry.kind === "account" ? entry.account : entry.connection}`;

const accountKey = (account: Account) => `account/${account.integration}/${account.account}`;

const entryOf = (grant: Grant, account: Account) => grant.entries.find((entry) => entryKey(entry) === accountKey(account));

export const levelOf = (grant: Grant, account: Account): Level =>
  entryOf(grant, account)?.level ?? (grant.selection.kind === "allAccounts" ? grant.selection.defaultLevel : "none");

export const allows = (level: Level, effect: CurrentTool["effect"]) => grants(level, "execute", effect);

const without = <A>(items: ReadonlyArray<A>, drop: ReadonlyArray<A>) => items.filter((item) => !drop.includes(item));

const union = <A>(items: ReadonlyArray<A>, add: ReadonlyArray<A>) => [...items, ...new Set(add.filter((item) => !items.includes(item)))];

const upsert = (grant: Grant, account: Account, change: (entry: Entry) => Entry): Grant => {
  const current = entryOf(grant, account) ?? { kind: "account" as const, account: account.account, integration: account.integration, level: levelOf(grant, account), exceptions: [] };
  const next = change(current);
  return entryOf(grant, account) === undefined
    ? { ...grant, entries: [...grant.entries, next] }
    : { ...grant, entries: grant.entries.map((entry) => (entryKey(entry) === accountKey(account) ? next : entry)) };
};

export const start = (saved: Grant, revision: string, checked: ReadonlyArray<Account>): Draft => ({ saved, revision, grant: saved, checked, choices: new Map(), cycles: new Map() });

const isUnknown = (grant: Grant, name: string) => grant.newTools === "off" && !grant.known.includes(name);

const isGiven = (grant: Grant, account: Account, name: string) => !isUnknown(grant, name) && !(entryOf(grant, account)?.exceptions ?? []).includes(name);

const chosenOn = (draft: Draft, account: Account) => {
  const level = levelOf(draft.grant, account);
  const choices = [...(draft.choices.get(keyOf(account)) ?? [])];
  return {
    on: choices.filter(([, { on, effect }]) => on && allows(level, effect)).map(([name]) => name),
    off: choices.filter(([name, { on }]) => !on && !isUnknown(draft.saved, name)).map(([name]) => name),
  };
};

const acceptedOf = (draft: Draft) =>
  [...draft.choices.keys()].flatMap((key) => {
    const resource = accountFromKey(key);
    const names = chosenOn(draft, resource).on.filter((name) => isUnknown(draft.saved, name));
    return names.length === 0 ? [] : [{ resource, names }];
  });

const applied = (draft: Draft): Grant => {
  const grant = [...draft.choices.keys()].map(accountFromKey).reduce((current, account) => {
    const { on, off } = chosenOn(draft, account);
    const takesEffect = entryOf(current, account) === undefined ? off.length > 0 && current.selection.kind === "allAccounts" : on.length + off.length > 0;
    return takesEffect ? upsert(current, account, (entry) => ({ ...entry, exceptions: union(without(entry.exceptions, on), off) })) : current;
  }, draft.grant);
  return { ...grant, known: union(grant.known, acceptedOf(draft).flatMap(({ names }) => names)) };
};

const sameGrant = Schema.toEquivalence(Grant);

export const dirty = (draft: Draft) => !sameGrant(applied(draft), draft.saved);

export const shown = (draft: Draft, accounts: ReadonlyArray<Account>): Grant => {
  const request = applied(draft);
  const pending = without(request.known, draft.saved.known);
  return accounts.reduce((grant, account) => {
    const names = without(pending, chosenOn(draft, account).on);
    return names.length === 0 ? grant : upsert(grant, account, (entry) => ({ ...entry, exceptions: union(entry.exceptions, names) }));
  }, request);
};

const isOn = (grant: Grant, accounts: ReadonlyArray<Account>, action: Action, account: Account) =>
  Result.isSuccess(checkGrant(grant, accounts, [action], { tool: action.name, account: account.account }));

export const lockOf = (action: Action): Lock => (action.effect === "write" ? "Writes not allowed" : "Reads not allowed");

export const mixedReason = (on: ReadonlyArray<Account>, checked: ReadonlyArray<Account>, name: Name) => {
  const [only] = on;
  return on.length === 1 && only !== undefined ? `On for ${name(only)} only` : `On for ${on.length} of ${checked.length} accounts`;
};

export const stateOf = (draft: Draft, accounts: ReadonlyArray<Account>, action: Action): RowState => {
  const grant = shown(draft, accounts);
  if (draft.checked.some((account) => !allows(levelOf(grant, account), action.effect))) return { _tag: "locked", reason: lockOf(action) };
  const on = draft.checked.filter((account) => isOn(grant, accounts, action, account));
  if (on.length === draft.checked.length && on.length > 0) return { _tag: "on" };
  if (on.length > 0) return { _tag: "mixed", on };
  return isUnknown(grant, action.name) ? { _tag: "new" } : { _tag: "off" };
};

export const isNew = (draft: Draft, accounts: ReadonlyArray<Account>, action: Action) => {
  const grant = shown(draft, accounts);
  return isUnknown(draft.saved, action.name) || draft.checked.some((account) => isOn(grant, accounts, action, account) && !isOn(draft.saved, accounts, action, account));
};

export const rows = (draft: Draft, accounts: ReadonlyArray<Account>, actions: ReadonlyArray<Action>) => actions.map((action) => ({ action, state: stateOf(draft, accounts, action) }));

const setOn = (draft: Draft, account: Account, action: Action, on: boolean): Draft => {
  const names = new Map(draft.choices.get(keyOf(account)));
  if (isGiven(draft.saved, account, action.name) === on) names.delete(action.name);
  else names.set(action.name, { on, effect: action.effect });
  return { ...draft, choices: new Map(draft.choices).set(keyOf(account), names) };
};

const masksOf = (draft: Draft, accounts: ReadonlyArray<Account>, actions: ReadonlyArray<Action>): Masks => {
  const grant = shown(draft, accounts);
  return new Map(actions.map((action) => [action.name, new Set(draft.checked.filter((account) => isOn(grant, accounts, action, account)).map(keyOf))]));
};

const applyMasks = (draft: Draft, actions: ReadonlyArray<Action>, masks: (action: Action, account: Account) => boolean) =>
  actions.reduce((next, action) => draft.checked.reduce((inner, account) => setOn(inner, account, action, masks(action, account)), next), draft);

const closed = (draft: Draft): Draft => (dirty(draft) ? draft : { ...draft, choices: new Map() });

const settled = (draft: Draft): Draft =>
  closed(
    JSON.stringify(draft.grant.selection) === JSON.stringify(draft.saved.selection)
      ? { ...draft, grant: { ...draft.grant, entries: draft.grant.entries.filter((entry) => !materialized(draft, entry)) } }
      : draft,
  );

export const toggle = (draft: Draft, account: Account, action: Action, on: boolean): Draft => settled(setOn(draft, account, action, on));

export const cycle = (draft: Draft, accounts: ReadonlyArray<Account>, actions: ReadonlyArray<Action>): Draft => {
  if (actions.some((action) => stateOf(draft, accounts, action)._tag === "locked")) return draft;
  const key = actions.map((action) => action.name).join("\n");
  const masks = masksOf(draft, accounts, actions);
  const on = [...masks.values()].reduce((count, set) => count + set.size, 0);
  const allOn = on === actions.length * draft.checked.length;
  const stored = draft.cycles.get(key);
  const cycles = new Map(draft.cycles);
  if (stored !== undefined && on === 0) {
    cycles.delete(key);
    return settled({ ...applyMasks(draft, actions, (action, account) => stored.get(action.name)?.has(keyOf(account)) === true), cycles });
  }
  if (allOn) return settled(applyMasks(draft, actions, () => false));
  if (on > 0) cycles.set(key, masks);
  else cycles.delete(key);
  return settled({ ...applyMasks(draft, actions, () => true), cycles });
};

export const setLevels = (draft: Draft, levels: ReadonlyArray<readonly [Account, Level]>): Draft =>
  settled({ ...draft, grant: levels.reduce((grant, [account, level]) => upsert(grant, account, (entry) => ({ ...entry, level })), draft.grant) });

export const materialize = (draft: Draft, accounts: ReadonlyArray<Account>): Draft => ({
  ...draft,
  grant: accounts.reduce((grant, account) => (entryOf(grant, account) === undefined ? upsert(grant, account, (entry) => entry) : grant), draft.grant),
});

const materialized = (draft: Draft, entry: Entry) =>
  entry.kind === "account" &&
  !draft.saved.entries.some((saved) => entryKey(saved) === entryKey(entry)) &&
  entry.level === levelOf(draft.saved, accountFromKey(`${entry.integration}/${entry.account}`));

export const setNewAccounts = (draft: Draft, accounts: ReadonlyArray<Account>, level: Level): Draft => {
  const selection: Grant["selection"] = level === "none" ? { kind: "namedAccounts" } : { kind: "allAccounts", defaultLevel: level };
  if (JSON.stringify(selection) === JSON.stringify(draft.saved.selection)) return settled({ ...draft, grant: { ...draft.grant, selection: draft.saved.selection } });
  const next = materialize(draft, accounts);
  return { ...next, grant: { ...next.grant, selection } };
};

export const levelWord: Record<Level, string> = { none: "No access", read: "Read only", readWrite: "Read and write" };

export const levelLine = (draft: Draft, name: Name): string | null => {
  const levels = draft.checked.map((account) => [account, levelOf(draft.grant, account)] as const);
  const distinct = (["readWrite", "read", "none"] as const).filter((level) => levels.some(([, held]) => held === level));
  if (distinct.length < 2) return null;
  if (levels.length === 2) return `${levels.map(([account, level]) => `${name(account)} has ${levelWord[level]}`).join(", ")}.`;
  const counts = distinct.map((level, index) => {
    const count = levels.filter(([, held]) => held === level).length;
    const noun = index === 0 ? (count === 1 ? " account" : " accounts") : "";
    return `${count}${noun} ${count === 1 ? "has" : "have"} ${levelWord[level]}`;
  });
  return `Levels differ: ${counts.join(", ")}.`;
};

export const payload = (draft: Draft): GrantSave => ({ grant: applied(draft), expectedRevision: draft.revision, edit: { accepted: acceptedOf(draft), removed: [] } });

const accountFromKey = (key: string): Account => {
  const [integration = "", ...rest] = key.split("/");
  return { kind: "account", integration, account: rest.join("/") };
};

type LevelEdit = { readonly key: string; readonly entry: Entry; readonly saved: boolean };

const editsOf = (draft: Draft): ReadonlyArray<LevelEdit> =>
  draft.grant.entries.flatMap((entry) => {
    const key = entryKey(entry);
    const before = draft.saved.entries.find((candidate) => entryKey(candidate) === key);
    const beforeLevel = before?.level ?? (entry.kind === "account" ? levelOf(draft.saved, accountFromKey(`${entry.integration}/${entry.account}`)) : "none");
    return entry.level === beforeLevel ? [] : [{ key, entry, saved: before !== undefined }];
  });

const sameEntry = (left: Entry | undefined, right: Entry | undefined) =>
  left?.level === right?.level && [...(left?.exceptions ?? [])].sort().join("\n") === [...(right?.exceptions ?? [])].sort().join("\n");

export const withoutGone = (draft: Draft, accounts: ReadonlyArray<Account>): Draft => {
  const enrolled = new Set(accounts.map(keyOf));
  const entries = draft.grant.entries.flatMap((entry) =>
    entry.kind !== "account" || enrolled.has(`${entry.integration}/${entry.account}`) ? [entry] : draft.saved.entries.filter((saved) => entryKey(saved) === entryKey(entry)),
  );
  return { ...draft, grant: { ...draft.grant, entries }, choices: new Map([...draft.choices].filter(([key]) => enrolled.has(key))) };
};

export const rebase = (draft: Draft, fresh: { readonly grant: Grant; readonly revision: string }, accounts: ReadonlyArray<Account>) => {
  const base = start(fresh.grant, fresh.revision, draft.checked);
  const selectionChanged = JSON.stringify(draft.grant.selection) !== JSON.stringify(draft.saved.selection);
  const switching = selectionChanged && JSON.stringify(draft.grant.selection) !== JSON.stringify(fresh.grant.selection);
  const prepared = switching ? materialize(base, accounts) : base;
  const addsEntries = prepared.grant.selection.kind === "allAccounts" || draft.saved.selection.kind === "namedAccounts";
  const entries = editsOf(draft).reduce<ReadonlyArray<Entry>>((current, edit) => {
    const found = current.find((entry) => entryKey(entry) === edit.key);
    if (found === undefined) return !edit.saved && addsEntries ? [...current, edit.entry] : current;
    return current.map((entry) => (entryKey(entry) === edit.key ? { ...found, level: edit.entry.level } : entry));
  }, prepared.grant.entries);
  const grant: Grant = { ...prepared.grant, entries, selection: selectionChanged ? draft.grant.selection : prepared.grant.selection };
  const stays = (account: Account, name: string, { on, effect }: Choice) =>
    isGiven(fresh.grant, account, name) !== on && (!on || [fresh.grant, grant].some((held) => allows(levelOf(held, account), effect)));
  const choices = new Map(accounts.map((account) => [keyOf(account), new Map([...(draft.choices.get(keyOf(account)) ?? [])].filter(([name, choice]) => stays(account, name, choice)))]));
  const shifted = fresh.grant.newTools === "off" ? [...without(fresh.grant.known, draft.saved.known), ...without(draft.saved.known, fresh.grant.known)] : [];
  const switched = draft.saved.newTools !== fresh.grant.newTools;
  const reached = (account: Account) =>
    levelOf(fresh.grant, account) !== "none" && (switched || shifted.some((name) => !(entryOf(fresh.grant, account)?.exceptions ?? []).includes(name)));
  const changed = accounts.filter((account) => levelOf(draft.saved, account) !== levelOf(fresh.grant, account) || !sameEntry(entryOf(draft.saved, account), entryOf(fresh.grant, account)) || reached(account));
  const sameNames = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) => [...new Set(left)].sort().join("\n") === [...new Set(right)].sort().join("\n");
  const samePolicy = fresh.grant.newTools === draft.saved.newTools && sameNames(fresh.grant.known, draft.saved.known) && JSON.stringify(fresh.grant.selection) === JSON.stringify(draft.saved.selection);
  const checkedChanged = draft.checked.some((held) => levelOf(draft.saved, held) !== levelOf(fresh.grant, held) || !sameEntry(entryOf(draft.saved, held), entryOf(fresh.grant, held)));
  const cycles = samePolicy && !checkedChanged ? draft.cycles : prepared.cycles;
  return { draft: closed({ ...prepared, grant, choices, cycles }), changed: changed.map(keyOf) };
};

export const changesOn = (draft: Draft, accounts: ReadonlyArray<Account>, actions: ReadonlyArray<Action>, account: Account) => {
  const before = draft.saved;
  const after = shown(draft, accounts);
  const from = levelOf(before, account);
  const to = levelOf(after, account);
  const flipped = actions.filter((action) => allows(from, action.effect) && allows(to, action.effect) && isOn(before, accounts, action, account) !== isOn(after, accounts, action, account));
  return (from === to ? 0 : 1) + flipped.length;
};

export const saveNote = (draft: Draft, accounts: ReadonlyArray<Account>, actions: ReadonlyArray<Action>, name: Name): string | null => {
  const changes = accounts.map((account) => [account, changesOn(draft, accounts, actions, account)] as const).filter(([, count]) => count > 0);
  const total = changes.reduce((sum, [, count]) => sum + count, 0);
  const [first] = changes;
  if (first === undefined) return null;
  const noun = total === 1 ? "change" : "changes";
  return changes.length === 1 ? `${total} ${noun} on ${name(first[0])}` : `${total} ${noun} on ${changes.length} accounts`;
};
