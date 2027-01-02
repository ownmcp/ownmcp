import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { compareVersions, nameCheck, type Registry, type RegistryEntry, type SavedSignIn, signInCheck, withdrawnBy } from "@ownmcp.dev/format/registry";
import type { Held } from "./recipe-file.ts";

export type Offered = { readonly entry: RegistryEntry; readonly recipe: CompiledRecipe | undefined };

export type Installed = Held & { readonly recipe: CompiledRecipe | undefined };

export type Question = {
  readonly line: number;
  readonly installed: Installed | undefined;
  readonly offered: Offered | undefined;
  readonly withdrawn: Registry["withdrawn"];
  readonly accounts: ReadonlyArray<SavedSignIn>;
  readonly mayReplace: boolean;
};

export type Decision = {
  readonly installs?: "installed" | "offered";
  readonly needsNewerApp: boolean;
  readonly waits?: true;
  readonly ignored?: "older" | "other bytes";
};

const sameBytes = (one: RegistryEntry, other: RegistryEntry) => one.recipe === other.recipe && one.logo === other.logo && one.name === other.name && one.sameId.length === other.sameId.length && one.sameId.every((digest) => other.sameId.includes(digest));

export const decide = ({ line, installed, offered, withdrawn, accounts, mayReplace }: Question): Decision => {
  const candidate = offered === undefined || withdrawnBy({ withdrawn }, offered.entry) !== undefined ? undefined : offered;
  const recognizes = ({ entry, recipe }: Offered) => recipe !== undefined && accounts.every((saved) => signInCheck(recipe, entry.sameId, saved).length === 0);
  const former = installed === undefined || installed.line < line || withdrawnBy({ withdrawn }, installed.entry) !== undefined ? undefined : installed;
  if (former === undefined) {
    if (candidate === undefined) return { needsNewerApp: false };
    return recognizes(candidate) ? { installs: "offered", needsNewerApp: false } : { needsNewerApp: true };
  }
  const kept: Decision = { ...(former.withdrawn ? { installs: "installed" } : {}), needsNewerApp: former.recipe === undefined };
  if (candidate === undefined) return kept;
  const order = compareVersions(candidate.entry.version, former.entry.version);
  if (order < 0) return { ...kept, ignored: "older" };
  if (order === 0) return sameBytes(candidate.entry, former.entry) ? kept : { ...kept, ignored: "other bytes" };
  if (candidate.recipe === undefined) return { ...kept, needsNewerApp: true };
  const fits = accounts.length === 0 || (recognizes(candidate) && (former.recipe === undefined || nameCheck(former.recipe, candidate.recipe).length === 0));
  if (!fits) return { ...kept, needsNewerApp: true };
  return mayReplace || former.recipe === undefined ? { installs: "offered", needsNewerApp: false } : { ...kept, waits: true };
};
