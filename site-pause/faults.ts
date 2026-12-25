import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

type Fault = { readonly name: string; readonly changes: ReadonlyArray<readonly [file: string, before: string, after: string]>; readonly test: string; readonly pattern: string; readonly systems?: ReadonlyArray<NodeJS.Platform> };

const connect = "apps/engine/src/connect.ts";
const saved = "apps/engine/src/saved-accounts.ts";
const identity = "apps/engine/src/identity.ts";
const arrival = "apps/engine/src/sign-in-arrival.ts";
const journal = "packages/core/journal.ts";
const dispatcher = "packages/core/dispatcher.ts";
const tests = "apps/engine/src/site-pause.test.ts";
const lease = "apps/engine/src/lease.ts";
const chrome = "./apps/engine/test/fixture/connect.ts";

const unstored: Fault["changes"][number] = [connect, "if (!asksToWait(reply)) return Effect.void;", "if (reply.status !== 0) return Effect.void;"];
const notTaken: Fault["changes"][number] = [saved, "if (paused || deleted.length > 0) yield*", "if (deleted.length > 0) yield*"];

const faults: Array<Fault> = [
  { name: "a start does not read the wait", changes: [[connect, "if (cooldown !== undefined) return Effect.fail(cooldownError(cooldown));", ""]], test: tests, pattern: "a 429 with 600 seconds at the check after the window" },
  { name: "a 429 beside the window is not stored", changes: [unstored], test: tests, pattern: "a 429 with 600 seconds at the check beside the window" },
  { name: "a 999 loses its time", changes: [[identity, 'return failure.failure.cooldown === undefined ? { _tag: rejections[failure.failure.error] } : { _tag: "Throttled", ...failure.failure.cooldown };', "return { _tag: rejections[failure.failure.error] };"]], test: tests, pattern: "a 999 without a time at the check after the window" },
  { name: "a 999 is not stored", changes: [[dispatcher, "status === 429 || status === 999;", "status === 429;"]], test: tests, pattern: "a 999 without a time at the check beside the window" },
  { name: "a 403 counts as a wait", changes: [[dispatcher, "status === 429 || status === 999;", "status === 429 || status === 999 || status === 403;"]], test: tests, pattern: "is not a bare 403" },
  { name: "the wait of a new person stops every account", changes: [[journal, "WHERE account IN (SELECT value FROM json_each(${JSON.stringify(accounts)})) AND until > ${now} ORDER BY until DESC", "WHERE ${JSON.stringify(accounts)} <> '' AND until > ${now} ORDER BY until DESC"]], test: tests, pattern: "stops no other account of the site" },
  { name: "a cancel loses the wait", changes: [unstored], test: tests, pattern: "stays when the person cancels" },
  { name: "a new account does not take the wait over", changes: [notTaken], test: tests, pattern: "goes to a new account" },
  { name: "a known account does not take the wait over", changes: [notTaken], test: tests, pattern: "goes to a known account" },
  { name: "the calls of a known account go on at the second address", changes: [notTaken], test: tests, pattern: "holds the calls of a known account there" },
  { name: "a repair does not read the wait of its account", changes: [[connect, "? Effect.succeed([target.account])", "? Effect.succeed([`another ${target.account}`])"]], test: tests, pattern: "in a call, is the answer to its repair" },
  { name: "the window opens although the check before it got a 429", changes: [[connect, "leases.window(key, origin, pause)", "leases.window(key, origin)"]], test: tests, pattern: "in the check before the window of a repair" },
  { name: "the wait of a deleted account is not read", changes: [[connect, "[pauseNameOf(target.integration), ...forgottenOn(target.integration, rows, identities)]", "[pauseNameOf(target.integration), ...forgottenOn(target.integration, rows, identities).slice(0, 0)]"]], test: tests, pattern: "and that was deleted since" },
  { name: "a restart loses the wait of a new person", changes: [unstored], test: tests, pattern: "in a sign-in of a new person, holds after a restart" },
  { name: "a restart loses the wait of a repair", changes: [unstored], test: tests, pattern: "in a sign-in of a saved account, holds after a restart" },
  { name: "nobody is told of a new wait", changes: [[journal, "before.openUnsafe();", "void before;"]], test: tests, pattern: "is told at once to the one who follows" },
  { name: "a window that is closed early asks the site", changes: [[connect, "state.cooldown !== undefined && state.cooldown.until > now ? cooldownError(state.cooldown) : state.refusal;", "state.refusal;"], [connect, "Effect.andThen(pause.over, leases.identify(key, pause))", "leases.identify(key)"]], test: tests, pattern: "ends the attempt with its time and no request" },
  { name: "the engine asks by itself after the wait", changes: [[arrival, "if (pause === undefined) return asked(check);", "if (pause !== null) return asked(check);"]], test: tests, pattern: "still stands in the answer after it is over" },
  { name: "the attempt keeps to a wait that is over", changes: [[connect, "state.cooldown.until > now ? cooldownError", "state.cooldown.until > 0 ? cooldownError"]], test: tests, pattern: "still stands in the answer after it is over" },
  { name: "the second wait is not stored", changes: [[journal, "DO UPDATE SET until = excluded.until, until_origin", "DO UPDATE SET until = cooldown.until, until_origin"]], test: tests, pattern: "and asks for again at the one check" },
  { name: "the opening does not read the wait before it ends the Chrome that reads", changes: [[lease, "          yield* pause.over;\n          const ended = yield*", "          const ended = yield*"]], test: chrome, pattern: "and the Chrome that reads for the account stays", systems: ["linux", "win32"] },
  { name: "the window opens in the Chrome that reads although a call just got a 429", changes: [[lease, "              yield* pause.over;\n              const shown", "              const shown"]], test: chrome, pattern: "when a running call gets a 429 after the check before the window", systems: ["darwin"] },
  { name: "the window opens in a new Chrome although a call just got a 429", changes: [[lease, "            yield* pause.over;\n            const chrome = yield* launchedIn", "            const chrome = yield* launchedIn"]], test: chrome, pattern: "when a running call gets a 429 after the check before the window", systems: ["linux", "win32"] },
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
