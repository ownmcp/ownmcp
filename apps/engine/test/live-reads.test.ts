import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Refused as ChromeRefuses, NoAnswer, PipeEnded } from "@ownmcp.dev/browser/errors";
import type { Event, Generation } from "@ownmcp.dev/browser/supervisor";
import { AccountPaused, type Executor, type SessionRequest, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Admitted } from "@ownmcp.dev/core/journal";
import { Duration, Effect, Layer, Option, PubSub, Result } from "effect";
import { AccountLease, noPause, type SignInPause } from "../src/dispatch.ts";
import { siteRecipeWith } from "./edited-recipe.ts";
import { openFolder, ownKeys, removeFolder } from "./live-folder.ts";
import { forget, makeWatch, namesIn, pauseAfter, readsIn, reasonOf, restAfter, shapeOf, valueAt, type Watch } from "./live-reads.ts";
import { fileCredentials, keyFile } from "./mirror-start.ts";
import { fixtureRecipe } from "./platform-engine.ts";

const directories: Array<string> = [];

afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = realpathSync(mkdtempSync(path.join(process.platform === "win32" ? homedir() : tmpdir(), "ownmcp-live-")));
  directories.push(directory);
  return directory;
};

const refusalOf = (work: () => unknown) => {
  try {
    work();
    return "accepted";
  } catch (error) {
    return error instanceof Error ? error.message : "no error";
  }
};

const listed = (...reads: ReadonlyArray<object>) => refusalOf(() => readsIn(fixtureRecipe, JSON.stringify(reads)));

const get = { tool: "get_conversation", input: { id: "c-1" } };

describe("the file with the reads", () => {
  test("takes 10 reads, and names an eleventh, a write, an unknown tool, a broken list and each status that always ends a run, without a value of the file", () => {
    expect({
      ten: listed(...Array.from({ length: 10 }, () => get)),
      eleven: listed(...Array.from({ length: 11 }, () => get)),
      missing: listed({ ...get, also: [404] }),
      write: listed(get, { tool: "send_message", input: { conversation: "c-1", text: "secret" } }),
      unknown: listed({ tool: "secret", input: {} }),
      broken: refusalOf(() => readsIn(fixtureRecipe, '[{ "tool": "get_conversation", "input": "secret" }]')),
      empty: listed(),
      ends: [401, 403, 429, 999].map((status) => listed({ ...get, also: [404, status] })),
    }).toEqual({
      ten: "accepted",
      eleven: "The file holds 11 reads. A run sends at most 10.",
      missing: "accepted",
      write: "Read 2 is a write. This program only reads.",
      unknown: "Read 1 names no tool of the recipe.",
      broken: 'The file holds no list of reads such as [{ "tool": "...", "input": {} }].',
      empty: 'The file holds no list of reads such as [{ "tool": "...", "input": {} }].',
      ends: [401, 403, 429, 999].map((status) => `Read 1 expects the status ${status}. The program always ends there.`),
    });
  });

  test("a read takes a value from the result of a read before it, by names and places, and from no other read", () => {
    const from = (read: number) => ({ ...get, from: { id: { read, at: ["messages", -1, "id"] } } });
    const later = (index: number) => `Read ${index} takes a value from a read that does not come before it.`;
    const result = { messages: [{ id: "m-1" }, { id: "m-2" }] };
    expect({
      reads: [listed(get, from(1)), listed(get, from(2)), listed(from(1), get), listed(get, from(0))],
      values: [["messages", -1, "id"], ["messages", 0, "id"], ["messages", 2, "id"], ["messages", "id"], ["other", 0], [0]].map((at) => valueAt(result, at)),
    }).toEqual({ reads: ["accepted", later(2), later(1), later(2)], values: ["m-2", "m-1", undefined, undefined, undefined, undefined] });
  });

  test("a read waits for the requests of the one before at the pace of the recipe, 30 a minute", () => {
    expect(["get_conversation", "read_conversation", "list_conversation_details"].map((tool) => pauseAfter(fixtureRecipe, tool))).toEqual([2_000, 4_000, 6_000]);
  });

  test("a read waits as long as a person reads, 30 to 90 seconds, and longer when the recipe asks for it", () => {
    const slow = { ...fixtureRecipe, document: { ...fixtureRecipe.document, limits: { ...fixtureRecipe.document.limits, routes: { ...fixtureRecipe.document.limits.routes, api: { perMinute: 1 } } } } };
    expect([0, 0.5, 1].map((random) => restAfter(fixtureRecipe, "get_conversation", () => random))).toEqual([30_000, 60_000, 90_000]);
    expect(restAfter(slow, "read_conversation", () => 0)).toBe(120_000);
  });
});

