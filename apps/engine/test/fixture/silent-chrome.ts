import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, existsSync, openSync, readdirSync } from "node:fs";
import path from "node:path";
import { Effect, Layer, Logger, ManagedRuntime } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import { holdersOf, processTable } from "../../../../packages/browser/processes.ts";
import { accountLayout } from "../../../../packages/browser/profile.ts";
import { alive } from "../../../../packages/browser/test/support.ts";
import { chromeBrowser, connectEngineAt, type Reply } from "../connect-engine.ts";
import { scratch } from "../harness.ts";
import { actionOver, integration, watching } from "../platform-engine.ts";
import { answerOf } from "../registered-accounts.ts";
import { foldersIn } from "../saved-accounts.ts";
import { type Launch, silentChrome } from "../silent-chrome.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "./person.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const endsWithin = 150_000;

const everyLaunch = 1_000;

const isRunning = (reply: Reply) => "state" in reply && ["opening", "waiting", "checking"].includes(reply.state);

const seconds = (ms: number) => Math.round(ms / 100) / 10;

const worldOf = async (label: string) => {
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])));
  closers.push(() => runtime.dispose());
  const site = await runtime.runPromise(FixtureSite);
  const root = scratch(`silent-chrome-${label}`);
  const chrome = await silentChrome(path.join(scratch("silent-chrome-executable"), "bin"));
  closers.push(async () => chrome.restore());
  const watch = watching();
  const engine = await connectEngineAt(root, chromeBrowser(root, watch.instrument), { chromes: chrome.chromes });
  closers.push(engine.stop);

  const windowOf = async (attempt: string) => {
    let reply = await engine.follow(attempt);
    for (const deadline = Date.now() + endsWithin; Date.now() < deadline && "state" in reply && reply.state === "opening"; reply = await engine.follow(attempt)) await Bun.sleep(50);
    const generation = watch.watched().at(-1);
    const page = generation?.made.at(-1);
    if (!("state" in reply) || reply.state !== "waiting" || generation === undefined || page === undefined) throw new Error(`No sign-in window opened: ${JSON.stringify(reply)}.\n${engine.logs.join("\n")}`);
    const at = { generation, page };
    await settles(async () => (await evaluateIn(at, "location.origin")) === site.origin, "The page of the sign-in window");
    return at;
  };

  const signsIn = async (attempt: string, silent = 0) => {
    const at = await windowOf(attempt);
    await evaluateIn(at, signedInAs("a"));
    chrome.silence(silent);
    const before = chrome.launches().length;
    await closeByPerson(at.generation, at.page);
    const phases: Array<readonly [state: string, at: number]> = [];
    const closed = Date.now();
    for (;;) {
      const reply = await engine.follow(attempt);
      const phase = "state" in reply ? reply.state : reply.error;
      if (phases.at(-1)?.[0] !== phase) phases.push([phase, seconds(Date.now() - closed)]);
      if (!isRunning(reply)) return { reply, phases, closed, checks: chrome.launches().slice(before) };
      if (Date.now() - closed > endsWithin) throw new Error(`The sign-in is still ${phase} after ${endsWithin} ms.`);
      await Bun.sleep(100);
    }
  };

  const lockedIn = (folder: string) => {
    const place = accountLayout(root, folder).root;
    if (!existsSync(place)) return [];
    return readdirSync(place, { recursive: true, withFileTypes: true }).flatMap((entry) => {
      if (!entry.isFile()) return [];
      const file = path.join(entry.parentPath, entry.name);
      try {
        closeSync(openSync(file, "r+"));
        return [];
      } catch (error) {
        return [`${path.relative(place, file)}: ${error instanceof Error && "code" in error ? String(error.code) : String(error)}`];
      }
    });
  };

  const unlockedAfter = async (folder: string, since: number) => {
    for (const deadline = Date.now() + endsWithin; Date.now() < deadline; await Bun.sleep(100)) if (lockedIn(folder).length === 0) return seconds(Date.now() - since);
    return "still locked";
  };

  const holders = async (folder: string) => holdersOf(process.platform, await Effect.runPromise(processTable()), accountLayout(root, folder).profile).holders.length;

  const goneAfter = async ({ pid }: Launch, since: number) => {
    for (const deadline = Date.now() + endsWithin; Date.now() < deadline; await Bun.sleep(50)) if (!alive(pid)) return seconds(Date.now() - since);
    return "still there";
  };

  const call = async (account: string) => {
    const at = Date.now();
    const answer = await answerOf(actionOver(engine.target, "tool call", { tool: "whoami", account, input: {} }));
    return { answer, took: seconds(Date.now() - at) };
  };

  return { root, engine, watch, chrome, signsIn, holders, lockedIn, unlockedAfter, goneAfter, call };
};

const report = (what: string, facts: object) => console.log(`MEASURED ${what} ${JSON.stringify(facts)}`);

const endOf = ({ reply }: { readonly reply: Reply }) => ("state" in reply ? reply.state : reply.error);

const errorOf = (reply: Reply) => ("state" in reply ? reply : reply.error);

