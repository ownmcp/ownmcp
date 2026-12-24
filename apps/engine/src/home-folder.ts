import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type System, system } from "./system.ts";
import { shortPathOf } from "./windows/short-path.ts";

const quoted: { readonly [character: string]: string } = { "'": String.raw`'(?:\\'')?`, '"': String.raw`\\*"`, "\\": String.raw`'?\\+'?` };

const named = String.raw`\p{L}\p{M}\p{N}_~$@+\-`;

const separators = { posix: "/+", win32: String.raw`[\\/]+` };

const patternOf = (on: System, folder: string) => {
  const flavour = on === "win32" ? "win32" : "posix";
  const { root } = path[flavour].parse(folder);
  const names = (text: string) => text.split(new RegExp(separators[flavour])).filter((name) => name !== "");
  if (!path[flavour].isAbsolute(folder) || names(folder.slice(root.length)).length === 0) return [];
  const spelled = names(folder).map((name) => Array.from(name, (character) => quoted[character] ?? RegExp.escape(character)).join(""));
  return [`${/^[\\/]/.test(root) ? separators[flavour] : ""}${spelled.join(separators[flavour])}`];
};

export const withoutHome = (on: System, folders: ReadonlyArray<string>) => {
  const patterns = folders.toSorted((left, right) => right.length - left.length).flatMap((folder) => patternOf(on, folder));
  if (patterns.length === 0) return (line: string) => line;
  const home = new RegExp(String.raw`(?<![.${named}])(?:${patterns.join("|")})(?![${named}]|\.[${named}])`, on === "win32" ? "giu" : "gu");
  return (line: string) => line.replace(home, "~");
};

const readable = (read: () => string) => {
  try {
    return [read()];
  } catch {
    return [];
  }
};

export const homeFolders = () =>
  readable(os.homedir).flatMap((home) => [home, ...readable(() => realpathSync(home)), ...(system === "win32" ? readable(() => shortPathOf(home)) : [])]);
