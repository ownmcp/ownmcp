import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Layer, Logger, ManagedRuntime, Schema } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import { chromeBrowser, connectEngineAt } from "../connect-engine.ts";
import { siteRecipeWith } from "../edited-recipe.ts";
import { scratch } from "../harness.ts";
import { actionOver, callAction, grantOver, integration, mcpAt, type Watched, watching } from "../platform-engine.ts";
import { answerOf, closeAll } from "../registered-accounts.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "./person.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await closeAll();
  for (const close of closers.splice(0).reverse()) await close();
});

const origin = `http://127.0.0.1:${fixedPorts.origin}`;

const asked = ["status", "to", "start", "delay", "beats", "on", "after"] as const;

const text = { type: "string" };

const pageOf = (path: string, field: string) => ({
  origin,
  path,
  input: { type: "object", properties: { [field]: text, ...Object.fromEntries(asked.map((name) => [name, text])) }, required: [field] },
  request: { query: asked.map((name) => ({ name, value: `{${name}}` })), slots: Object.fromEntries([field, ...asked].map((name) => [name, { from: "input", field: name }])) },
  class: "read",
  route: "pages",
  weight: 1,
  page: { regions: { main: { select: "main", characters: 10_000 } } },
});

const recipe = siteRecipeWith({
  pages: { person: pageOf("/reading/people/{person}", "person"), leaving: pageOf("/reading/leaving/{way}", "way") },
  "tools.read_person": { description: "Reads the page of a person.", task: { kind: "page", page: "person" } },
  "tools.read_leaving": { description: "Reads a page that leads elsewhere.", task: { kind: "page", page: "leaving" } },
  "limits.routes.pages": { perMinute: 1_000 },
  "auth.signedOut": [{ location: "/login" }],
  "auth.checkpoint": [{ location: "/checkpoint/challenge" }],
});

const Targets = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, url: Schema.String, subtype: Schema.optionalKey(Schema.String) })) });

const readingOf = async ({ chrome, made }: Watched) =>
  Schema.decodeUnknownSync(Targets)(await Effect.runPromise(chrome.call("Target.getTargets", { filter: [{}] }))).targetInfos.filter(({ targetId, type, subtype }) => subtype === undefined && (type === "page" || made.includes(targetId)));

