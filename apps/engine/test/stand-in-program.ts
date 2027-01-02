import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { system } from "../src/system.ts";

const launcher = path.join(import.meta.dir, "stand-in-launcher.ts");

const keep = (file: string, kept: string) => {
  try {
    linkSync(file, kept);
  } catch (error) {
    if (!existsSync(kept)) throw error;
  }
};

const compiled = () => {
  const kept = path.join(tmpdir(), `ownmcp-stand-in-${Bun.version}-${Bun.hash(readFileSync(launcher)).toString(36)}.exe`);
  if (existsSync(kept)) return kept;
  const folder = mkdtempSync(path.join(tmpdir(), "ownmcp-stand-in-"));
  const file = path.join(folder, "launcher.exe");
  const built = Bun.spawnSync([process.execPath, "build", "--compile", launcher, "--outfile", file], { stdout: "ignore", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(`The stand-in did not compile: ${built.stderr.toString()}`);
  keep(file, kept);
  rmSync(folder, { recursive: true, force: true });
  return kept;
};

export const placeProgram = (folder: string, name: string, command: ReadonlyArray<string>) => {
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, name);
  if (system !== "win32") {
    writeFileSync(file, `#!/bin/sh\nexec ${command.map((part) => `'${part}'`).join(" ")} "$@"\n`, { mode: 0o755 });
    return;
  }
  if (!existsSync(`${file}.exe`)) copyFileSync(compiled(), `${file}.exe`);
  writeFileSync(`${file}.exe.json`, JSON.stringify(command));
};
