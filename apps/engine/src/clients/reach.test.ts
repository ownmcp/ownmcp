import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Effect, Option } from "effect";
import { processTable } from "@ownmcp.dev/browser/processes";
import { scratch, until } from "../../test/harness.ts";
import { childEnvironment, testEngine } from "../../test/platform-engine.ts";
import { proof, reachMode } from "./reach-mode.ts";
import { helperOf, makeReach, type StartHelper, type Told } from "./reach.ts";

const child = [process.execPath, path.join(import.meta.dir, "..", "..", "test", "reach-child.ts")];

const drive = "/drive/bin";

const helpers = ({ startsAtOnce = true, isDeafAt = -1 } = {}) => {
  const started: Array<{ readonly told: Told; readonly asked: Array<string>; isEnded: boolean }> = [];
  const start: StartHelper = (told) => {
    const helper = { told, asked: new Array<string>(), isEnded: false };
    const isDeaf = started.push(helper) - 1 === isDeafAt;
    if (startsAtOnce) told.ready();
    return {
      ask: (file) => {
        if (file !== proof) helper.asked.push(file);
        if (!isDeaf && !file.startsWith(drive)) queueMicrotask(() => told.answered(file));
      },
      end: () => void (helper.isEnded = true),
    };
  };
  return { started, start };
};

const run = <A>(work: Effect.Effect<A>) => Effect.runPromise(work);

const eventually = async (isTrue: () => boolean) => {
  const until = performance.now() + 4000;
  while (!isTrue() && performance.now() < until) await Bun.sleep(5);
  return isTrue();
};

