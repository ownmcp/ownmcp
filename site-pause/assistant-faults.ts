import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

type Fault = { readonly name: string; readonly changes: ReadonlyArray<readonly [file: string, before: string, after: string]>; readonly test: string; readonly pattern: string; readonly systems?: ReadonlyArray<NodeJS.Platform> };

const connect = "apps/engine/src/connect.ts";
const tests = "apps/engine/src/site-pause.test.ts";

const faults: Array<Fault> = [
  { name: "an assistant learns of a wait without the right", changes: [[connect, "if (Result.isFailure(choice)) return Effect.fail(choice.failure);", "if (cooldown !== undefined) return Effect.fail(cooldownError(cooldown));\n          if (Result.isFailure(choice)) return Effect.fail(choice.failure);"]], test: tests, pattern: "GrantDenied comes first without the right" },
  { name: "a failed attempt holds an assistant after its wait is over", changes: [[connect, ' && state.result.error._tag !== "Cooldown"', ""]], test: tests, pattern: "of two minutes holds its next start" },
  { name: "the held result goes before the wait", changes: [[connect, '("begins" in choice.success || isOver(choice.success.held))', '"begins" in choice.success']], test: tests, pattern: "that was cancelled, is the answer before the result" },
];

const root = path.resolve(process.argv[2] ?? ".");
const only = process.argv[3] || undefined;
const modes = ["--chrome", "--desktop"];
const mode = modes.find((named) => process.argv.includes(named));
const modeOf = (test: string) => (test.startsWith("./") ? "--chrome" : test.startsWith("apps/desktop/e2e/") ? "--desktop" : undefined);

const run = async ({ test, pattern }: Fault) => {
  const command = modeOf(test) === "--desktop" ? ["run", "e2e", "--project", "chromium", "-g", pattern, path.relative("apps/desktop", test)] : ["test", "--timeout", "60000", "-t", pattern, test];
  const child = Bun.spawn([process.execPath, ...command], { cwd: modeOf(test) === "--desktop" ? path.join(root, "apps", "desktop") : root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { text: `${stdout}${stderr}`, green: code === 0 && /^ *[1-9]\d* pass(?:ed \(.+\))?$/mu.test(`${stdout}\n${stderr}`), red: code !== 0 && /^(?:\(fail\)| *[1-9]\d* failed$)/mu.test(`${stdout}\n${stderr}`) };
};

const evidence = (text: string) => {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => /^\s*error:/iu.test(line));
  return lines.slice(at, at + 24).filter((line) => /^\s*(?:error:|[-+] |Expected:|Received:)/iu.test(line)).slice(0, 5).map((line) => `         ${line.slice(0, 160)}`).join("\n");
};

const planted = async (fault: Fault) => {
  const kept = new Map<string, string>();
  try {
    for (const [file, before, after] of fault.changes) {
      const at = path.join(root, file);
      const text = readFileSync(at, "utf8");
      if (!kept.has(at)) kept.set(at, text);
      if (text.split(before).length !== 2) throw new Error(`${file} does not hold this text exactly once: ${before}`);
      writeFileSync(at, text.replace(before, () => after));
    }
    return await run(fault);
  } finally {
    for (const [at, text] of kept) writeFileSync(at, text);
  }
};

const chosen = faults.filter(({ name, test }) => modeOf(test) === mode && (only === undefined || only === mode || name.includes(only)));
const elsewhere = ({ systems }: Fault) => systems !== undefined && !systems.includes(process.platform);
let missed = 0;
for (const fault of chosen) {
  if (elsewhere(fault)) {
    console.log(`skip  ${fault.name}, only on ${fault.systems?.join(" and ")}`);
    continue;
  }
  const control = await run(fault);
  const { red, text } = control.green ? await planted(fault) : { red: false, text: control.text };
  if (!red) missed += 1;
  console.log(`${red ? "red  " : "GREEN"} ${fault.name}${control.green ? "" : " (no green control)"}`);
  console.log(evidence(text));
}
console.log(`faults ${chosen.length}, skipped ${chosen.filter(elsewhere).length}, not caught or without a green control ${missed}`);
process.exit(missed === 0 ? 0 : 1);
