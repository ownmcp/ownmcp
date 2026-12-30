import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

type Edit = (text: string, version: string) => string;

const replaced = (pattern: RegExp): Edit => (text, version) => text.replace(pattern, (_, before: string, after: string) => `${before}${version}${after}`);

const jsonVersion = replaced(/^( {2}"version": ")[^"]+(")/mu);
const tomlVersion = replaced(/^(version = ")[^"]+(")/mu);

const crates: Edit = (text, version) =>
  text
    .split("\n\n")
    .map((block) => (block.includes("[[package]]") && !block.includes("\nsource = ") ? tomlVersion(block, version) : block))
    .join("\n\n");

const workspaces = replaced(/^( {4}"apps\/(?:desktop|engine)": \{\n {6}"name": "[^"]+",\n {6}"version": ")[^"]+(")/gmu);

export const files: Readonly<Record<string, Edit>> = {
  "apps/desktop/src-tauri/tauri.conf.json": jsonVersion,
  "apps/desktop/package.json": jsonVersion,
  "apps/engine/package.json": jsonVersion,
  "apps/desktop/Cargo.toml": tomlVersion,
  "apps/engine/launcher/Cargo.toml": tomlVersion,
  "apps/desktop/Cargo.lock": crates,
  "apps/engine/launcher/Cargo.lock": crates,
  "bun.lock": workspaces,
};

export const writeVersion = (root: string, version: string) => {
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error(`VERSION is ${JSON.stringify(version)}, and a release needs x.y.z.`);
  for (const [file, edit] of Object.entries(files)) {
    const at = path.join(root, file);
    writeFileSync(at, edit(readFileSync(at, "utf8"), version));
  }
};

if (import.meta.main) writeVersion(process.cwd(), process.env.VERSION ?? "");
