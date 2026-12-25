import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { Effect, Layer, Logger, ManagedRuntime } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import { holdersOf, processTable } from "../../../../packages/browser/processes.ts";
import { accountLayout } from "../../../../packages/browser/profile.ts";
import { alive } from "../../../../packages/browser/test/support.ts";
import { chromeBrowser, connectEngineAt } from "../connect-engine.ts";
import { scratch } from "../harness.ts";
import { actionOver, integration, watching } from "../platform-engine.ts";
import { answerOf } from "../registered-accounts.ts";
import { foldersIn } from "../saved-accounts.ts";
import { silentChrome } from "../silent-chrome.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "./person.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const everyChrome = 1_000;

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

  const closedAfterSignIn = async (attempt: string, silent: number) => {
    await engine.waits(attempt);
    const generation = watch.watched().at(-1);
    const page = generation?.made.at(-1);
    if (generation === undefined || page === undefined) throw new Error(`No sign-in window opened.\n${engine.logs.join("\n")}`);
    await settles(async () => (await evaluateIn({ generation, page }, "location.origin")) === site.origin, "The page of the sign-in window");
    await evaluateIn({ generation, page }, signedInAs("a"));
    chrome.silence(silent);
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

  return { root, engine, chrome, closedAfterSignIn, signsIn, connected, left, call };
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
    const end = await engine.ends(attempt, 60_000);
    await settles(async () => !foldersIn(root).includes(folder), "The removal of the folder");
    const observed = { end, checks: checks().map(seenOf), left: await left(folder) };
    chrome.silence(0);
    const again = await connected();
    expect<unknown>({ ...observed, again }).toEqual({ end: { error: "SessionUnavailable", reason: "chromeSilent" }, checks: [silent, silent], left: 0, again: { account: expect.any(String), requests: expect.any(Number) } });
  }, 120_000);

  test("is replaced once for the calls of an assistant that wait for it, and each gets its answer", async () => {
    const { chrome, connected, call } = await worldOf("calls");
    const { account } = await connected();
    await settles(async () => chrome.launches().every(({ pid }) => !alive(pid)), "The end of every Chrome");
    const before = chrome.launches().length;
    chrome.silence(1);
    const answers = await Promise.all([call(account), call(account)]);
    const answer = expect.objectContaining({ result: { id: "a" } });
    expect({ answers, started: chrome.launches().slice(before).map(seenOf) }).toEqual({ answers: [answer, answer], started: [silent, answering] });
  }, 120_000);
});
