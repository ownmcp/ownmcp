import { realpathSync } from "node:fs";
import Module, { isBuiltin } from "node:module";
import path from "node:path";
import { replacedByBun } from "./replaced.ts";

type Requirer = { readonly filename?: string | null } | null | undefined;
type Resolve = (this: unknown, name: string, requirer: Requirer, ...rest: readonly unknown[]) => string;

const replaced: ReadonlySet<string> = new Set(replacedByBun);
const loadable: ReadonlySet<string> = new Set([".js", ".cjs", ".mjs", ".json"]);

const packageOf = (name: string) => name.split("/", name.startsWith("@") ? 2 : 1).join("/");

const absent = (name: string) => Object.assign(new Error(`Cannot find module '${name}'`), { code: "MODULE_NOT_FOUND" });

const real = (file: string) => {
  try {
    return realpathSync.native(file);
  } catch {
    return file;
  }
};

const isWithin = (root: string, file: string) => {
  const inside = path.relative(root, file);
  return inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside);
};

const foldersUpTo = (root: string, folder: string): readonly string[] => (folder === root ? [root] : [folder, ...foldersUpTo(root, path.dirname(folder))]);

export const resolveInside = (tree: string, placements: readonly string[]) => {
  const root = real(tree);
  const placed = new Set(placements.map((placement) => path.join(root, placement)));
  const loader = Module as unknown as { _resolveFilename: Resolve };
  const resolve = loader._resolveFilename;

  const placementOf = (name: string, requirer: Requirer) => {
    const file = real(requirer?.filename ?? root);
    const from = file !== root && isWithin(root, file) ? path.dirname(file) : root;
    return foldersUpTo(root, from)
      .map((folder) => path.join(folder, "node_modules", packageOf(name)))
      .find((folder) => placed.has(folder));
  };

  loader._resolveFilename = function (name, requirer, ...rest) {
    const placement = replaced.has(name) ? placementOf(name, requirer) : undefined;
    if (replaced.has(name) && placement === undefined) throw absent(name);
    const found = resolve.call(this, placement === undefined ? name : path.join(placement, name.slice(packageOf(name).length)), requirer, ...rest);
    if (isBuiltin(found) || (placed.size > 0 && path.isAbsolute(found) && isWithin(root, real(found)) && loadable.has(path.extname(found)))) return found;
    throw absent(name);
  };
};