test("the shape of a reply holds paths, types and counts, names the fields of the recipe and of the file alone, and hides a handle, a first name and an id", () => {
  const reply = { conversation: { messages: [{ text: "hi", place: "Bonn" }, { text: null, place: "Ulm" }] }, members: { adalovelace: { id: "a" }, Ada: { id: "b" }, ACoAAB1xYz: { id: "c" }, "urn:li:7": { id: "d" } } };
  expect(shapeOf(reply, namesIn(fixtureRecipe, ["members"]))).toEqual([
    ". object 1",
    ".conversation object 1",
    ".conversation.messages array 1",
    ".conversation.messages[] object 2",
    ".conversation.messages[].text string 1",
    ".conversation.messages[].<key> string 2",
    ".conversation.messages[].text null 1",
    ".members object 1",
    ".members.<key> object 4",
    ".members.<key>.id string 4",
  ]);
});

test("a text that an earlier read gave is counted under the place it stood at, not shown", () => {
  expect(shapeOf([{ id: "u-1" }, { id: "u-2" }, { id: "u-1" }], namesIn(fixtureRecipe), new Map([["u-1", "read 1 .id"]]))).toEqual([". array 1", "[] object 3", "[].id string (read 1 .id) 2", "[].id string 1"]);
});

test("a failure is named by its tag or its class, never by its text", () => {
  expect([reasonOf({ _tag: "EngineFenced", reason: "secret" }), reasonOf(new TypeError("secret")), reasonOf({ _tag: "a secret text" }), reasonOf("secret")]).toEqual(["EngineFenced", "TypeError", "object", "string"]);
});

describe("the watch over the requests of an account", () => {
  const known: Array<number> = [];
  const request: SessionRequest = { account: "a", operation: "getConversation", method: "GET", url: "https://site.example/one", heard: ({ status }) => Effect.sync(() => void known.push(status)) };
  const reply = (status: number) => ({ status, headers: {}, body: "{}" });
  const watched = (also: ReadonlyArray<number>) => {
    const watch = makeWatch(fixtureRecipe, () => undefined);
    watch.begin(also, new Set());
    let sent = 0;
    const executor = (statuses: ReadonlyArray<number>): Executor => {
      const every = ({ unpaused = Effect.void, heard = () => Effect.void }: SessionRequest) =>
        Effect.as(
          Effect.forEach(statuses, (status) => Effect.andThen(unpaused, Effect.andThen(Effect.sync(() => void (sent += 1)), heard(reply(status))))),
          reply(200),
        );
      return { prepare: (given) => Effect.asVoid(every(given)), read: every, write: every };
    };
    const read = (statuses: ReadonlyArray<number>) => Effect.runSync(Effect.result(watch.over("a", executor(statuses)).read(request)));
    return { watch, read, executor, sent: () => sent };
  };

  test.each([401, 403, 404, 429, 500, 999])("a %d in the middle of a read lets none of its further requests out, nor a later read", (status) => {
    const { watch, read, sent } = watched([]);
    const during = read([200, status, 200, 200]);
    const after = read([200]);
    expect({ during: Result.isFailure(during) && during.failure, after: Result.isFailure(after) && after.failure, sent: sent(), reason: watch.stopped() }).toEqual({
      during: new AccountPaused({ account: "a" }),
      after: new AccountPaused({ account: "a" }),
      sent: 2,
      reason: `the site answered ${status}`,
    });
  });

  test("a status that the file does not name ends the run also in a read that names another one", () => {
    const { watch, read, sent } = watched([404]);
    const ended = [read([200, 403, 200]), read([200])].map((result) => Result.isFailure(result));
    expect({ ended, met: watch.met(), sent: sent(), reason: watch.stopped() }).toEqual({ ended: [true, true], met: false, sent: 2, reason: "the site answered 403" });
  });

  test("the check after the sign-in keeps to the wait of the site, and a page that did not open is not asked for again", async () => {
    const [pause, pauses]: [SignInPause, Array<SignInPause | undefined>] = [{ ...noPause }, []];
    const lease = AccountLease.of({
      leaseOf: () => ({ acquire: () => Effect.never }),
      window: () => Effect.never,
      recording: () => Effect.never,
      siteRecording: () => Effect.never,
      identify: (account, given) => Effect.suspend(() => (pauses.push(given), Effect.fail(new SessionUnavailable({ account })))),
      forget: () => Effect.void,
      rest: () => Effect.void,
      retire: () => Effect.void,
      renew: () => Effect.void,
      fork: () => Effect.never,
    });
    const watch = makeWatch(fixtureRecipe, () => undefined);
    const identify = Effect.flatMap(AccountLease, ({ identify }) => Effect.exit(identify("a", pause)));
    await Effect.runPromise(Effect.andThen(identify, identify).pipe(Effect.provide(watch.lease.pipe(Layer.provide(Layer.succeed(AccountLease)(lease))))));
    expect({ asked: pauses.length, waits: pauses[0] === pause, reason: watch.stopped() }).toEqual({ asked: 1, waits: true, reason: "the page of the site did not open: SessionUnavailable" });
  });

  test("an expected status lets the read go on, the engine learns of every reply, and a write never leaves", () => {
    known.length = 0;
    const { watch, read, executor, sent } = watched([404]);
    const passed = Result.isSuccess(read([200, 404, 200]));
    const over = watch.over("a", executor([200]));
    const writing = Effect.provideService(over.write(request), Admitted, { claim: "c-1", account: "a" });
    const refused = [Result.isFailure(Effect.runSync(Effect.result(over.prepare(request)))), Result.isFailure(Effect.runSync(Effect.result(writing)))];
    expect({ passed, known, refused, sent: sent(), stopped: watch.stopped() }).toEqual({ passed: true, known: [200, 404, 200], refused: [true, true], sent: 3, stopped: undefined });
  });
});

