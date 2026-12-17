import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const [root, label] = [process.argv[2]!, process.argv[3]!];
const limit = Number(process.env.PROBE_LIMIT ?? "75000");
const marker = (target: string) => JSON.stringify(`ownmcp-build:${target}:r1`);
const main = path.join(root, "apps", "engine", "src", "main.ts");
const entries = mkdtempSync(path.join(tmpdir(), "probe-"));

const run = async (name: string, argv: string[], env: Record<string, string> = {}) => {
  const started = performance.now();
  const child = Bun.spawn([process.execPath, ...argv], { cwd: root, env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), limit);
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  clearTimeout(timer);
  const usage = child.resourceUsage();
  const cpu = usage ? Math.round((Number(usage.cpuTime.user) + Number(usage.cpuTime.system)) / 1000) : -1;
  console.log(`${label}\t${name}\t${Math.round(performance.now() - started)}ms\tcpu=${cpu}ms\texit=${exitCode}\tstdout=${stdout.length}\tstderr=${JSON.stringify(stderr.slice(-300))}`);
};

const entry = (module: string) => {
  const file = path.join(entries, `${path.basename(module, ".ts")}-${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(file, `await import(${JSON.stringify(path.join(root, module))});\n`);
  return file;
};

const mode = process.argv[4] ?? "targets";
if (mode === "targets") {
  for (const round of [1, 2, 3])
    for (const target of ["darwin-aarch64", "windows-x86_64", "linux-x86_64"]) await run(`round${round} define ${target}`, ["--define", `OWNMCP_BUILD=${marker(target)}`, main, "doctor", "--help"]);
  for (const round of [1, 2]) await run(`round${round} no-define`, [main, "doctor", "--help"]);
  await run("define nocache linux", ["--define", `OWNMCP_BUILD=${marker("linux-x86_64")}`, main, "doctor", "--help"], { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" });
  await run("no-define nocache", [main, "doctor", "--help"], { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" });
} else {
  const modules = ["packages/contracts/settings.ts", "packages/actions/registry.ts", "packages/core/time.ts", "packages/core/windows.ts", "packages/core/limits.ts", "apps/engine/src/settings.ts", "apps/engine/src/settings-actions.ts", "apps/engine/src/actions.ts", "apps/engine/src/engine.ts"];
  for (const module of modules) await run(`define import ${module}`, ["--define", `OWNMCP_BUILD=${marker("linux-x86_64")}`, entry(module)]);
  for (const module of modules) await run(`no-define import ${module}`, [entry(module)]);
}
