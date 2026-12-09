import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { guide } from "../../apps/engine/src/repair.ts";
import { isTarget, rustTargets, version } from "../../apps/engine/src/version.ts";

export const repairText = (target: string, release = version) => {
  if (!isTarget(target)) throw new Error(`${JSON.stringify(target)} is no release target.`);
  return `${guide(target, release).join("\n")}\n`;
};

export const writeRepair = (file: string, target: string) => {
  const text = repairText(target);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return text;
};

if (import.meta.main) {
  const [file, target = rustTargets[process.env.TAURI_ENV_TARGET_TRIPLE ?? ""] ?? ""] = process.argv.slice(2);
  try {
    if (file === undefined) throw new Error("Usage: bun scripts/release/repair.ts <repair.txt> [target]");
    writeRepair(file, target);
    console.log(`${file}: repair text of OwnMCP ${version} for ${target}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