describe("the watch over the commands to Chrome", () => {
  const request = { expression: "a request of the engine", contextId: 7, awaitPromise: true, returnByValue: true };
  const poll = { expression: "a look at the page", awaitPromise: true, returnByValue: true };
  const site = "https://site.example/";
  const answered = (page: unknown) => ({ result: { value: page } });
  const opened = (targetInfo: object): Event => ({ method: "Target.targetCreated", params: { targetInfo: { targetId: "of the site", type: "page", url: "", ...targetInfo } } });
  const over = <A>(pageOf: (page: string, expression: unknown) => unknown, work: (call: Generation["call"], happens: (event: Event) => Effect.Effect<void>, watch: Watch) => Effect.Effect<A>, lost = "", opensWithin?: number, recipe = fixtureRecipe) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const watch = makeWatch(recipe, () => undefined, opensWithin);
          const reached: Array<{ readonly method: string; readonly params: object | undefined; readonly sessionId: string | undefined }> = [];
          let made = 0;
          const events = yield* PubSub.unbounded<Event>();
          const targetIn = (params: object | undefined) => String(params === undefined ? undefined : Reflect.get(params, "targetId"));
          const replies: { readonly [method: string]: (params: object | undefined) => unknown } = {
            "Target.attachToTarget": (params) => ({ sessionId: `in ${targetIn(params)}` }),
            "Page.createIsolatedWorld": () => ({ executionContextId: 3 }),
          };
          const chrome: Generation = {
            connection: {},
            pid: 1,
            directory: "",
            crashDumps: "",
            version: { product: "", revision: "", protocolVersion: "" },
            ended: Effect.never,
            stopped: Effect.never,
            events: PubSub.subscribe(events),
            call: (method, params, sessionId, within) =>
              Effect.suspend((): ReturnType<Generation["call"]> => {
                reached.push({ method, params, sessionId });
                if (method === lost) return Effect.succeed({});
                if (method === "Log.enable" && sessionId === "deaf") return Effect.fail(new ChromeRefuses({ method, detail: "no log here" }));
                if (method === "Target.createTarget") {
                  if (params !== undefined && Reflect.get(params, "hidden") === true) return Effect.fail(new ChromeRefuses({ method, detail: "no hidden page" }));
                  const targetId = `t-${(made += 1)}`;
                  return Effect.andThen(PubSub.publish(events, opened({ targetId })), Effect.as(Effect.sleep("300 millis"), { targetId }));
                }
                const page = method === "Runtime.evaluate" || method === "Page.getNavigationHistory" ? pageOf(sessionId?.replace("in ", "") ?? "", params === undefined ? undefined : Reflect.get(params, "expression")) : method === "Target.getTargetInfo" ? pageOf(targetIn(params), undefined) : undefined;
                if (page === "ended") return Effect.fail(new PipeEnded({ detail: "Chrome is gone" }));
                if (page === "silent") return within === undefined ? Effect.never : Effect.fail(new NoAnswer({ method }));
                if (page === "closed" || (page === "gone" && method === "Runtime.evaluate")) return Effect.fail(new ChromeRefuses({ method, detail: "the page is gone" }));
                return Effect.succeed((method === "Runtime.evaluate" || method === "Page.getNavigationHistory" ? page : undefined) ?? replies[method]?.(params) ?? {});
              }),
          };
          const { call } = yield* watch.instrument("a", chrome);
          const value = yield* work(call, (event) => Effect.andThen(PubSub.publish(events, event), Effect.sleep("250 millis")), watch);
          return { value, reached, stopped: watch.stopped() };
        }),
      ),
    );
  const sent = async (page: unknown, ...commands: ReadonlyArray<readonly [method: string, params: object]>) => {
    const { reached, stopped } = await over(() => page, (call) => Effect.forEach(commands, ([method, params]) => Effect.result(call(method, params, "s-1"))));
    return { reached: reached.flatMap(({ method, params }) => (commands.some(([, own]) => own === params) ? [method] : [])), stopped };
  };

  test("a script reaches a page of the site only after a good status, whatever its text, and nothing is sent or loaded after another one", async () => {
    const [asks, looks, loads] = [["Runtime.evaluate", request] as const, ["Runtime.evaluate", poll] as const, ["Page.navigate", { url: site }] as const];
    const ended = (status: string) => ({ reached: [], stopped: `the page of the site answered ${status}` });
    expect({
      good: await sent(answered([true, true, 200]), loads, looks, asks),
      bad: await Promise.all([302, 403, 429, 500, 999].map((status) => sent(answered([true, true, status]), asks, asks, looks, loads))),
      early: await sent(answered([true, false, 403]), looks, asks),
      loading: [await sent(answered([true, false, 0]), looks, looks), await sent(answered([true, false, 0]), asks, looks)],
      none: await sent(answered([true, true, 0]), looks, asks),
      unreadable: [await sent(answered(undefined), looks, asks), await sent({}, asks), await sent(answered("200"), asks)],
      own: await sent(answered([false, true, 0]), looks),
      other: await sent(answered([false, true, 0]), asks),
    }).toEqual({
      good: { reached: ["Page.navigate", "Runtime.evaluate", "Runtime.evaluate"], stopped: undefined },
      bad: ["302", "403", "429", "500", "999"].map(ended),
      early: ended("403"),
      loading: [{ reached: ["Runtime.evaluate", "Runtime.evaluate"], stopped: undefined }, ended("without a status")],
      none: ended("without a status"),
      unreadable: [ended("without a status"), ended("without a status"), ended("without a status")],
      own: { reached: ["Runtime.evaluate"], stopped: undefined },
      other: ended("without a status"),
    });
  });

  test("during the sign-in the first answer to the check of the account that the recipe takes neither for signed in nor for signed out ends the run before a second request or page, the third check that finds no account does too, with an answer or without the cookie it needs, an answer that never came does too, a page that Chrome took away does before its second load, the page that the engine opened before the window does not, and during a read the answer is left to the read", async () => {
    const recipe = siteRecipeWith({ "auth.errors": [{ status: 401, error: "SignedOut" }, { status: 403, error: "SignedOut" }, { status: 429, error: "SignedOut" }, { status: 999, error: "SignedOut" }], "auth.signedOut": [{ location: "/login" }], "auth.checkpoint": [{ location: "/challenge" }] });
    const origin = "http://127.0.0.1:8787";
    const page = { url: `${origin}/` };
    const probe = { expression: `(request) => request)(${JSON.stringify({ origin, method: "GET", url: `${origin}/session` })})`, contextId: 7, awaitPromise: true, returnByValue: true };
    const reply = (status: number, body = "{}") => answered({ kind: "reply", status, headers: {}, body });
    const moved = (to: string, sessionId = "s-1"): Event => ({ sessionId, method: "Network.requestWillBeSent", params: { request: { url: `${origin}${to}` }, redirectResponse: { url: `${origin}/session`, status: 302 } } });
    const checked = async (answer: unknown, { by = recipe, reads = false, asks = true, times = 2, before, event }: { readonly by?: typeof recipe; readonly reads?: boolean; readonly asks?: boolean; readonly times?: number; readonly before?: Event; readonly event?: Event } = {}) => {
      let given = 0;
      const { value, stopped, reached } = await over(
        (_, expression) => (expression === probe.expression ? (Array.isArray(answer) ? answer[given++ % answer.length] : answer) : answered([true, true, 200])),
        (call, happens, watch) =>
          Effect.gen(function* () {
            yield* Effect.result(call("Target.createTarget", { url: "about:blank", background: true }));
            yield* Effect.result(call("Page.navigate", { ...page }, "s-1"));
            yield* Effect.result(call("Target.createTarget", { ...page, newWindow: true }));
            if (reads) watch.begin([404], new Set());
            const once = Effect.gen(function* () {
              yield* Effect.result(call("Page.navigate", page, "s-1"));
              if (before !== undefined) yield* happens(before);
              if (asks) yield* Effect.all([Effect.result(call("Runtime.evaluate", probe, "s-1", Duration.seconds(1))), event === undefined ? Effect.void : happens(event)], { concurrency: "unbounded" });
            });
            for (let time = 0; time < times; time += 1) yield* once;
          }),
        "",
        undefined,
        by,
      );
      const sent = reached.filter(({ params }) => params === page || params === probe).length;
      return [value, stopped, sent];
    };
    const goesOn = [undefined, undefined, 4];
    const out = [undefined, "3 checks of the sign-in found no account", 6];
    const signedIn = reply(200, '{"account":{"id":"a"}}');
    const noCookie = answered({ kind: "cookie", name: "csrf" });
    const ends = (reason: string, sent = 2) => [undefined, `the site ${reason} at the check of the sign-in`, sent];
    expect({
      known: await Promise.all([signedIn, reply(401), reply(403), noCookie].map((answer) => checked(answer))),
      often: await Promise.all([signedIn, reply(401), noCookie, [noCookie, reply(401)], [reply(401), signedIn]].map((answer) => checked(answer, { times: 5 }))),
      toSignIn: await checked(answered({ kind: "redirected" }), { event: moved("/login?next=1") }),
      unknown: await Promise.all([200, 404, 429, 500, 999].map((status) => checked(reply(status)))),
      other: await checked(reply(403), { by: fixtureRecipe }),
      redirects: await Promise.all([checked(answered({ kind: "redirected" }), { event: moved("/challenge") }), checked(answered({ kind: "redirected" }), { event: moved("/elsewhere") }), checked(answered({ kind: "redirected" })), checked(answered({ kind: "redirected" }), { before: moved("/login"), event: moved("/challenge") }), checked(answered({ kind: "redirected" }), { event: moved("/login", "s-2") })]),
      none: await Promise.all([answered({ kind: "timeout" }), answered({ kind: "failed", message: "" }), "silent"].map((answer) => checked(answer, { times: 1 }))),
      page: await checked(undefined, { asks: false }),
      left: await Promise.all([answered(undefined), "closed", "ended"].map(async (answer) => [await checked(answer, { times: 1 }), await checked(answer)])),
      read: await checked(reply(404), { reads: true }),
    }).toEqual({
      known: [goesOn, goesOn, goesOn, goesOn],
      often: [[undefined, undefined, 10], out, out, out, [undefined, "3 checks of the sign-in found no account", 10]],
      toSignIn: goesOn,
      unknown: [200, 404, 429, 500, 999].map((status) => ends(`answered ${status}`)),
      other: ends("answered 403"),
      redirects: [ends("answered 302"), ends("answered 302"), ends("gave no answer"), ends("answered 302"), ends("gave no answer")],
      none: [ends("gave no answer"), ends("gave no answer"), ends("gave no answer")],
      page: ends("gave no answer", 1),
      left: new Array(3).fill([[undefined, undefined, 2], ends("gave no answer")]),
      read: goesOn,
    });
  }, 30_000);

  test("a page that Chrome could not load ends the run at once, in the window and beside it, and one that did not open in time ends the sign-in, unless it is a page of Chrome or stands on another site", async () => {
    const lost = answered([false, true, "ERR_CONNECTION_REFUSED"]);
    const evaluates = (contextId?: number) => sent(lost, ["Runtime.evaluate", contextId === undefined ? poll : { ...poll, contextId }], ["Runtime.evaluate", request]);
    const waits = (reads: boolean, asks = true, ...urls: ReadonlyArray<string>) =>
      over(
        () => ({ currentIndex: urls.length - 1, entries: urls.map((url) => ({ url })) }),
        (call, _, watch) => {
          if (reads) watch.begin([], new Set());
          const history = call("Page.getNavigationHistory", {}, "s-1");
          return asks ? Effect.asVoid(Effect.result(history)) : Effect.void;
        },
      );
    const window = await over(() => lost, (call) => Effect.andThen(Effect.orDie(call("Target.createTarget", { url: site, newWindow: true })), Effect.sleep("250 millis")));
    const stopped = "a page of the site did not load (ERR_CONNECTION_REFUSED)";
    expect({ beside: [await evaluates(), await evaluates(7)], window: window.stopped, slow: [(await waits(false)).stopped, (await waits(true)).stopped, (await waits(false, false)).stopped], at: (await Promise.all(["about:blank", "http://127.0.0.1:8787/", "chrome://settings/", "https://elsewhere.example/"].map((url) => waits(false, true, site, url)))).map((held) => held.stopped) }).toEqual({
      beside: [{ reached: [], stopped }, { reached: [], stopped }],
      window: stopped,
      slow: ["a page of the site did not open in time", undefined, undefined],
      at: ["a page of the site did not open in time", "a page of the site did not open in time", undefined, undefined],
    });
  });

  test("a redirect of the check ends the run also when the engine gives the check up while the program waits for its address", async () => {
    const { value, stopped } = await over(
      (_, expression) => (typeof expression === "string" && expression.includes("/session") ? answered({ kind: "redirected" }) : answered([true, true, 200])),
      (call) => {
        const expression = JSON.stringify({ origin: "http://127.0.0.1:8787", method: "GET", url: "http://127.0.0.1:8787/session" });
        return Effect.timeoutOption(call("Runtime.evaluate", { expression, contextId: 7 }, "s-1").pipe(Effect.result), "200 millis");
      },
    );
    expect({ given: Option.isNone(value), stopped }).toEqual({ given: true, stopped: "the site gave no answer at the check of the sign-in" });
  });

  test("a command that the program does not know ends the run before Chrome gets it", async () => {
    expect(await sent(answered([true, true, 200]), ["Page.getFrameTree", {}], ["Runtime.callFunctionOn", { functionDeclaration: "a request of the engine" }], ["Runtime.evaluate", request])).toEqual({
      reached: ["Page.getFrameTree"],
      stopped: "the engine sent Chrome the command Runtime.callFunctionOn, which this program does not know",
    });
  });

  test("a refusal in the sign-in window ends the run although the engine asks nothing there, on the first page and on a later one, so does a page that closes unseen, and the program reads nothing there but the status", async () => {
    const [window, blank] = [{ url: site, newWindow: true }, { url: "about:blank" }];
    const good = answered([true, true, 200]);
    const seen = async (...pages: ReadonlyArray<unknown>) => {
      let at = 0;
      const { value, reached, stopped } = await over(
        () => pages[Math.min(at, pages.length - 1)],
        (call) =>
          Effect.gen(function* () {
            yield* Effect.orDie(call("Target.createTarget", window));
            for (at = 0; at < pages.length; at++) yield* Effect.sleep("250 millis");
            return Result.isSuccess(yield* Effect.result(call("Target.createTarget", blank)));
          }),
      );
      const own = reached.filter(({ method }) => method !== "Target.createTarget");
      const scripts = own.flatMap(({ params }) => (params !== undefined && "expression" in params ? [params] : []));
      return { again: value, stopped, commands: [...new Set(own.map(({ method }) => method))], scripts: new Set(scripts.map(({ expression }) => expression)).size, ofThePage: scripts.filter((params) => !("contextId" in params) || params.contextId !== 3).length };
    };
    const commands = ["Target.attachToTarget", "Log.enable", "Page.navigate", "Page.createIsolatedWorld", "Runtime.evaluate"];
    const asked = [...commands, "Target.getTargetInfo"];
    const own = { scripts: 1, ofThePage: 0 };
    const unseen = { again: false, stopped: "a page of the site closed before the program saw it", commands: asked, ...own };
    const refused = (status: number, sent = asked) => ({ again: false, stopped: `the page of the site answered ${status}`, commands: sent, ...own });
    expect({
      first: await seen(answered([true, true, 999])),
      later: await Promise.all([401, 403, 429, 999].map((status) => seen(good, "gone", answered([true, false, status])))),
      silent: await seen(good, "silent", answered([true, true, 403])),
      blind: await seen(good, ...new Array(12).fill("gone")),
      slow: await seen(...new Array(12).fill([good, "gone"]).flat()),
      unseen: [await seen("closed"), await seen(answered([false, true, 0]), "closed")],
      closed: await seen(good, "closed"),
      others: await seen(good, answered([true, true, 404]), answered([false, true, 0]), good),
    }).toEqual({
      first: refused(999, commands),
      later: [401, 403, 429, 999].map((status) => refused(status)),
      silent: refused(403),
      blind: { again: false, stopped: "the program cannot watch a page of the site", commands: asked, ...own },
      slow: { again: true, stopped: undefined, commands: asked, ...own },
      unseen: [unseen, unseen],
      closed: { again: true, stopped: undefined, commands: asked, ...own },
      others: { again: true, stopped: undefined, commands, ...own },
    });
  }, 30_000);

  test("the address of the site is opened only after the program hears the page, in a window that the engine makes and in a page that it has already", async () => {
    const { reached } = await over(() => answered([true, true, 200]), (call) => Effect.andThen(call("Target.createTarget", { url: site, newWindow: true }), Effect.andThen(Effect.sleep("50 millis"), call("Page.navigate", { url: site }, "s-1"))).pipe(Effect.orDie));
    const steps = reached.flatMap(({ method, params, sessionId = "none" }) => (method === "Log.enable" || (params !== undefined && "url" in params) ? [`${method} ${params !== undefined && "url" in params ? String(params.url) : "hears"} ${sessionId}`] : []));
    expect(steps).toEqual(["Target.createTarget javascript:void(0) none", "Log.enable hears in t-1", `Page.navigate ${site} in t-1`, "Log.enable hears s-1", `Page.navigate ${site} s-1`]);
  });

  test("a page that Chrome does not let the program watch ends the run before the window is handed over", async () => {
    const without = async (lost: string) => {
      const { value, stopped, reached } = await over(() => answered([true, true, 200]), (call) => Effect.map(Effect.result(Effect.andThen(call("Target.createTarget", { url: site }), call("Page.navigate", { url: site }))), Result.isSuccess), lost);
      return { value, stopped, opened: reached.some(({ params }) => params !== undefined && "url" in params && params.url === site) };
    };
    const ended = { value: false, stopped: "the program cannot watch a page of the site", opened: false };
    expect([await without("Target.attachToTarget"), await without("Target.createTarget")]).toEqual([ended, ended]);
    const deaf = await over(() => answered([true, true, 200]), (call) => Effect.map(Effect.result(call("Page.navigate", { url: site }, "deaf")), Result.isSuccess));
    expect({ value: deaf.value, stopped: deaf.stopped, sent: deaf.reached.map(({ method }) => method) }).toEqual({ value: false, stopped: "the program cannot watch a page of the site", sent: ["Log.enable"] });
  });

  test("a page that stays empty or never answers ends the run in time, and one that opens late or answers after three seconds does not", async () => {
    const after = async (...pages: ReadonlyArray<readonly [quarters: number, page: unknown]>) => {
      const shown = pages.flatMap(([quarters, page]) => new Array<unknown>(quarters).fill(page));
      let at = 0;
      const steps = (call: Generation["call"]) => Effect.andThen(Effect.orDie(call("Target.createTarget", { url: site, newWindow: true })), Effect.forEach(shown, (_, index) => Effect.andThen(Effect.sync(() => void (at = index)), Effect.sleep("250 millis"))));
      return (await over(() => shown[at], steps, "", 4_500)).stopped;
    };
    const [empty, good] = [answered([false, true, 0]), answered([true, true, 200])];
    const ends = await Promise.all([after([22, empty]), after([2, good], [20, "silent"]), after([4, empty], [18, good]), after([2, good], [12, "silent"], [8, good])]);
    expect(ends).toEqual(["a page of the site did not open in time", "a page of the site did not open in time", undefined, undefined]);
  }, 30_000);

  test("a refused page ends the run on any address although it left at once, so does a window that the site opens, and a refused request, a page ahead of time or a window of the engine does not", async () => {
    const page = "0123456789ABCDEF0123456789ABCDEF";
    const failed = (status: number, { url = `${site}feed/?next=1`, id = page, source = "network" } = {}): Event => ({ method: "Log.entryAdded", params: { entry: { source, level: "error", text: `Failed to load resource: the server responded with a status of ${status} ()`, url, networkRequestId: id } } });
    type Steps = Parameters<typeof over<unknown>>[1];
    const during = async (steps: Steps) => (await over(() => answered([true, true, 200]), steps)).stopped;
    const makes = (call: Generation["call"], params: object = { url: site }) => Effect.result(call("Target.createTarget", params));
    const after = (...events: ReadonlyArray<Event>) => during((call, happens) => Effect.andThen(makes(call), Effect.forEach(events, happens)));
    const refused = (status: number) => `the page of the site answered ${status}`;
    const second = "the site opened a window of its own, and this program watches only one";
    expect({
      left: await Promise.all([401, 403, 429, 999].map((status) => after(failed(status)))),
      elsewhere: await after(failed(403, { url: "https://other.example/" })),
      others: await after(failed(404), failed(403, { id: "4711.12" }), failed(403, { source: "javascript" })),
      broken: await after(new Proxy(failed(404), { get: () => { throw new Error("a broken event"); } })),
      window: await after(opened({})),
      ahead: await after(opened({ subtype: "prerender" }), opened({ type: "worker" })),
      before: await during((call, happens) => Effect.andThen(happens(opened({})), makes(call))),
      engine: await during((call) => Effect.andThen(makes(call), makes(call, { url: "chrome://settings/" }))),
      beside: await during((call, happens) => Effect.andThen(makes(call), Effect.all([makes(call), happens(opened({}))], { concurrency: 2 }))),
      failing: await during((call, happens) => Effect.andThen(makes(call), Effect.andThen(makes(call, { url: site, hidden: true }), happens(opened({}))))),
    }).toEqual({ left: [401, 403, 429, 999].map(refused), elsewhere: refused(403), others: undefined, broken: "the program cannot watch a page of the site", window: second, ahead: undefined, before: undefined, engine: undefined, beside: second, failing: second });
  });
});

