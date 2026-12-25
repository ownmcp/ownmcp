import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import path from "node:path";
import { type Clock, Duration, Effect, Layer, Logger, ManagedRuntime } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import { holdersOf, processTable } from "../../../../packages/browser/processes.ts";
import { accountLayout } from "../../../../packages/browser/profile.ts";
import { stopSteps } from "../../../../packages/browser/supervisor.ts";
import { alive } from "../../../../packages/browser/test/support.ts";
import { chromeBrowser, connectEngineAt } from "../connect-engine.ts";
import { scratch } from "../harness.ts";
import { actionOver, callAction, integration, passing, watching } from "../platform-engine.ts";
import { answerOf } from "../registered-accounts.ts";
import { foldersIn } from "../saved-accounts.ts";
import { silentChrome } from "../silent-chrome.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "./person.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const everyChrome = 1_000;
const stepOfStop = Duration.toMillis(stopSteps.close);

const worldOf = async (label: string, clock?: Clock.Clock) => {
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])));
  closers.push(() => runtime.dispose());
  const site = await runtime.runPromise(FixtureSite);
  const root = scratch(`silent-chrome-${label}`);
  const chrome = await silentChrome(path.join(scratch("silent-chrome-executable"), "bin"));
  closers.push(async () => chrome.restore());
  const watch = watching();
  const engine = await connectEngineAt(root, chromeBrowser(root, watch.instrument), { chromes: chrome.chromes, ...(clock === undefined ? {} : { clock }) });
  closers.push(engine.stop);

  const closedAfterSignIn = async (attempt: string, silent: number, held = 0) => {
    await engine.waits(attempt);
    const generation = watch.watched().at(-1);
    const page = generation?.made.at(-1);
    if (generation === undefined || page === undefined) throw new Error(`No sign-in window opened.\n${engine.logs.join("\n")}`);
    await settles(async () => (await evaluateIn({ generation, page }, "location.origin")) === site.origin, "The page of the sign-in window");
    await evaluateIn({ generation, page }, signedInAs("a"));
    chrome.silence(silent);
    chrome.hold(held);
    const before = chrome.launches().length;
    const requests = await Effect.runPromise(site.requestsOf("a"));
    await closeByPerson(generation, page);
    return { checks: () => chrome.launches().slice(before), requests: async () => (await Effect.runPromise(site.requestsOf("a"))) - requests };
  };

  const signsIn = async (silent = 0) => {
    const attempt = await engine.start({ integration });
    const { checks, requests } = await closedAfterSignIn(attempt, silent);
    return { end: await engine.ends(attempt, 60_000), checks: checks(), requests: await requests() };
  };

  const connected = async () => {
    const { end, requests } = await signsIn();
    if (!("account" in end)) throw new Error(`The account did not connect: ${JSON.stringify(end)}.`);
    return { account: end.account, requests };
  };

  const left = async (folder: string) => holdersOf(process.platform, await Effect.runPromise(processTable()), accountLayout(root, folder).profile).holders.length;

  const call = (account: string) => answerOf(actionOver(engine.target, "tool call", { tool: "whoami", account, input: {} }));

  const resting = () => settles(async () => chrome.launches().every(({ pid }) => !alive(pid)), "The end of every Chrome");

  const requestsOf = async () => Effect.runPromise(site.requestsOf("a"));

  return { root, engine, chrome, resting, requestsOf, closedAfterSignIn, signsIn, connected, left, call };
};

const seenOf = ({ silent, beside }: { readonly silent: boolean; readonly beside: number }) => ({ silent, beside });

const [silent, answering] = [
  { silent: true, beside: 0 },
  { silent: false, beside: 0 },
];

