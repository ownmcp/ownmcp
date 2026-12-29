import path from "node:path";
import { repeats, sides } from "../packages/core/test/provider.ts";

const root = path.join(import.meta.dir, "..");
const names = sides.flatMap((side) => repeats.map((repeat) => `every end of a write on the ${side} is judged by what really happened, and repeated ${repeat}`));
const atOnce = process.platform === "win32" ? 1 : names.length;
const running = new Set<Bun.Subprocess>();
let stopped = false;

const judged = async (name: string) => {
  const run = Bun.spawn([process.execPath, "scripts/test.ts", "./packages/core/kernel.test.ts", "-t", `^${name}$`], {
    cwd: root,
    env: { ...process.env, KERNEL_COMBINATIONS: "all" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(run);
  const [output, errors, code] = await Promise.all([run.stdout.text(), run.stderr.text(), run.exited]);
  running.delete(run);
  console.log(`${code === 0 ? "pass" : "FAIL"}  ${name}`);
  if (code === 0) return;
  console.error(output + errors);
  process.exitCode = 1;
};

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    stopped = true;
    process.exitCode = 1;
    for (const run of running) run.kill(signal);
  });

const waiting = names.values();
await Promise.all(
  Array.from({ length: atOnce }, async () => {
    for (const name of waiting) if (!stopped) await judged(name);
  }),
);
