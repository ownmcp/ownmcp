import type { Level } from "@ownmcp.dev/contracts/grant";
import type { CurrentTool } from "@ownmcp.dev/core/grant";
import { type Account, type Action, allows, type Draft, levelOf, setLevels, stateOf } from "./draft.ts";

type Effect = CurrentTool["effect"];

export type Group = { readonly name: string; readonly actions: ReadonlyArray<Action> };

export type Section = { readonly effect: Effect; readonly title: "Reads" | "Writes"; readonly groups: ReadonlyArray<Group> };

export type SectionLevel = "Allowed" | "Not allowed" | "Differs";

export type Collective = "checked" | "indeterminate" | "unchecked";

const other = "Other";

const groupsOf = (actions: ReadonlyArray<Action>): ReadonlyArray<Group> => {
  const names = [...new Set(actions.map((action) => action.group ?? other))].sort((left, right) => Number(left === other) - Number(right === other));
  return names.map((name) => ({ name, actions: actions.filter((action) => (action.group ?? other) === name) }));
};

export const sectionsOf = (actions: ReadonlyArray<Action>): ReadonlyArray<Section> => [
  { effect: "read", title: "Reads", groups: groupsOf(actions.filter((action) => action.effect === "read")) },
  { effect: "write", title: "Writes", groups: groupsOf(actions.filter((action) => action.effect === "write")) },
];

export const sectionLevel = (draft: Draft, effect: Effect): SectionLevel => {
  const allowed = draft.checked.map((account) => allows(levelOf(draft.grant, account), effect));
  if (allowed.every(Boolean)) return "Allowed";
  return allowed.some(Boolean) ? "Differs" : "Not allowed";
};

const nextLevel = (level: Level, effect: Effect, allowed: boolean): Level => {
  if (effect === "read") return allowed ? (level === "none" ? "read" : level) : "none";
  return allowed ? "readWrite" : level === "readWrite" ? "read" : level;
};

export const setSection = (draft: Draft, effect: Effect, allowed: boolean): Draft =>
  setLevels(
    draft,
    draft.checked.map((account) => [account, nextLevel(levelOf(draft.grant, account), effect, allowed)]),
  );

export const collectiveState = (draft: Draft, accounts: ReadonlyArray<Account>, actions: ReadonlyArray<Action>): Collective => {
  const states = actions.map((action) => stateOf(draft, accounts, action)._tag);
  if (states.length > 0 && states.every((state) => state === "on")) return "checked";
  return states.some((state) => state === "on" || state === "mixed") ? "indeterminate" : "unchecked";
};