describe.skipIf(process.platform === "darwin")("a Chrome that starts for the check after the sign-in and never answers", () => {
  test("leaves no process, and a new sign-in connects", async () => {
    const { root, engine, chrome, signsIn, holders, lockedIn, unlockedAfter, goneAfter } = await worldOf("add");
    const first = await signsIn(await engine.start({ integration }), everyLaunch);
    const [check] = first.checks;
    if (check === undefined) throw new Error("No Chrome started for the check.");
    const folders = foldersIn(root);
    const ended = Date.now();
    const locked = folders.flatMap(lockedIn);
    const unlocking = Promise.all(folders.map((folder) => unlockedAfter(folder, ended)));
    report("add, at the end", { phases: first.phases, reply: errorOf(first.reply), locked: locked.length, some: locked.slice(0, 5) });
    chrome.silence(0);
    const again = await signsIn(await engine.start({ integration }));
    const windowAgain = again.closed;
    const gone = await goneAfter(check, check.at);
    const left = await Promise.all(folders.map(holders));
    report("add", {
      phases: first.phases,
      reply: errorOf(first.reply),
      checksStarted: chrome.launches().filter(({ silent }) => silent).map(({ at }) => seconds(at - first.closed)),
      silentChromeLived: gone,
      endedAfter: seconds(ended - first.closed),
      unlockedAfterTheEnd: await unlocking,
      foldersAtTheEnd: folders.length,
      foldersLater: foldersIn(root).length,
      nextSignIn: { end: endOf(again), windowClosedAfter: seconds(windowAgain - ended) },
      left,
      logs: engine.logs.filter((line) => /chrome|sign-in/i.test(line)),
    });
    expect({ gone: typeof gone, left: left.every((count) => count === 0), again: endOf(again) }).toEqual({ gone: "number", left: true, again: "connected" });
  }, 400_000);

  test("leaves the saved account of a new sign-in usable, with its session", async () => {
    const { root, engine, watch, chrome, signsIn, goneAfter, call } = await worldOf("repair");
    const added = await signsIn(await engine.start({ integration }));
    if (!("account" in added.reply)) throw new Error(`The account did not connect: ${JSON.stringify(added.reply)}.`);
    const { account } = added.reply;
    const reading = watch.watched().at(-1);
    const page = reading?.made[0];
    if (reading === undefined || page === undefined) throw new Error("No Chrome reads for the account.");
    await evaluateIn({ generation: reading, page }, `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`);
    const repair = await signsIn(await engine.start({ account }), everyLaunch);
    chrome.silence(0);
    const [check] = repair.checks;
    const folders = foldersIn(root).length;
    const listed = (await engine.list()).accounts.map(({ state }) => state);
    const next = await call(account);
    const gone = check === undefined ? "no check" : await goneAfter(check, check.at);
    const later = await call(account);
    report("repair", { phases: repair.phases, reply: errorOf(repair.reply), checks: chrome.launches().map(({ at, silent }) => [seconds(at - repair.closed), silent]), silentChromeLived: gone, folders, listed, next, later, logs: engine.logs.filter((line) => /chrome|sign-in/i.test(line)) });
    expect(later.answer).toEqual(expect.objectContaining({ result: { id: "a" } }));
  }, 400_000);

  test("connects the account when the next Chrome answers", async () => {
    const { engine, chrome, signsIn } = await worldOf("next-answers");
    const first = await signsIn(await engine.start({ integration }), 1);
    report("the next answers", { phases: first.phases, reply: errorOf(first.reply), checks: chrome.launches().map(({ at, silent }) => [seconds(at - first.closed), silent]), logs: engine.logs.filter((line) => /chrome|sign-in/i.test(line)) });
    expect(endOf(first)).toBe("connected");
  }, 400_000);
});

test.skipIf(process.platform === "darwin")("a call of an assistant gets its answer although the Chrome that starts for it never answers", async () => {
  const { engine, chrome, signsIn, call, goneAfter } = await worldOf("read");
  const added = await signsIn(await engine.start({ integration }));
  if (!("account" in added.reply)) throw new Error(`The account did not connect: ${JSON.stringify(added.reply)}.`);
  const { account } = added.reply;
  const [reading] = added.checks;
  if (reading === undefined) throw new Error("No Chrome reads for the account.");
  process.kill(reading.pid, "SIGKILL");
  await Bun.sleep(1_000);
  chrome.silence(1);
  const before = chrome.launches().length;
  const first = call(account);
  await Bun.sleep(2_000);
  const beside = call(account);
  const answers = [await first, await beside];
  const [silent] = chrome.launches().slice(before);
  const later = await call(account);
  report("a call", { answers, later, launches: chrome.launches().slice(before).map(({ at, silent }) => [seconds(at - (chrome.launches()[before]?.at ?? 0)), silent]), silentChromeLived: silent === undefined ? "none" : await goneAfter(silent, silent.at), logs: engine.logs.filter((line) => /chrome/i.test(line)) });
  expect(answers.map(({ answer }) => answer)).toEqual([expect.objectContaining({ result: { id: "a" } }), expect.objectContaining({ result: { id: "a" } })]);
}, 400_000);
