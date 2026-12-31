import path from "node:path";
import { $ } from "bun";
import { isObject } from "../../scripts/github.ts";

export const storesFile = "release/stores.json";

export type Stores = Readonly<Record<string, readonly string[]>>;
export type StoresOf = (version: string) => Promise<Stores>;

const numberOf = (migration: string) => Number(/^(\d+)_./u.exec(migration)?.[1]);

const storesIn = (text: string, from: string): Stores => {
  const stores: unknown = JSON.parse(text);
  if (!isObject(stores) || Object.keys(stores).length === 0) throw new Error(`${from} holds no stores.`);
  return Object.fromEntries(
    Object.entries(stores).map(([store, names]) => {
      if (!Array.isArray(names) || !names.every((name) => typeof name === "string" && Number.isInteger(numberOf(name)))) throw new Error(`${from} has no list of migrations for ${store}.`);
      return [store, names.toSorted((one, other) => numberOf(one) - numberOf(other))];
    }),
  );
};

export const storesHere = async (checkout: string) => storesIn(await Bun.file(path.join(checkout, storesFile)).text(), storesFile);

export const storesAt = (checkout: string): StoresOf => async (version) => {
  const { exitCode, stdout } = await $`git show ${`refs/tags/v${version}:${storesFile}`}`.cwd(checkout).quiet().nothrow();
  if (exitCode !== 0) throw new Error(`The tag v${version} has no ${storesFile}.`);
  return storesIn(stdout.toString(), `${storesFile} of v${version}`);
};

export const problemsOf = (stores: Stores, version: string, released: Stores): readonly string[] =>
  Object.entries(released).flatMap(([store, names]) => {
    const known = stores[store] ?? [];
    const at = names.findIndex((name, index) => known[index] !== name);
    return at === -1 ? [] : [`The store ${store} of ${version} has the migration ${names[at]} at place ${at + 1}, and this commit has ${known[at] ?? "none"} there.`];
  });