describe("the folder of the sign-in", () => {
  test("is made for its owner alone, is known again, and a folder that was already there keeps its files and its rights", () => {
    const home = made();
    const app = path.join(home, "app");
    const folder = path.join(home, "live", "one");
    const opened = [openFolder(folder, app), openFolder(folder, app)];
    const [full, empty] = [path.join(home, "full"), path.join(home, "empty")];
    const rightsOf = (at: string) => (process.platform === "win32" ? Bun.spawnSync(["icacls", at]).stdout.toString() : process.platform === "darwin" ? Bun.spawnSync(["ls", "-lde", at]).stdout.toString() : String(statSync(at).mode));
    mkdirSync(full, { mode: 0o755 });
    mkdirSync(empty, { mode: 0o755 });
    writeFileSync(path.join(full, "notes.txt"), "mine");
    const before = [full, empty, path.join(full, "notes.txt")].map(rightsOf);
    const refusals = [full, empty].map((at) => refusalOf(() => openFolder(at, app)));
    expect({ opened, rights: process.platform === "win32" ? 0o700 : statSync(folder).mode & 0o777, refusals, files: [readdirSync(full), readdirSync(empty)], after: [full, empty, path.join(full, "notes.txt")].map(rightsOf) }).toEqual({
      opened: [folder, folder],
      rights: 0o700,
      refusals: new Array(2).fill("The folder is already there, and this program did not make it. Name a new one."),
      files: [["notes.txt"], []],
      after: before,
    });
  });

  test("is refused as, in and above the data folder of the app, and in a Git repository, each also through a link, and nothing is made there", () => {
    const home = made();
    const app = path.join(home, "app", "data");
    const repository = path.join(home, "repository");
    mkdirSync(app, { recursive: true });
    mkdirSync(path.join(repository, ".git"), { recursive: true });
    const links = path.join(home, "links");
    mkdirSync(links);
    symlinkSync(app, path.join(links, "app"), "junction");
    symlinkSync(repository, path.join(links, "repository"), "junction");
    const installed = "The folder belongs to the installed OwnMCP. Name another one.";
    const versioned = "The folder lies in a Git repository. Name one outside.";
    const given = [app, path.join(app, "live"), path.dirname(app), path.join(links, "app"), path.join(links, "app", "live"), repository, path.join(repository, "a", "live"), path.join(links, "repository", "live")];
    expect({ refusals: given.map((folder) => refusalOf(() => openFolder(folder, app))), made: given.filter((folder) => folder.endsWith("live") && existsSync(folder)) }).toEqual({
      refusals: [installed, installed, installed, installed, installed, versioned, versioned, versioned],
      made: [],
    });
  });

  test.skipIf(process.platform === "win32")("is refused when other users got into it later", () => {
    const home = made();
    const folder = path.join(home, "open");
    openFolder(folder, path.join(home, "app"));
    chmodSync(folder, 0o750);
    expect(refusalOf(() => openFolder(folder, path.join(home, "app")))).toBe("Other users can open the folder. Name a new one.");
  });
});