describe.skipIf(process.platform === "darwin")("a Chrome that starts without a window and never answers", () => {
  test("is replaced once after a sign-in, and the account connects with the requests of an ordinary check", async () => {
    const ordinary = await (await worldOf("ordinary")).connected();
    for (const close of closers.splice(0).reverse()) await close();
    const { signsIn } = await worldOf("replaced");
    const { end, checks, requests } = await signsIn(1);
    expect({ end, checks: checks.map(seenOf), requests }).toEqual({ end: expect.objectContaining({ state: "connected" }), checks: [silent, answering], requests: ordinary.requests });
  }, 120_000);

  test("twice after a sign-in ends the attempt with that reason and leaves no process and no folder, and a new sign-in connects", async () => {
    const { root, engine, chrome, closedAfterSignIn, connected, left } = await worldOf("twice");
    const attempt = await engine.start({ integration });
    const { checks } = await closedAfterSignIn(attempt, everyChrome);
    const [folder] = foldersIn(root);
    if (folder === undefined) throw new Error("The sign-in has no folder.");
    const end = await engine.ends(attempt, 75_000);
    await settles(async () => !foldersIn(root).includes(folder), "The removal of the folder");
    const observed = { end, checks: checks().map(seenOf), left: await left(folder) };
    chrome.silence(0);
    const again = await connected();
    expect<unknown>({ ...observed, again }).toEqual({ end: { error: "SessionUnavailable", reason: "chromeSilent" }, checks: [silent, silent], left: 0, again: { account: expect.any(String), requests: expect.any(Number) } });
  }, 150_000);

  test("is replaced once for the calls of an assistant that wait for it, and each gets its answer", async () => {
    const { chrome, connected, resting, call } = await worldOf("calls");
    const { account } = await connected();
    await resting();
    const before = chrome.launches().length;
    chrome.silence(1);
    const answers = await Promise.all([call(account), call(account)]);
    const answer = expect.objectContaining({ result: { id: "a" } });
    expect({ answers, started: chrome.launches().slice(before).map(seenOf) }).toEqual({ answers: [answer, answer], started: [silent, answering] });
  }, 120_000);

  test("is not replaced once the person paused the account, and the waiting call says so without a request to the site", async () => {
    const time = passing();
    const { engine, chrome, connected, resting, requestsOf, call } = await worldOf("paused", time.clock);
    const { account } = await connected();
    await resting();
    const [before, requests] = [chrome.launches().length, await requestsOf()];
    chrome.silence(1);
    const waiting = call(account);
    await settles(async () => chrome.launches().length > before, "The start of Chrome");
    const pausing = callAction(engine.target, "account pause", { account });
    await settles(async () => (await engine.list()).accounts.some(({ selector, state }) => selector === account && state === "paused"), "The pause");
    await time.pass(20_000);
    const answer = await waiting;
    await pausing;
    expect({ answer, started: chrome.launches().slice(before).map(seenOf), requests: (await requestsOf()) - requests }).toEqual({ answer: "AccountPaused", started: [silent], requests: 0 });
  }, 120_000);

  test("is not replaced once the engine stops", async () => {
    const time = passing();
    const { engine, chrome, connected, resting, call } = await worldOf("stopped", time.clock);
    const { account } = await connected();
    await resting();
    const before = chrome.launches().length;
    chrome.silence(everyChrome);
    const waiting = Promise.allSettled([call(account)]);
    await settles(async () => chrome.launches().length > before, "The start of Chrome");
    const [begun, steps] = [chrome.begun(), time.started(stepOfStop)];
    const stopping = engine.stop();
    await settles(async () => time.started(stepOfStop) > steps, "The stop of the first Chrome");
    time.skip(20_000);
    await stopping;
    await waiting;
    expect({ begun: chrome.begun() - begun, started: chrome.launches().slice(before).map(seenOf) }).toEqual({ begun: 0, started: [silent] });
  }, 120_000);
});

describe.skipIf(process.platform === "darwin")("a Chrome that needs its time", () => {
  const slowlyChecked = async ({ engine, chrome, closedAfterSignIn }: Awaited<ReturnType<typeof worldOf>>, time: ReturnType<typeof passing>, attempt: string) => {
    const { checks } = await closedAfterSignIn(attempt, 0, 2);
    await time.pass(20_000);
    await settles(async () => checks().length === 2, "The second start of Chrome");
    time.skip(22_000);
    chrome.release();
    const end = await engine.ends(attempt);
    return { end, started: checks().length };
  };

  test("of 22 s at each start still connects a new account, because the second one may take 30 s", async () => {
    const time = passing();
    const world = await worldOf("slow", time.clock);
    expect(await slowlyChecked(world, time, await world.engine.start({ integration }))).toEqual({ end: expect.objectContaining({ state: "connected" }), started: 2 });
  }, 120_000);

  test("of 22 s at each start still repairs a paused account", async () => {
    const time = passing();
    const world = await worldOf("repaired", time.clock);
    const { account } = await world.connected();
    const [folder = ""] = foldersIn(world.root);
    await callAction(world.engine.target, "account pause", { account });
    await world.resting();
    rmSync(accountLayout(world.root, folder).root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    expect(await slowlyChecked(world, time, await world.engine.start({ account }))).toEqual({ end: expect.objectContaining({ state: "connected" }), started: 2 });
  }, 120_000);

  test("is given up after 20 s before a sign-in, and has 45 s for the window of the sign-in", async () => {
    const time = passing();
    const { engine, chrome } = await worldOf("window", time.clock);
    chrome.silence(1);
    chrome.hold(1);
    const attempt = await engine.start({ integration });
    await time.pass(20_000);
    await settles(async () => chrome.launches().length === 2, "The start of the window");
    await time.pass(60_000, 1, 45_000);
    chrome.release();
    expect({ reply: await engine.waits(attempt), started: chrome.launches().map(seenOf) }).toEqual({ reply: expect.objectContaining({ state: "waiting" }), started: [silent, answering] });
  }, 120_000);
});
