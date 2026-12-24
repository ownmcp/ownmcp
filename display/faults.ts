import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

type Fault = { readonly name: string; readonly changes: ReadonlyArray<readonly [file: string, before: string, after: string]>; readonly test: string; readonly pattern: string; readonly systems?: ReadonlyArray<NodeJS.Platform> };

const display = "packages/browser/display.ts";
const tests = "packages/browser/display.test.ts";

const held = "lock === undefined ? existsSync(socketOf(number)) : lock.uid !== process.getuid?.() || isRunning(holderOf(number));";
const once: Fault["changes"][number] = [display, 'server.state === "silent" || !isHeld(number)', "true"];
const systems: ReadonlyArray<NodeJS.Platform> = ["linux"];

const faults: Array<Fault> = [
  { name: "a socket file is not looked at", changes: [[display, held, "lock !== undefined && isRunning(holderOf(number));"], [display, "return held || socketsAt(number).length > 0;", "return held || socketsAt(number).some((line) => line.endsWith(` @${socketOf(number)}`));"]], test: tests, pattern: "desktop with a socket file alone", systems },
  { name: "an abstract name is not looked at", changes: [[display, "return held || socketsAt(number).length > 0;", "return held;"]], test: tests, pattern: "desktop with an abstract name alone", systems },
  { name: "the lock file of a running desktop is not looked at", changes: [[display, held, "lock === undefined && existsSync(socketOf(number));"]], test: tests, pattern: "leaves the lock file of a running desktop alone", systems },
  { name: "the owner of a lock file is not looked at", changes: [[display, "lock.uid !== process.getuid?.() || ", ""]], test: tests, pattern: "leaves the lock file of another user alone", systems },
  { name: "a lock file that is being written is not looked at", changes: [[display, " && !existsSync(draftOf(number))", ""]], test: tests, pattern: "passes over a number whose lock file", systems },
  { name: "a begun lock file counts as a lost number", changes: [[display, "|| !isHeld(number)", "|| isFree(number)"]], test: tests, pattern: "ends the first start at a full disk", systems },
  { name: "a begun lock file stays after a failed start", changes: [[display, "rmSync(draftOf(number), { force: true })", "undefined"]], test: tests, pattern: "ends the first start at a full disk", systems },
  { name: "a number that is taken in between ends the start", changes: [once], test: tests, pattern: "takes the next number when a desktop takes", systems },
  { name: "the starts end after ten numbers", changes: [[display, "    let left = numbers;", "    let left = numbers.slice(0, 10);"]], test: tests, pattern: "engines that start at once a display of its own, over nothing", systems },
  { name: "the files of a crash keep their number", changes: [[display, "lock.uid !== process.getuid?.() || isRunning(holderOf(number));", "true;"]], test: tests, pattern: "takes its own number again after each crash", systems },
  { name: "an Xvfb that lost its number removes the files of another display at its end", changes: [[display, '(held ? Effect.void : Effect.ignore(server.handle.kill({ killSignal: "SIGKILL" })))', "(held ? Effect.void : Effect.void)"]], test: tests, pattern: "by the time it ends", systems },
  { name: "the cleaning removes the files of another display", changes: [[display, 'hasLostItsNumber(row) ? "SIGKILL" : signal', "hasLostItsNumber(row) ? signal : signal"]], test: tests, pattern: "is cleared after a crash of its engine", systems },
  { name: "the last words of Xvfb are lost", changes: [[display, 'said === "" ? "" :', 'said !== "" ? "" :']], test: tests, pattern: "names the last words of an Xvfb that ends", systems },
  { name: "the last words name the folder", changes: [[display, 'said.replaceAll(layout.root, "[folder]")', "said"]], test: tests, pattern: "names the last words of an Xvfb that ends", systems },
  { name: "the words of openbox on stdout are lost", changes: [[display, "Stream.decodeText(handle.all)", "Stream.decodeText(handle.stderr)"]], test: tests, pattern: "names the last words of an openbox", systems },
  { name: "each line of openbox counts as ready", changes: [[display, 'line === "ready"', 'line !== ""']], test: tests, pattern: "names the last words of an openbox", systems },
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
