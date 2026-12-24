import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

type Fault = { readonly name: string; readonly changes: ReadonlyArray<readonly [file: string, before: string, after: string]>; readonly test: string; readonly pattern: string };

const runner = "apps/engine/src/connect.ts";
const record = "apps/engine/src/device-activity.ts";

const attempts = "apps/engine/src/connect.test.ts";
const activity = "apps/engine/src/device-activity.test.ts";

const callers = "tells each caller of a change at once";
const many = "holds each of many attempts at the same time";

const waits = "Effect.andThen(held.changed.await, another(held, known, finish))";

const faults: Array<Fault> = [
  { name: "only one of two callers is told", changes: [[runner, waits, "Effect.andThen(taken.has(held.changed) ? Effect.never : (taken.add(held.changed), held.changed.await), another(held, known, finish))"], [runner, "  const another = (", "  const taken = new WeakSet<Latch.Latch>();\n\n  const another = ("]], test: attempts, pattern: callers },
  { name: "a caller that asks after the others is not told", changes: [[runner, "Effect.timeoutOption(another(held, known, finishIn(held)), followWithin)", "Effect.timeoutOption(Effect.andThen(held.changed.await, another(held, known, finishIn(held))), followWithin)"]], test: attempts, pattern: callers },
  { name: "an attempt is lost when two come at once", changes: [[record, "yield* Ref.update(held, update);", "const before = yield* Ref.get(held);\n      yield* Effect.yieldNow;\n      yield* Ref.set(held, update(before));"]], test: activity, pattern: many },
  { name: "two saves run at the same time", changes: [[record, "writing.withPermits(1)(Effect.flatMap(Ref.get(held), write))", "Effect.flatMap(Ref.get(held), write)"]], test: activity, pattern: many },
  { name: "a quick save warns", changes: [[record, "if (Option.isNone(saved)) yield* late;", "if (Option.isSome(saved)) yield* late;"]], test: activity, pattern: many },
];

const root = path.resolve(process.argv[2] ?? ".");
const only = process.argv[3] || undefined;

const run = async ({ test, pattern }: Fault) => {
  const child = Bun.spawn([process.execPath, "test", "--timeout", "60000", "-t", pattern, test], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const text = `${stdout}\n${stderr}`;
  return { text, green: code === 0 && /^ *[1-9]\d* pass$/mu.test(text), red: code !== 0 && /^\(fail\)/mu.test(text) };
};

const evidence = (text: string) => {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => /^\s*(?:error:|\^ )/iu.test(line));
  if (at === -1) return lines.slice(-12).join("\n");
  return lines.slice(at, at + 24).filter((line) => /^\s*(?:error:|\^ |[-+] |Expected:|Received:)/iu.test(line)).slice(0, 5).map((line) => `         ${line.slice(0, 160)}`).join("\n");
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

const chosen = faults.filter(({ name }) => only === undefined || name.includes(only));
let missed = 0;
for (const fault of chosen) {
  const control = await run(fault);
  const { red, text } = control.green ? await planted(fault) : { red: false, text: control.text };
  if (!red) missed += 1;
  console.log(`${red ? "red  " : "GREEN"} ${fault.name}${control.green ? "" : " (no green control)"}`);
  console.log(evidence(text));
}
console.log(`faults ${chosen.length}, not caught or without a green control ${missed}`);
process.exit(missed === 0 ? 0 : 1);