test("--forget ends with an error before it deletes anything when the folder names a key of the installed app", async () => {
  const home = made();
  const [folder, app, keyring] = [path.join(home, "live"), path.join(home, "app"), path.join(home, "keyring")];
  const installed = { purpose: "journal", account: "fence", generation: "0" } as const;
  mkdirSync(path.join(keyring, "keys"), { recursive: true });
  writeFileSync(keyFile(keyring, installed), new Uint8Array(32).fill(1));
  const credentials = fileCredentials(keyring);
  openFolder(folder, app);
  await Effect.runPromise(ownKeys(folder, credentials).create(installed, new Uint8Array(32).fill(2)));
  const note = path.join(folder, "live-reads.json");
  const held = JSON.parse(readFileSync(note, "utf8"));
  writeFileSync(note, JSON.stringify({ ...held, keys: [...held.keys, installed] }));
  const keys = () => Object.fromEntries(readdirSync(path.join(keyring, "keys")).map((name) => [name, readFileSync(path.join(keyring, "keys", name)).toString("hex")]));
  const before = { keys: keys(), files: readdirSync(folder) };
  const lines: Array<string> = [];
  const refusal = await forget(fixtureRecipe, folder, { keyring: credentials, app, print: (line) => void lines.push(line) }).then(
    () => "forgotten",
    (error: unknown) => (error instanceof Error ? error.message : "no error"),
  );
  expect({ refusal, lines, after: { keys: keys(), files: readdirSync(folder) }, count: Object.keys(before.keys).length }).toEqual({
    refusal: "The folder names keys that are not its own: ownmcp/journal/66656e6365/30. Nothing was deleted.",
    lines: [],
    after: before,
    count: 2,
  });
});