const worldOf = async (label: string, profiles: ReadonlyArray<string> = ["default"]) => {
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])));
  closers.push(() => runtime.dispose());
  const site = await runtime.runPromise(FixtureSite);
  const root = scratch(`pages-${label}`);
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: profiles.map((id) => ({ id, desktopControl: false })) }));
  const watch = watching();
  const engine = await connectEngineAt(root, chromeBrowser(root, watch.instrument), { chromes: "installed", recipes: new Map([[integration, recipe]]) });
  closers.push(engine.stop);

  const windowOf = async (attempt: string) => {
    await engine.waits(attempt);
    const generation = watch.watched().at(-1);
    const page = generation?.made.at(-1);
    if (generation === undefined || page === undefined) throw new Error(`No sign-in window opened.\n${engine.logs.join("\n")}`);
    await settles(async () => (await evaluateIn({ generation, page }, "location.origin")) === site.origin, "The page of the sign-in window");
    return { generation, page };
  };

  const signsIn = async (attempt: string) => {
    const at = await windowOf(attempt);
    await evaluateIn(at, signedInAs("a"));
    await closeByPerson(at.generation, at.page);
    const end = await engine.ends(attempt, 60_000);
    if (!("account" in end) || end.account === undefined) throw new Error(`The account did not connect: ${JSON.stringify(end)}.`);
    return end.account;
  };

  const account = await signsIn(await engine.start({ integration }));
  const call = (tool: string, input = {}) => answerOf(actionOver(engine.target, "tool call", { tool, account, input }));
  const reads = (input = {}) => call("read_person", { person: "tamsin-vale", ...input });

  const reading = () => {
    const generation = watch.watched().findLast(({ stopped }) => !stopped);
    if (generation === undefined) throw new Error("No Chrome reads for the account.");
    return generation;
  };
  const firstTab = async () => {
    const generation = reading();
    const [tab] = (await readingOf(generation)).filter(({ url }) => url === `${site.origin}/`);
    if (tab === undefined) throw new Error("The first tab is gone.");
    return { pid: generation.pid, tab: tab.targetId, document: await evaluateIn({ generation, page: tab.targetId }, "performance.timeOrigin") };
  };
  const signedOut = async () => evaluateIn({ generation: reading(), page: (await firstTab()).tab }, `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`);
  const openPage = async () => {
    const generation = reading();
    let page: string | undefined;
    await settles(async () => (page = (await readingOf(reading())).find(({ url }) => url.includes("/reading/"))?.targetId) !== undefined, "The page of the read");
    return { generation, page: page ?? "" };
  };
  const left = async () => (await readingOf(reading())).flatMap(({ url }) => ([site.origin, site.transportOrigin].some((own) => url === `${own}/`) ? [] : [url]));
  const stateNow = async () => (await engine.list()).accounts.find(({ selector }) => selector === account)?.state;
  const arrived = async (path: string) => (await Effect.runPromise(site.arrivals)).filter((arrival) => arrival.path === path).map(({ at }) => at);

  const documents = async () => (await Effect.runPromise(site.arrivals)).flatMap(({ path: at, destination, time }) => (destination === "document" && at.startsWith("/reading/") ? [time] : []));
  const assistant = async (profile: string) => {
    await grantOver(engine.target, { principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel: "read" }, newTools: "level", known: [], entries: [] }, [account]);
    const client = await mcpAt(engine.target, profile);
    closers.push(async () => void client.close());
    return async (input: { readonly [key: string]: string }) => JSON.stringify((await client.called("read_person", { account, ...input })).result ?? {});
  };

  return { site, engine, watch, account, call, reads, windowOf, firstTab, signedOut, openPage, left, stateNow, arrived, documents, assistant };
};

const textIn = (answer: Awaited<ReturnType<typeof answerOf>>) => (typeof answer === "object" && answer !== null && "result" in answer ? String(Reflect.get(Object(answer.result), "text")) : answer);

const timed = async <A>(work: Promise<A>) => {
  const from = Date.now();
  const value = await work;
  return { value, within: (most: number) => Date.now() - from <= most };
};

