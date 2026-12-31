import "./bun-version.ts";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeOnceReleased } from "../packages/browser/test/removal.ts";

const filters = process.argv.slice(2).map((argument) => (/^\.[/\\]/u.test(argument) && !existsSync(argument) ? argument.slice(2) : argument));

const temporary = mkdtempSync(path.join(tmpdir(), "ownmcp-"));

const tests = Bun.spawn([process.execPath, "test", "--timeout", "60000", "--parallel=4", "--path-ignore-patterns=scratch/**", ...filters], {
  env: { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary },
  stdio: ["inherit", "inherit", "inherit"],
});

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => tests.kill(signal));

process.exitCode = await tests.exited;
await removeOnceReleased(temporary).catch((cause: unknown) => console.warn(`The temporary files of this run stay in ${temporary}.`, cause));