test("a folder with a browser folder in it is not removed, and the error names that part", async () => {
  const home = made();
  const [folder, keyring] = [path.join(home, "live"), path.join(home, "keyring")];
  openFolder(folder, path.join(home, "app"));
  mkdirSync(path.join(folder, "browser", "6162"), { recursive: true });
  const left = await removeFolder(folder, fileCredentials(keyring)).then(
    () => "removed",
    (error: unknown) => (error instanceof Error ? error.message : "no error"),
  );
  expect({ left, there: existsSync(folder) }).toEqual({ left: "These parts are still there: the browser folder ab.", there: true });
});

const inherited: { readonly [system in NodeJS.Platform]?: { readonly share: (folder: string) => ReadonlyArray<string>; readonly shown: (folder: string) => ReadonlyArray<string>; readonly open: (text: string) => boolean } } = {
  darwin: {
    share: (folder) => ["chmod", "+a", "everyone allow list,search,file_inherit,directory_inherit", folder],
    shown: (folder) => ["ls", "-lde", folder],
    open: (text) => text.includes("everyone"),
  },
  win32: {
    share: (folder) => ["icacls", folder, "/grant", "*S-1-1-0:(OI)(CI)R"],
    shown: (folder) => ["icacls", folder, "/findsid", "*S-1-1-0"],
    open: (text) => text.includes("SID Found"),
  },
};

const rights = inherited[process.platform];

test.skipIf(rights === undefined)("a folder in a shared one is open to its owner alone, although the shared one hands its rights down", () => {
  if (rights === undefined) return;
  const shared = made();
  const run = (command: ReadonlyArray<string>) => Bun.spawnSync([...command], { stdin: "ignore", stdout: "pipe", stderr: "pipe" }).stdout.toString();
  run(rights.share(shared));
  const plain = path.join(shared, "plain");
  mkdirSync(plain);
  const folder = path.join(shared, "live");
  openFolder(folder, path.join(shared, "app"));
  expect({ plain: rights.open(run(rights.shown(plain))), folder: rights.open(run(rights.shown(folder))), written: existsSync(path.join(folder, "live-reads.json")) }).toEqual({ plain: true, folder: false, written: true });
});

test("the program ends in CI before it reads a file or makes a folder", async () => {
  const folder = path.join(made(), "live");
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "live-reads.ts"), "no-recipe", folder, "no-reads.json"], { env: { ...process.env, CI: "true" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, stdout, stderr: stderr.trim(), made: existsSync(folder) }).toEqual({ code: 1, stdout: "", stderr: "This program sends requests in the name of a person. It never runs in CI.", made: false });
});
