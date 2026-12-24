import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

type Fault = { readonly name: string; readonly changes: ReadonlyArray<readonly [file: string, before: string, after: string]>; readonly test: string; readonly pattern: string; readonly systems?: ReadonlyArray<NodeJS.Platform> };

const display = "packages/browser/display.ts";
const tests = "packages/browser/display.test.ts";

const free = "!(existsSync(lockOf(number)) ? isRunning(holderOf(number)) : existsSync(socketOf(number))) && socketsAt(number).length === 0";
const once: Fault["changes"][number] = [display, "const starts = 10;", "const starts = 1;"];
const systems: ReadonlyArray<NodeJS.Platform> = ["linux"];

const faults: Array<Fault> = [
  { name: "a socket file is not looked at", changes: [[display, free, "!(existsSync(lockOf(number)) && isRunning(holderOf(number))) && !socketsAt(number).some((line) => line.endsWith(` @${socketOf(number)}`))"]], test: tests, pattern: "desktop with a socket file alone", systems },
  { name: "an abstract name is not looked at", changes: [[display, free, "!(existsSync(lockOf(number)) ? isRunning(holderOf(number)) : existsSync(socketOf(number)))"], once], test: tests, pattern: "desktop with an abstract name alone", systems },
  { name: "the lock file of a running desktop is not looked at", changes: [[display, free, "!existsSync(socketOf(number)) && socketsAt(number).length === 0"], once], test: tests, pattern: "leaves the lock file of a running desktop alone", systems },
  { name: "a number that is taken in between ends the start", changes: [once], test: tests, pattern: "takes the next number when a desktop takes", systems },
  { name: "engines that start at once do not try again", changes: [once], test: tests, pattern: "four engines that start at once a display of its own, over nothing", systems },
  { name: "the files of a crash keep their number", changes: [[display, "existsSync(lockOf(number)) ? isRunning(holderOf(number)) : existsSync(socketOf(number))", "existsSync(lockOf(number)) || existsSync(socketOf(number))"]], test: tests, pattern: "takes its own number again after each crash", systems },
  { name: "an Xvfb that lost its number removes the files of another display at its end", changes: [[display, "(held ? Effect.void : Effect.ignore(handle.kill({ killSignal: \"SIGKILL\" })))", "(held ? Effect.void : Effect.void)"]], test: tests, pattern: "by the time it ends", systems },
  { name: "the cleaning removes the files of another display", changes: [[display, "hasLostItsNumber(row) ? \"SIGKILL\" : signal", "hasLostItsNumber(row) ? signal : signal"]], test: tests, pattern: "is cleared after a crash of its engine", systems },
  { name: "the last words of Xvfb are lost", changes: [[display, 'said === "" ? "" :', 'said !== "" ? "" :']], test: tests, pattern: "names the last words of an Xvfb that ends", systems },
  { name: "the last words name the folder", changes: [[display, 'said.replaceAll(layout.root, "[folder]")', "said"]], test: tests, pattern: "names the last words of an Xvfb that ends", systems },
  { name: "each line of openbox counts as ready", changes: [[display, 'text === "ready"', 'text !== ""']], test: tests, pattern: "listens and then finds no keymap", systems },
  { name: "the words of openbox stand for those of Xvfb", changes: [[display, "Option.isSome(ended) ? yield* server.failure : failure", "failure"]], test: tests, pattern: "listens and then finds no keymap", systems },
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
