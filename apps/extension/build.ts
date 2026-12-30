import { cp, rm } from "node:fs/promises";
import path from "node:path";

const root = import.meta.dir;

export const extensionFolder = path.join(root, "dist");

const bundles = [
  { entry: "worker.ts", folder: ".", format: "iife" },
  { entry: "popup/popup.ts", folder: "popup", format: "esm" },
] as const;

const copies = [
  { from: "manifest.json", to: "manifest.json" },
  { from: "src/popup/popup.html", to: "popup/popup.html" },
] as const;

export const buildExtension = async (folder = extensionFolder) => {
  await rm(folder, { recursive: true, force: true });
  for (const { entry, folder: inside, format } of bundles) {
    await Bun.build({ entrypoints: [path.join(root, "src", entry)], outdir: path.join(folder, inside), target: "browser", format, minify: true });
  }
  for (const { from, to } of copies) await cp(path.join(root, from), path.join(folder, to));
  return folder;
};

if (import.meta.main) console.log(await buildExtension());
