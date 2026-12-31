import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { scratch } from "../../test/harness.ts";
import { helperOf, makeReach, type StartHelper, type Told } from "./reach.ts";

const child = [process.execPath, path.join(import.meta.dir, "..", "..", "test", "reach-child.ts")];

const drive = "/drive/bin";

const helpers = ({ startsAtOnce = true } = {}) => {
  const started: Array<{ readonly told: Told; readonly asked: Array<string>; isEnded: boolean }> = [];
  const start: StartHelper = (told) => {
    const helper = { told, asked: new Array<string>(), isEnded: false };
    started.push(helper);
    if (startsAtOnce) told.ready();
    return {
      ask: (file) => {
        helper.asked.push(file);
        if (!file.startsWith(drive)) queueMicrotask(() => told.answered(file));
      },
      end: () => void (helper.isEnded = true),
    };
  };
  return { started, start };
};

const run = <A>(work: Effect.Effect<A>) => Effect.runPromise(work);

describe("whether a path answers", () => {
  test("a silent folder costs its limit once, and every other name in it is silent at once", async () => {
    const { started, start } = helpers();
    const reach = makeReach(start, { wait: 500 });
    const first = await run(reach.answers(`${drive}/codex`));
    const from = performance.now();
    const again = await run(Effect.forEach(["codex", "claude", "grok"], (name) => reach.answers(`${drive}/${name}`)));
    expect({ first, again, soon: performance.now() - from < 500, asked: started.map(({ asked }) => asked) }).toEqual({ first: false, again: [false, false, false], soon: true, asked: [[drive]] });
  });

  test("a healthy folder answers beside any number of silent folders, from the same helper", async () => {
    const { started, start } = helpers();
    const reach = makeReach(start, { wait: 30 });
    const silent = await run(Effect.forEach(Array.from({ length: 20 }, (_, at) => `${drive}/${at}/codex`), reach.answers));
    expect({ silent: silent.includes(true), healthy: await run(reach.answers("/home/settings.json")), helpers: started.length }).toEqual({ silent: false, healthy: true, helpers: 1 });
  });

  test("a silent file in a healthy folder holds up no other file there", async () => {
    const { started, start } = helpers();
    const reach = makeReach((told) => {
      const { ask, end } = start(told);
      return { ask: (file) => (file === "/home/linked.json" ? undefined : ask(file)), end };
    }, { wait: 50 });
    expect({ answers: await run(Effect.forEach(["/home/linked.json", "/home/own.json"], reach.answers)), helpers: started.length }).toEqual({ answers: [false, true], helpers: 1 });
  });

  test("the time a helper takes to start does not count", async () => {
    const { started, start } = helpers({ startsAtOnce: false });
    const reach = makeReach(start, { wait: 100 });
    const silent = run(reach.answers(`${drive}/codex`));
    await Bun.sleep(200);
    const from = performance.now();
    started[0]?.told.ready();
    expect({ silent: await silent, isWaitedFor: performance.now() - from > 80 }).toEqual({ silent: false, isWaitedFor: true });
  });

  test("a helper stays while a folder is silent, and ends a while after its last question", async () => {
    const { started, start } = helpers();
    const reach = makeReach(start, { wait: 10, idle: 50, freshFor: 0 });
    const afterAWhile = async () => {
      await Bun.sleep(150);
      return started.map(({ isEnded }) => isEnded);
    };
    await run(reach.answers("/home/a"));
    await run(reach.answers(`${drive}/codex`));
    const whileSilent = await afterAWhile();
    await run(reach.answers("/home/b"));
    const afterAnotherAnswer = await afterAWhile();
    started[0]?.told.answered(drive);
    expect({ whileSilent, afterAnotherAnswer, atTheEnd: await afterAWhile() }).toEqual({ whileSilent: [false], afterAnotherAnswer: [false], atTheEnd: [true] });
  });

  test("after a helper has died, the next question starts another one", async () => {
    const { started, start } = helpers();
    const reach = makeReach(start, { wait: 10, freshFor: 0 });
    await run(reach.answers("/home/a"));
    started[0]?.told.gone();
    await Bun.sleep(5);
    expect({ answer: await run(reach.answers("/home/a")), helpers: started.length }).toEqual({ answer: true, helpers: 2 });
  });

  test("a helper that cannot start leaves every path as readable as before", async () => {
    const reach = makeReach(helperOf([path.join(scratch("no-helper"), "missing")]));
    expect(await run(reach.answers("/home/a"))).toBe(true);
  });

  test("a helper that stops to listen and then dies leaves the path as readable as before", async () => {
    const deaf = 'require("node:fs").closeSync(0); console.log("ready"); setTimeout(() => undefined, 200);';
    const reach = makeReach(helperOf([process.execPath, "-e", deaf]));
    await run(reach.ready);
    expect(await run(reach.answers("/home/a"))).toBe(true);
  });

  test("one helper answers for a file, a missing file, a folder and a missing folder", async () => {
    const root = scratch("reach");
    const file = path.join(root, "settings ü 1.json");
    fs.writeFileSync(file, "{}");
    const paths = [file, path.join(root, "missing.json"), root, path.join(root, "none", "missing.json")];
    const answered: Array<string> = [];
    await new Promise<void>((resolve) => {
      const helper = helperOf(child)({
        ready: () => paths.forEach((each) => helper.ask(each)),
        answered: (each) => {
          answered.push(each);
          if (answered.length === paths.length) helper.end();
        },
        gone: resolve,
      });
    });
    expect(answered.toSorted()).toEqual(paths.toSorted());
  });
});
