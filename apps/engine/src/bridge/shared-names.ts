import { publicSuffixList } from "./public-suffix-list.ts";

export const rulesOf = (list: string) => list.split("\n").flatMap((line) => (line.startsWith("//") ? [] : (/^\S+/u.exec(line) ?? [])));

const hostOf = (name: string) => new URL(`https://${name}`).hostname;

const parentOf = (name: string) => name.slice(name.indexOf(".") + 1);

const withParents = (name: string): readonly string[] => (name.includes(".") ? [name, ...withParents(parentOf(name))] : [name]);

const namesOf = (rules: readonly string[]) => {
  const shared = new Set<string>();
  const sharedBelow = new Set<string>();
  const free = new Set<string>();
  for (const rule of rules) {
    const name = hostOf(rule.replace(/^(?:\*\.|!)/u, ""));
    if (rule.startsWith("!")) free.add(name);
    else for (const each of withParents(name)) shared.add(each);
    if (rule.startsWith("*.")) sharedBelow.add(name);
  }
  return { shared, sharedBelow, free };
};

const familyIn = /^[a-z]+:\/\/\*\.([^:/]+)/u;

let names: ReturnType<typeof namesOf> | undefined;

export const isShared = (name: string) => {
  names ??= namesOf(rulesOf(publicSuffixList));
  return !names.free.has(name) && (names.shared.has(name) || names.sharedBelow.has(parentOf(name)));
};

export const hasSharedName = (destinations: readonly string[]) => destinations.flatMap((destination) => familyIn.exec(destination)?.[1] ?? []).some(isShared);