afterEach(() => void setSystemTime());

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

  test("a helper that dies during a question answers for no silent folder: another one is asked", async () => {
    const { started, start } = helpers();
    const reach = makeReach(start, { wait: 200 });
    const answer = run(reach.answers(`${drive}/codex`));
    await Bun.sleep(20);
    started[0]?.told.gone();
    expect({ answer: await answer, asked: started.map(({ asked }) => asked) }).toEqual({ answer: false, asked: [[drive], [drive]] });
  });

  test("a second helper that dies does not make a silent folder readable", async () => {
    const { started, start } = helpers();
    const reach = makeReach(start, { wait: 30 });
    const first = await run(reach.answers(`${drive}/codex`));
    await Bun.sleep(20);
    started[0]?.told.gone();
    started[1]?.told.gone();
    const count = started.length;
    const then = await run(reach.answers(`${drive}/codex`));
    expect({ first, count, then, asked: new Set(started.flatMap(({ asked }) => asked)) }).toEqual({ first: false, count: 2, then: false, asked: new Set([drive]) });
  });

  test("clicks do not put off the next look of the engine itself", async () => {
    const { started, start } = helpers();
    const reach = makeReach(start, { wait: 10, again: 150, between: 0 });
    await run(reach.answers(`${drive}/codex`));
    for (let click = 0; click < 4; click += 1) {
      await run(reach.askAgain);
      await Bun.sleep(20);
    }
    const clicked = started[0]?.asked.length ?? 0;
    const from = performance.now();
    expect(await eventually(() => (started[0]?.asked.length ?? 0) > clicked)).toBe(true);
    expect(performance.now() - from).toBeLessThan(450);
  });

  test("a helper that was replaced answers for nothing any more", async () => {
    const { started, start } = helpers();
    const reach = makeReach(start, { wait: 200 });
    const answer = run(Effect.timeoutOption(reach.whenAnswers(drive), 200));
    await Bun.sleep(20);
    started[0]?.told.gone();
    started[0]?.told.answered(path.dirname(drive));
    started[0]?.told.answered(drive);
    expect(Option.isSome(await answer)).toBe(false);
  });

  test("a helper that gives no sign any more is replaced, and healthy paths answer again", async () => {
    const { started, start } = helpers({ isDeafAt: 0 });
    const reach = makeReach(start, { wait: 30, freshFor: 0 });
    const first = await run(reach.answers("/home/a"));
    expect({ first, isReplaced: await eventually(() => started[0]?.isEnded === true), then: await run(reach.answers("/home/a")), helpers: started.length }).toEqual({ first: false, isReplaced: true, then: true, helpers: 2 });
  });

  test("a silent folder is asked for again, so another drive in its place counts", async () => {
    const { started, start } = helpers();
    const reach = makeReach((told) => {
      const { ask, end } = start(told);
      return {
        ask: (file) => {
          ask(file);
          if (started[0]?.asked.filter((each) => each === drive).length === 3) told.answered(file);
        },
        end,
      };
    }, { wait: 10, again: 10 });
    expect({ first: await run(reach.answers(`${drive}/codex`)), then: await run(Effect.timeoutOption(reach.whenAnswers(drive), 4000)).then(Option.isSome) }).toEqual({ first: false, then: true });
  });

  test("a new helper goes on before asking again takes every thread of one, and another drive still counts", async () => {
    const { started, start } = helpers();
    let isBack = false;
    const reach = makeReach((told) => {
      const { ask, end } = start(told);
      return {
        ask: (file) => {
          ask(file);
          if (isBack && file !== proof) told.answered(file);
        },
        end,
      };
    }, { wait: 5, again: 5, repeats: 5 });
    const folders = Array.from({ length: 10 }, (_, at) => `${drive}/${at}`);
    await run(Effect.forEach(folders, (folder) => reach.answers(`${folder}/codex`), { concurrency: "unbounded" }));
    const isRenewed = await eventually(() => started.length >= 3);
    const seen = { isRenewed, most: Math.max(...started.map(({ asked }) => asked.length)), alive: started.filter(({ isEnded }) => !isEnded).length };
    isBack = true;
    const back = await run(Effect.timeoutOption(Effect.forEach(folders, reach.whenAnswers, { concurrency: "unbounded" }), 4000));
    expect({ ...seen, back: Option.isSome(back) }).toEqual({ isRenewed: true, most: 15, alive: 1, back: true });
  });

  test("a click asks for a silent path at once, and again only after a while", async () => {
    const { started, start } = helpers();
    let isBack = false;
    const reach = makeReach((told) => {
      const { ask, end } = start(told);
      return {
        ask: (file) => {
          ask(file);
          if (isBack && file !== proof) setTimeout(() => told.answered(file), 20);
        },
        end,
      };
    }, { wait: 50, between: 200 });
    const click = () => run(Effect.andThen(reach.askAgain, reach.answers(`${drive}/codex`)));
    const first = await click();
    isBack = true;
    const soon = await click();
    const asked = started[0]?.asked.length;
    await Bun.sleep(200);
    expect({ first, soon, asked, then: await click() }).toEqual({ first: false, soon: false, asked: 1, then: true });
  });

  test("a clock that is set back makes no question longer", async () => {
    const reach = makeReach(helpers().start, { wait: 100 });
    await run(reach.answers(`${drive}/codex`));
    setSystemTime(new Date(Date.now() - 3_600_000));
    expect(await Promise.race([run(reach.answers(`${drive}/codex`)), Bun.sleep(4000).then(() => "still waits")])).toBe(false);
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

  test("only the newest question for a path counts", async () => {
    const late = 'console.log("ready"); process.stdin.on("data", (data) => String(data).includes("2 ") && console.log("1"));';
    const answered: Array<string> = [];
    await new Promise<void>((resolve) => {
      const helper = helperOf([process.execPath, "-e", late])({
        ready: async () => {
          helper.ask("/home/a");
          await Bun.sleep(50);
          helper.ask("/home/a");
          await Bun.sleep(200);
          helper.end();
        },
        answered: (file) => void answered.push(file),
        gone: resolve,
      });
    });
    expect(answered).toEqual([]);
  });

  test("the engine program itself is the helper, and ends with its input", async () => {
    const helper = Bun.spawn([process.execPath, ...testEngine, reachMode], { env: childEnvironment(scratch("helper")), stdin: new TextEncoder().encode('1 ""\n'), stdout: "pipe", stderr: "ignore", timeout: 10_000 });
    expect({ said: await helper.stdout.text(), exit: await helper.exited }).toEqual({ said: "ready\n1\n", exit: 0 });
  });

  test("a helper ends when the program that started it is killed", async () => {
    const parent = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "..", "test", "reach-parent.ts")], { stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: 30_000 });
    await parent.stdout.getReader().read();
    const started = (await run(Effect.orDie(processTable()))).filter((row) => row.parent === parent.pid).map(({ pid }) => pid);
    parent.kill("SIGKILL");
    await parent.exited;
    const left = async () => (await run(Effect.orDie(processTable()))).filter(({ pid, zombie }) => started.includes(pid) && !zombie);
    await until(async () => (await left()).length === 0, 5_000, "The end of the helper");
    expect(started).toHaveLength(1);
  });

  test.skipIf(process.platform === "win32")("a healthy path answers while a hundred others hang in the helper, and each of those once its drive is back", async () => {
    const root = scratch("hanging");
    const silent = Array.from({ length: 100 }, (_, at) => path.join(root, `${at}.silent`));
    expect(Bun.spawnSync(["mkfifo", ...silent]).exitCode).toBe(0);
    let helpers = 0;
    const reach = makeReach((told) => {
      helpers += 1;
      return helperOf(child)(told);
    }, { wait: 1000, freshFor: 0 });
    const hanging = await run(Effect.forEach(silent, reach.answers, { concurrency: "unbounded" }));
    const healthy = await run(reach.answers(path.join(root, "settings.json")));
    await Bun.sleep(1500);
    const back = run(Effect.forEach(silent, reach.whenAnswers, { concurrency: "unbounded", discard: true }));
    for (const file of silent) fs.closeSync(fs.openSync(file, "r+"));
    expect({ hanging: hanging.includes(true), healthy, back: await Promise.race([back.then(() => true), Bun.sleep(4000).then(() => false)]), helpers }).toEqual({ hanging: false, healthy: true, back: true, helpers: 1 });
  });

  test("one helper answers for a file, a missing file, a folder, a missing folder, a forbidden file and a link to itself", async () => {
    const root = scratch("reach");
    const file = path.join(root, "settings ü 1.json");
    fs.writeFileSync(file, "{}");
    const [forbidden, loop] = [path.join(root, "forbidden.json"), path.join(root, "loop.json")];
    const onPosix = process.platform === "win32" ? [] : [forbidden, loop];
    if (onPosix.length > 0) {
      fs.writeFileSync(forbidden, "{}", { mode: 0o000 });
      fs.symlinkSync(loop, loop);
    }
    const paths = [file, path.join(root, "missing.json"), root, path.join(root, "none", "missing.json"), path.join(file, "below.json"), ...onPosix];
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

  test.skipIf(process.platform === "win32")("an error that says nothing about the file is no answer, and the helper goes on", async () => {
    const root = scratch("no-answer");
    const reach = makeReach(helperOf(child), { wait: 500 });
    const unknown = await run(reach.answers(path.join(root, "a".repeat(300))));
    expect({ unknown, missing: await run(reach.answers(path.join(root, "missing.json"))) }).toEqual({ unknown: false, missing: true });
  });
});