describe("a tool that reads a page of a signed-in account", () => {
  test("as the first call of its Chrome holds the cards that arrive after 3 s, and reads as the account", async () => {
    const { reads, left, call } = await worldOf("late");
    const answer = textIn(await reads({ delay: "3000" }));
    expect({ signedIn: String(answer).includes("Seen by Ada"), cards: String(answer).includes("Experience"), left: await left(), next: await call("whoami") }).toEqual({ signedIn: true, cards: true, left: [], next: expect.objectContaining({ result: { id: "a" } }) });
  }, 120_000);

  test("leaves the first tab, its document and its Chrome as they are after 50 calls, and no second tab", async () => {
    const { call, reads, firstTab, left } = await worldOf("fifty");
    await call("whoami");
    const before = await firstTab();
    const answers = new Set<string>();
    for (let count = 0; count < 50; count += 1) answers.add(typeof (await reads()));
    expect({ answers: [...answers], after: await firstTab(), left: await left() }).toEqual({ answers: ["object"], after: before, left: [] });
  }, 300_000);

  test.each([
    ["the sign-in page", { status: "302", to: "/login" }, "SignedOut", "signedOut"],
    ["a security check", { status: "302", to: "/checkpoint/challenge" }, "AccountCheckpoint", "checkpoint"],
    ["429", { status: "429" }, "Cooldown", "active"],
    ["404", { status: "404" }, "NotFound", "active"],
  ] as const)("names %s within 8 s, and the account has the state that a request gives it", async (_name, input, error, state) => {
    const { reads, call, stateNow } = await worldOf(`named-${error.toLowerCase()}`);
    await call("whoami");
    const { value: answer, within } = await timed(reads(input));
    expect({ answer, soon: within(8_000), state: await stateNow() }).toEqual({ answer: error, soon: true, state } as never);
  }, 120_000);

  test.each(["location", "tab"] as const)("sends no request to another origin when its page leaves by %s", async (way) => {
    const { call, left, arrived } = await worldOf(`leaves-${way}`);
    await call("read_leaving", { way, on: "load", after: "100" });
    expect({ arrived: await arrived("/reading/arrived"), left: await left(), next: await call("whoami") }).toEqual({ arrived: [], left: [], next: expect.objectContaining({ result: { id: "a" } }) });
  }, 120_000);

  test("reads two pages asked for at once one after the other, in one second tab at a time", async () => {
    const { call, reads, left } = await worldOf("two");
    await call("whoami");
    let done = false;
    const both = Promise.all([reads({ delay: "1000" }), reads({ delay: "1000" })]).finally(() => (done = true));
    let most = 0;
    while (!done) most = Math.max(most, (await left()).length);
    expect({ answers: (await both).map((answer) => typeof answer), most, left: await left() }).toEqual({ answers: ["object", "object"], most: 1, left: [] });
  }, 120_000);

  test("ends at once when the sign-in window opens, also while it waits for the one before, and the window opens", async () => {
    const { engine, account, call, reads, openPage, signedOut, windowOf } = await worldOf("window");
    await call("whoami");
    const answers = Promise.all([reads({ delay: "12000" }), reads({ delay: "12000" })]);
    const { generation } = await openPage();
    await signedOut();
    const { value, within } = await timed(Promise.all([answers, engine.start({ account })]));
    const ended = within(5_000);
    const opened = await windowOf(value[1]);
    expect({ answers: value[0], ended, another: opened.generation.pid !== generation.pid }).toEqual({ answers: ["SessionUnavailable", "SessionUnavailable"], ended: true, another: true });
  }, 120_000);

  test("ends at once when the person pauses the account, also while it waits for the one before", async () => {
    const { engine, account, call, reads, openPage } = await worldOf("pause");
    await call("whoami");
    const answers = Promise.all([reads({ delay: "12000" }), reads({ delay: "12000" })]);
    await openPage();
    const { value, within } = await timed(Promise.all([answers, callAction(engine.target, "account pause", { account })]));
    expect({ answers: value[0], ended: within(5_000) }).toEqual({ answers: ["AccountPaused", "AccountPaused"], ended: true });
  }, 120_000);

  test("loads one page at a time for three calls of two assistants", async () => {
    const { call, assistant, documents } = await worldOf("turns", ["default", "second"]);
    await call("whoami");
    const [first, second] = [await assistant("default"), await assistant("second")];
    const delay = "3000";
    const answers = await Promise.all([first({ person: "tamsin-vale", delay }), first({ person: "bram-tollund", delay }), second({ person: "tamsin-vale", delay })]);
    const times = await documents();
    expect({ read: answers.map((answer) => answer.includes("Experience")), pauses: times.slice(1).map((time, index) => time - (times[index] ?? time) >= 3_000) }).toEqual({ read: [true, true, true], pauses: [true, true] });
  }, 120_000);

  test("ends when somebody closes its tab, and the next one works in the same Chrome", async () => {
    const { call, reads, openPage, firstTab } = await worldOf("closed");
    await call("whoami");
    const before = await firstTab();
    const answer = reads({ beats: "1" });
    const { generation, page } = await openPage();
    await Effect.runPromise(generation.chrome.call("Target.closeTarget", { targetId: page }));
    const { value, within } = await timed(answer);
    expect({ answer: value, ended: within(3_000), next: typeof (await reads()), after: await firstTab() }).toEqual({ answer: "SessionUnavailable", ended: true, next: "object", after: before });
  }, 120_000);

  test("ends with its own error when its page stands still, and the next one works in the same Chrome", async () => {
    const { call, reads, openPage, firstTab } = await worldOf("hanging");
    await call("whoami");
    const before = await firstTab();
    const answer = reads({ beats: "1" });
    await evaluateIn(await openPage(), "setTimeout(() => { for (;;); }, 0); true");
    expect({ answer: await answer, next: typeof (await reads()), after: await firstTab() }).toEqual({ answer: "NetworkUnavailable", next: "object", after: before });
  }, 120_000);
});
