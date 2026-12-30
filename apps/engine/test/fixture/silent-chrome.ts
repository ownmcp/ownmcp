import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { type Clock, Duration, Effect, Layer, Logger, ManagedRuntime } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import { holdersOf, processTable } from "../../../../packages/browser/processes.ts";
import { accountLayout } from "../../../../packages/browser/profile.ts";
import { stopSteps } from "../../../../packages/browser/supervisor.ts";
import { removeOnceReleased } from "../../../../packages/browser/test/removal.ts";
import { alive } from "../../../../packages/browser/test/support.ts";
import { chromeBrowser, connectEngineAt } from "../connect-engine.ts";
import { scratch } from "../harness.ts";
import { actionOver, callAction, integration, passing, watching } from "../platform-engine.ts";
import { answerOf } from "../registered-accounts.ts";
import { foldersIn } from "../saved-accounts.ts";
import { silentChrome } from "../silent-chrome.ts";
import { behindFront } from "./harness.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "./person.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const everyChrome = 1_000;
const stepOfStop = Duration.toMillis(stopSteps.close);

const siteRunning = async () => {
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])));
  closers.push(() => runtime.dispose());
  return runtime.runPromise(FixtureSite);
};

const worldOf = async (label: string, clock?: Clock.Clock) => worldAt(label, await siteRunning(), clock);

