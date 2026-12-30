import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { originNamed, registrationFile } from "../../apps/engine/src/companion-origin.ts";
import { registration } from "../../apps/engine/src/companion-registration.ts";
import type { Target } from "../../apps/engine/src/version.ts";

const hosts: Partial<Record<Target, string>> = { "windows-x86_64": "ownmcp-native-host.exe", "linux-x86_64": "/usr/bin/ownmcp-native-host" };

export const writeRegistrations = (folder: string, origin: string | undefined) => {
  rmSync(folder, { recursive: true, force: true });
  if (origin === undefined) return [];
  return Object.entries(hosts).map(([target, host]) => {
    const file = path.join(folder, target, registrationFile);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, registration(host, origin));
    return file;
  });
};

if (import.meta.main) {
  const [folder] = process.argv.slice(2);
  try {
    if (folder === undefined) throw new Error("Usage: bun scripts/release/companion.ts <folder>");
    const written = writeRegistrations(folder, originNamed(process.env.OWNMCP_COMPANION_ORIGIN));
    console.log(written.length === 0 ? "This build names no browser extension, so the package registers no native host." : written.join("\n"));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
