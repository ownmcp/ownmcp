import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { scratch } from "../../test/harness.ts";
import { type Ask, askHelper, makeReach } from "./reach.ts";

const child = path.join(import.meta.dir, "..", "..", "test", "reach-child.ts");

const silentFor =
  (isSilent: (file: string) => boolean, asked: ReadonlyArray<string>[] = []): Ask =>
  (paths, answered) => {
    asked.push(paths);
    const silent = paths.filter(isSilent);
    for (const file of paths) if (!silent.includes(file)) answered(file);
    return silent.length === 0 ? Promise.resolve() : new Promise(() => undefined);
  };

const run = <A>(work: Effect.Effect<A>) => Effect.runPromise(work);

describe("whether a path answers", () => {
  test("a silent path costs its limit once, and every later question about it ends at once", async () => {
    const reach = makeReach(silentFor((file) => file === "/drive/a"), { wait: 200 });
    const first = await run(reach.answers("/drive/a"));
    const from = performance.now();
    const again = await run(reach.answers("/drive/a"));
    expect({ first, again, soon: performance.now() - from < 100 }).toEqual({ first: false, again: false, soon: true });
  });

  test("questions of one moment go to one helper, and a silent path holds up no other", async () => {
    const asked: ReadonlyArray<string>[] = [];
    const reach = makeReach(silentFor((file) => file === "/drive/a", asked), { wait: 50 });
    const answers = await run(Effect.forEach(["/home/a", "/drive/a", "/home/b"], reach.answers, { concurrency: "unbounded" }));
    expect({ answers, asked }).toEqual({ answers: [true, false, true], asked: [["/home/a", "/drive/a", "/home/b"]] });
  });

  test("silent paths keep at most four helpers", async () => {
    const asked: ReadonlyArray<string>[] = [];
    const reach = makeReach(silentFor(() => true, asked), { wait: 10 });
    for (const name of ["a", "b", "c", "d", "e", "f"]) await run(reach.answers(`/drive/${name}`));
    expect(asked.length).toBe(4);
  });

  test("a helper that cannot start leaves every path as readable as before", async () => {
    const reach = makeReach(askHelper([path.join(scratch("no-helper"), "missing")]));
    expect(await run(reach.answers("/home/a"))).toBe(true);
  });

  test("the helper answers for a file, a missing file and a missing folder", async () => {
    const root = scratch("reach");
    const file = path.join(root, "settings.json");
    fs.writeFileSync(file, "{}");
    const answered: string[] = [];
    const paths = [file, path.join(root, "missing.json"), path.join(root, "none", "missing.json")];
    await askHelper([process.execPath, child])(paths, (each) => void answered.push(each));
    expect(answered.toSorted()).toEqual(paths.toSorted());
  });
});