const worldAt = async (label: string, site: Pick<FixtureSite["Service"], "origin" | "requestsOf">, clock?: Clock.Clock) => {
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

  const connected = async () => {
    const attempt = await engine.start({ integration });
    const { requests } = await closedAfterSignIn(attempt, 0);
    const end = await engine.ends(attempt, 60_000);
    if (!("account" in end)) throw new Error(`The account did not connect: ${JSON.stringify(end)}.`);
    return { account: end.account, requests: await requests() };
  };

  const left = async (folder: string) => holdersOf(process.platform, await Effect.runPromise(processTable()), accountLayout(root, folder).profile).holders.length;

  const call = (account: string, tool = "whoami", input = {}) => answerOf(actionOver(engine.target, "tool call", { tool, account, input }));

  const resting = () => settles(async () => chrome.launches().every(({ pid }) => !alive(pid)), "The end of every Chrome");

  const requestsOf = async () => Effect.runPromise(site.requestsOf("a"));

  return { root, engine, chrome, resting, requestsOf, closedAfterSignIn, connected, left, call };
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
    const time = passing();
    const { engine, closedAfterSignIn } = await worldOf("replaced", time.clock);
    const attempt = await engine.start({ integration });
    const { checks, requests } = await closedAfterSignIn(attempt, 1);
    await time.pass(20_000);
    const end = await engine.ends(attempt);
    expect({ end, checks: checks().map(seenOf), requests: await requests() }).toEqual({ end: expect.objectContaining({ state: "connected" }), checks: [silent, answering], requests: ordinary.requests });
  }, 120_000);

  test("twice after a sign-in ends the attempt with that reason and leaves no process and no folder, and a new sign-in connects", async () => {
    const time = passing();
    const { root, engine, chrome, closedAfterSignIn, connected, left } = await worldOf("twice", time.clock);
    const attempt = await engine.start({ integration });
    const { checks } = await closedAfterSignIn(attempt, everyChrome);
    const [folder] = foldersIn(root);
    if (folder === undefined) throw new Error("The sign-in has no folder.");
    const seconds = time.started(30_000);
    await time.pass(20_000);
    await settles(async () => checks().length === 2 && time.started(30_000) > seconds, "The second start of Chrome");
    time.skip(30_000);
    const end = await engine.ends(attempt);
    await settles(async () => !foldersIn(root).includes(folder), "The removal of the folder");
    const observed = { end, checks: checks().map(seenOf), left: await left(folder) };
    chrome.silence(0);
    const again = await connected();
    expect<unknown>({ ...observed, again }).toEqual({ end: { error: "SessionUnavailable", reason: "chromeSilent" }, checks: [silent, silent], left: 0, again: { account: expect.any(String), requests: expect.any(Number) } });
  }, 120_000);

  test("is replaced once for the calls of an assistant that wait for it, and each gets its answer", async () => {
    const time = passing();
    const { chrome, connected, resting, call } = await worldOf("calls", time.clock);
    const { account } = await connected();
    await resting();
    const before = chrome.launches().length;
    chrome.silence(1);
    const waiting = Promise.all([call(account), call(account)]);
    await time.pass(20_000);
    const answers = await waiting;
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

describe.skipIf(process.platform !== "darwin")("a Chrome of the sign-in window that never answers", () => {
  test("is replaced once, and the window opens", async () => {
    const time = passing();
    const { engine, chrome } = await worldOf("shown", time.clock);
    chrome.silence(1);
    const attempt = await engine.start({ integration });
    await time.pass(20_000);
    expect({ reply: await engine.waits(attempt), started: chrome.launches().map(seenOf) }).toEqual({ reply: expect.objectContaining({ state: "waiting" }), started: [silent, answering] });
  }, 120_000);
});

describe.skipIf(process.platform === "darwin")("a Chrome that needs its time", () => {
  const slowlyChecked = async ({ engine, chrome, closedAfterSignIn }: Awaited<ReturnType<typeof worldOf>>, time: ReturnType<typeof passing>, attempt: string) => {
    const { checks } = await closedAfterSignIn(attempt, 0, 2);
    await time.pass(20_000);
    await settles(async () => checks().length === 2, "The second start of Chrome");
    time.skip(28_000);
    chrome.release();
    const end = await engine.ends(attempt);
    return { end, started: checks().length };
  };

  test("of 28 s at each start still connects a new account, because the second one may take 30 s", async () => {
    const time = passing();
    const world = await worldOf("slow", time.clock);
    expect(await slowlyChecked(world, time, await world.engine.start({ integration }))).toEqual({ end: expect.objectContaining({ state: "connected" }), started: 2 });
  }, 120_000);

  test("of 28 s at each start still repairs a paused account", async () => {
    const time = passing();
    const world = await worldOf("repaired", time.clock);
    const { account } = await world.connected();
    const [folder = ""] = foldersIn(world.root);
    await callAction(world.engine.target, "account pause", { account });
    await world.resting();
    await removeOnceReleased(accountLayout(world.root, folder).root);
    expect(await slowlyChecked(world, time, await world.engine.start({ account }))).toEqual({ end: expect.objectContaining({ state: "connected" }), started: 2 });
  }, 120_000);

  test.each([
    ["of 28 s at each start", 0, 2],
    ["that is silent once", 1, 0],
  ] as const)("%s before the window opens still keeps a sign-in whose cookie has no end", async (way, silences, slow) => {
    const time = passing();
    const { engine, chrome, closedAfterSignIn } = await worldOf(`before-${way.replaceAll(" ", "-")}`, time.clock);
    chrome.silence(silences);
    chrome.hold(slow);
    const attempt = await engine.start({ integration });
    await time.pass(20_000);
    await settles(async () => chrome.launches().length === 2, "The second start of Chrome");
    if (slow > 0) time.skip(28_000);
    chrome.release();
    const { checks } = await closedAfterSignIn(attempt, 0);
    const end = await engine.ends(attempt);
    expect({ end, before: chrome.launches().length - checks().length, checks: checks().map(seenOf) }).toEqual({ end: expect.objectContaining({ state: "connected" }), before: 3, checks: [answering] });
  }, 120_000);

  test("opens the window after both starts before it stayed silent, and gives that window more than 20 s", async () => {
    const time = passing();
    const { engine, chrome } = await worldOf("window", time.clock);
    chrome.silence(2);
    chrome.hold(1);
    const attempt = await engine.start({ integration });
    const seconds = time.started(30_000);
    await time.pass(20_000);
    await settles(async () => time.started(30_000) > seconds, "The second start of Chrome");
    time.skip(30_000);
    await settles(async () => chrome.launches().length === 3, "The start of the window");
    await time.pass(60_000, 1, 25_000);
    chrome.release();
    expect({ reply: await engine.waits(attempt), started: chrome.launches().map(seenOf) }).toEqual({ reply: expect.objectContaining({ state: "waiting" }), started: [silent, silent, answering] });
  }, 120_000);

  test("opens the window of a repair in time although three starts before it stayed silent", async () => {
    const time = passing();
    const { engine, chrome, connected, resting } = await worldOf("silent-repair", time.clock);
    const { account } = await connected();
    await resting();
    const before = chrome.launches().length;
    chrome.silence(3);
    const attempt = await engine.start({ account });
    const seconds = time.started(30_000);
    await time.pass(20_000);
    await settles(async () => chrome.launches().length === before + 2, "The start of Chrome before the window");
    await time.pass(20_000);
    await settles(async () => time.started(30_000) > seconds, "The second start of Chrome before the window");
    time.skip(30_000);
    expect({ reply: await engine.waits(attempt), started: chrome.launches().slice(before).map(seenOf) }).toEqual({ reply: expect.objectContaining({ state: "waiting" }), started: [silent, silent, silent, answering] });
  }, 120_000);

  test("is not replaced once the person cancels the sign-in before its window opened, and no window opens", async () => {
    const time = passing();
    const { engine, chrome, resting } = await worldOf("cancelled", time.clock);
    chrome.silence(1);
    const attempt = await engine.start({ integration });
    await settles(async () => chrome.launches().length === 1, "The start of Chrome");
    const [begun, steps] = [chrome.begun(), time.started(stepOfStop)];
    const end = await engine.cancel(attempt);
    await settles(async () => time.started(stepOfStop) > steps, "The stop of the first Chrome");
    time.skip(20_000);
    await resting();
    await engine.stop();
    expect({ end, begun: chrome.begun() - begun, started: chrome.launches().map(seenOf) }).toEqual({ end: expect.objectContaining({ state: "cancelled" }), begun: 0, started: [silent] });
  }, 120_000);
});

describe.skipIf(process.platform === "darwin")("a wait of the site that counts for a new sign-in only since its Chrome starts silently", () => {
  test.each(["before the window", "after the window"] as const)("%s, is the answer to the sign-in, and no second Chrome starts", async (place) => {
    const time = passing();
    const seen = await behindFront(async (front, site) => {
      const { engine, chrome, connected, resting, closedAfterSignIn, call } = await worldAt(`wait-${place.replaceAll(" ", "-")}`, { origin: `http://127.0.0.1:${fixedPorts.origin}`, requestsOf: site.requestsOf }, time.clock);
      const { account } = await connected();
      const limited = { matches: (_: string, url: URL) => url.pathname === "/api/conversations/c-1", answer: () => new Response(null, { status: 429, headers: { "retry-after": "600" } }) };
      const answer = await front.during(limited, () => call(account, "get_conversation", { id: "c-1" }));
      await callAction(engine.target, "account disconnect", { account });
      await resting();
      if (place === "before the window") chrome.silence(1);
      const before = chrome.launches().length;
      const attempt = await engine.start({ integration });
      const launches = place === "before the window" ? () => chrome.launches().slice(before) : (await closedAfterSignIn(attempt, 1)).checks;
      await settles(async () => launches().length === 1, "The silent start of Chrome");
      await callAction(engine.target, "account delete-data", { account, classes: ["mirror", "browser"] });
      await time.pass(20_000);
      const end = await engine.ends(attempt);
      return { answer, end: "error" in end ? end.error : end.state, started: launches().map(seenOf) };
    });
    expect(seen).toEqual({ answer: "Cooldown", end: "Cooldown", started: [silent] });
  }, 120_000);
});
