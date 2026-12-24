import fs from "node:fs";
import path from "node:path";
import { type Environment, isolatedEnvironment, run, scratch, startDaemon, verdict } from "./harness.ts";
import { dataIn } from "./stdio-arguments.ts";

const recipe = path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "open");

const withRecipes = (directory: string) => {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const place of ["", "recipe", path.join("recipes", "site-open")]) fs.cpSync(recipe, path.join(directory, place), { recursive: true });
  return directory;
};

export const listsNoSite = async (engine: string) => {
  const env: Environment = { ...isolatedEnvironment(), ...(process.platform === "win32" ? { LOCALAPPDATA: scratch("data") } : {}) };
  withRecipes(dataIn(env));
  const beside = withRecipes(path.join(scratch("beside"), "bin"));
  const copy = path.join(beside, path.basename(engine));
  fs.copyFileSync(engine, copy);
  const answers: Array<string> = [];
  for (const program of [engine, copy]) {
    const daemon = await startDaemon(program, env, beside);
    const { exitCode, stdout, stderr } = await run([program, "cli", "integration", "list", "--json"], { env, cwd: beside, timeoutMs: 10_000 });
    await daemon.stop();
    answers.push(`exit ${exitCode} ${stdout.trim()}${stderr.trim()}`);
  }
  return verdict(answers.every((answer) => answer === `exit 0 ${JSON.stringify({ integrations: [] })}`), answers.join("; "));
};
