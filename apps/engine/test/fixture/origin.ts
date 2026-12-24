import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { validateRecipe } from "@ownmcp/format/document";
import { Effect, Result } from "effect";
import { chromeBrowser, connectEngineAt, savedWithoutChrome } from "../connect-engine.ts";
import { scratch } from "../harness.ts";
import { actionOver, integration, shifted, storeRows, watching } from "../platform-engine.ts";
import { answerOf } from "../registered-accounts.ts";
import { settles, signedInAs } from "./person.ts";
import { behindFront, composed, composedBehindFront, field, type Front, heldOnce, midweek, pausedCalls, recipeWithAuth, rewritten } from "./harness.ts";

const composes = (expression: string) => expression.includes("/api/compose") && expression.includes('"send":true');

const readsConversation = (id: string) => (expression: string) => expression.includes(`"url":"http://127.0.0.1:8787/api/conversations/${id}"`) && expression.includes('"send":true');

const sends = (expression: string) => expression.includes('"method":"POST"') && expression.includes('"send":true');

const unnamedConversation = () => {
  const document = JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "..", "..", "fixtures", "site", "recipe", "recipe.json"), "utf8")) as { readonly operations: { readonly getConversation: { subject?: string } } };
  delete document.operations.getConversation.subject;
  return Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
};

const asksSession = (method: string, url: URL) => method === "GET" && url.pathname === "/session";

describe("the origin rules of a signed-in account through its Chrome", () => {
  test("a redirect of a read or a write by 302, 307 or a chain gives Redirected after one request, reaches no second origin, and the same write again sends nothing", async () => {
    const seen = await composedBehindFront({}, async ({ call, site }, front) => {
      const redirected = async (name: string, status: number, location: string) =>
        front.during(
          {
            matches: (method, url) => (method === "GET" && url.pathname === "/api/conversations/c-2") || (method === "POST" && url.pathname === "/api/conversations/c-1/messages"),
            answer: () => new Response(null, { status, headers: { location } }),
          },
          async () => {
            const before = front.requests().length;
            const read = (await call("get_conversation", { id: "c-2" })).error;
            const write = () => call("send_message", { conversation: "c-1", text: name, intentId: `i-${name}` });
            const written = (await write()).error;
            const again = (await write()).error;
            return { read, written, again, requests: front.requests().slice(before) };
          },
        );
      const seen = {
        found: await redirected("found", 302, `${site.secondOrigin}/landing`),
        temporary: await redirected("temporary", 307, `${site.secondOrigin}/landing`),
        chain: await redirected("chain", 302, "/redirect/chain"),
      };
      const second = await Effect.runPromise(site.secondOriginRequests);
      const followed = await Effect.runPromise(site.count("redirect"));
      return { ...seen, second, followed: followed.requests };
    });
    const refused = {
      read: "Redirected",
      written: "Redirected",
      again: "OutcomeUnknown",
      requests: ["GET /api/conversations/c-2", "GET /api/conversations/c-1", "GET /api/compose?conversation=c-1", "POST /api/conversations/c-1/messages"],
    };
    expect(seen).toEqual({ found: refused, temporary: refused, chain: refused, second: 0, followed: 0 });
  }, 120_000);

  test("a write that Chrome repeats on its own, after a 421, after a lost reply or after both, sends no more requests than it reserved, applies once, and is never reported as rejected", async () => {
    const seen = await composed({ clock: midweek() }, async ({ call, sent, spent, site, outcomes }) => {
      const measured = async (name: string, arm: Effect.Effect<void>) => {
        await call("whoami", {});
        const before = await spent();
        const { effects } = await Effect.runPromise(site.count("transport"));
        await Effect.runPromise(arm);
        const write = () => sent(() => call("send_transport", { conversation: "c-1", text: name, intentId: `i-${name}` }));
        const first = await write();
        const after = await spent();
        const again = await write();
        const plain = await sent(() => call("send_transport", { conversation: "c-1", text: name }));
        const counts = await Effect.runPromise(site.count("transport"));
        const charged = (key: string) => (after[key] ?? 0) - (before[key] ?? 0);
        return {
          first: first.value.error ?? field(first.value.result, "messageId") ?? first.value.result,
          requests: first.requests.transport,
          send: charged("route send"),
          day: charged("day"),
          effects: counts.effects - effects,
          again: again.value.error ?? field(again.value.result, "outcome"),
          more: again.requests,
          plain: plain.value.error ?? field(plain.value.result, "outcome") ?? plain.value.result,
          plainRequests: plain.requests,
        };
      };
      const cells = {
        misdirected: await measured("misdirected", site.misdirect(1)),
        lost: await measured("lost", site.dropReply),
        both: await measured("both", Effect.andThen(site.misdirect(1), site.dropReply)),
      };
      return { ...cells, outcomes: await outcomes(), origin: await Effect.runPromise(site.requestsAt("origin", "send")) };
    });
    const unknown = { first: "OutcomeUnknown", requests: 2, send: 2, day: 4, effects: 1, again: "OutcomeUnknown", more: {}, plain: "OutcomeUnknown", plainRequests: {} };
    expect(seen).toEqual({ misdirected: { ...unknown, first: { id: "c-1-m4" }, again: "committed", plain: "committed" }, lost: unknown, both: unknown, outcomes: ["committed", "maybe_committed", "maybe_committed"], origin: 0 });
  }, 120_000);

  test("a write with one free send slot or one free day unit after its two reads sends nothing, and with two of each and class limits of its own weights it sends its two reads and one write", async () => {
    const seen = await composed({}, async ({ call, limited, sent }) => {
      const within = async (send: number, day: number) => {
        await limited("route", "send", send);
        await limited("day", null, 2 + day);
        const { value, requests } = await sent(() => call("send_message", { conversation: "c-1", text: "hello", intentId: "i-1" }));
        return { answer: value.error ?? value.result, requests };
      };
      await limited("class", "read", 2);
      await limited("class", "message", 2);
      const cells = [await within(1, 1), await within(1, 2), await within(2, 1), await within(2, 2)];
      return cells;
    });
    const refused = { answer: "RateLimited", requests: {} };
    expect(seen).toEqual([refused, refused, refused, { answer: { id: "c-1-m4" }, requests: { conversation: 1, compose: 1, send: 1 } }]);
  }, 120_000);

  test("a list reply that the browser may keep for ten minutes is requested again by the next list call", async () => {
    const seen = await composed({}, async ({ call, sent }) => sent(async () => [(await call("list_conversations", {})).error, (await call("list_conversations", {})).error]));
    expect(seen).toEqual({ value: [undefined, undefined], requests: { conversations: 2 }, proved: true });
  }, 120_000);

  test("a lookup that returns an id outside the path of the next read gives OriginDenied after the lookup, with no read on either origin", async () => {
    const seen = await composedBehindFront({}, async ({ call, sent, site }, front) => {
      const { value, requests } = await front.during({ matches: (_, url) => url.pathname === "/api/conversations/search", answer: rewritten((body) => ({ ...body, match: { id: ".." } })) }, () => sent(() => call("read_conversation", { with: "pat" })));
      return { error: value.error, requests, front: front.requests(), second: await Effect.runPromise(site.secondOriginRequests) };
    });
    expect(seen).toEqual({ error: "OriginDenied", requests: { search: 1 }, front: ["POST /api/conversations/search"], second: 0 });
  }, 120_000);

  test("a write whose CSRF cookie is HttpOnly gives UpstreamChanged that names the header, with no send", async () => {
    const seen = await composed({ csrf: { httpOnly: true } }, async ({ call, sent, outcomes }) => {
      const { value, requests } = await sent(() => call("send_message", { conversation: "c-1", text: "hello", intentId: "i-1" }));
      return { error: value.error, named: value.text.includes("x-csrf-token"), requests, outcomes: await outcomes() };
    });
    expect(seen).toEqual({ error: "UpstreamChanged", named: true, requests: { conversation: 1, compose: 1 }, outcomes: ["not_sent"] });
  }, 120_000);

  test("a write whose document reloads before the send gives SessionChanged and sends nothing, and the next write applies once", async () => {
    const paused = pausedCalls();
    const seen = await composed({ intercept: paused.intercept }, async ({ call, sent, replaceDocuments, site, outcomes }) => {
      await call("whoami", {});
      const cut = await sent(async () => {
        const stop = paused.after(composes);
        const writing = call("send_message", { conversation: "c-1", text: "cut", intentId: "i-cut" });
        await stop.reachedBy(writing);
        await replaceDocuments("location.reload()");
        stop.release();
        return (await writing).error;
      });
      const settled = await outcomes();
      const next = await call("send_message", { conversation: "c-1", text: "next", intentId: "i-next" });
      const { effects } = await Effect.runPromise(site.count("send"));
      return { cut, settled, next: next.result, effects };
    });
    expect(seen).toEqual({ cut: { value: "SessionChanged", requests: { conversation: 1, compose: 1 }, proved: true }, settled: ["not_sent"], next: { id: "c-1-m4" }, effects: 1 });
  }, 120_000);

  test("a write whose Chrome is replaced after its first read gives SessionChanged and sends nothing, while the account already has a new Chrome", async () => {
    const paused = pausedCalls();
    const seen = await composed({ intercept: paused.intercept }, async ({ call, sent, killChrome, chromeStarts, outcomes }) => {
      await call("whoami", {});
      const { value, requests } = await sent(async () => {
        const stop = paused.after(readsConversation("c-1"));
        const writing = call("send_message", { conversation: "c-1", text: "hello", intentId: "i-1" });
        await stop.reachedBy(writing);
        killChrome();
        while ((await call("get_conversation", { id: "c-2", fresh: true })).error !== undefined) await Bun.sleep(50);
        const starts = chromeStarts();
        stop.release();
        return { error: (await writing).error, starts };
      });
      return { ...value, sends: requests.send, composes: requests.compose, outcomes: await outcomes() };
    });
    expect(seen).toEqual({ error: "SessionChanged", starts: 2, sends: undefined, composes: undefined, outcomes: ["not_sent"] });
  }, 120_000);

  test("a send that waits while its document is replaced, on its own origin or on another one, never reaches the site, and the account works again", async () => {
    const paused = pausedCalls();
    const seen = await composed({ intercept: paused.intercept }, async ({ call, sent, replaceDocuments, site }) => {
      const replaced = async (name: string, change: string) => {
        await call("whoami", {});
        const cut = await sent(async () => {
          const stop = paused.before(sends);
          const writing = call("send_message", { conversation: "c-1", text: name, intentId: `i-${name}` });
          await stop.reachedBy(writing);
          await replaceDocuments(change);
          stop.release();
          return (await writing).error;
        });
        const next = [];
        for (let turn = 0; turn < 3; turn += 1) {
          const { error, result } = await call("get_conversation", { id: "c-2", fresh: true });
          next.push(error ?? field(result, "id"));
        }
        return { error: cut.value, sends: cut.requests.send, next };
      };
      return { same: await replaced("same", "location.reload()"), other: await replaced("other", `location.href = "${site.transportOrigin}/transport"`) };
    });
    expect(seen).toEqual({
      same: { error: "OutcomeUnknown", sends: undefined, next: ["SessionChanged", "c-2", "c-2"] },
      other: { error: "OutcomeUnknown", sends: undefined, next: ["OriginDenied", "c-2", "c-2"] },
    });
  }, 120_000);

  test("a service worker that answers the page of the tab does not answer a read, which reaches the site", async () => {
    const seen = await composed({}, async ({ call, sent, inTabs }) => {
      await call("whoami", {});
      const [served] = await inTabs(`location.port !== "8787" ? true : navigator.serviceWorker.register("/sw.js", { scope: "/" }).then(() => new Promise((resolve) => {
        const taken = () => (navigator.serviceWorker.controller === null ? setTimeout(taken, 20) : resolve(fetch("/api/conversations/c-1").then((response) => response.headers.get("x-served-by"))));
        taken();
      }))`);
      const { value, requests } = await sent(() => call("get_conversation", { id: "c-1" }));
      return { served, title: field(value.result, "title"), requests };
    });
    expect(seen).toEqual({ served: "service-worker", title: "Pat and Ada", requests: { conversation: 1 } });
  }, 120_000);

  test("a read and a write that wait for their account proof while the person signs in again end with SessionChanged and send nothing more, their Chrome stays, and the same write is sent once", async () => {
    const seen = await composedBehindFront({}, async ({ call, signedInAgain, site, chromeStarts, outcomes }, front) => {
      await call("whoami", {});
      const overtaken = async (proofs: number, work: () => ReturnType<typeof call>) => {
        const held = heldOnce(asksSession, proofs);
        return front.during(held.rule, async () => {
          const running = work();
          await held.reachedBy(running);
          const before = front.requests().length;
          await signedInAgain("a");
          held.release();
          return { answer: (await running).error, more: front.requests().length - before };
        });
      };
      const write = () => call("send_message", { conversation: "c-1", text: "hello", intentId: "i-1" });
      const read = await overtaken(0, () => call("get_conversation", { id: "c-1" }));
      const written = await overtaken(3, write);
      const stopped = await outcomes();
      const next = [field((await call("get_conversation", { id: "c-1" })).result, "title"), field((await write()).result, "id"), field((await write()).result, "outcome")];
      return { read, written, stopped, next, effects: (await Effect.runPromise(site.count("send"))).effects, starts: chromeStarts() };
    });
    const ended = { answer: "SessionChanged", more: 0 };
    expect(seen).toEqual({ read: ended, written: ended, stopped: ["rejected"], next: ["Pat and Ada", "c-1-m4", "committed"], effects: 1, starts: 1 });
  }, 120_000);

  test("when the tab signs in as b between the proof and the request, a write changes neither account and a read stores nothing for a", async () => {
    const session = (method: string, url: URL) => method === "GET" && url.pathname === "/session";
    const seen = await composedBehindFront({}, async ({ call, inTabs, site, root }, front) => {
      const positive = [(await call("send_message", { conversation: "c-1", text: "first", intentId: "i-1" })).result, field((await call("get_conversation", { id: "c-1" })).result, "title")];
      const switched = async (proofs: number, work: () => ReturnType<typeof call>) => {
        const held = heldOnce(session, proofs);
        return front.during(held.rule, async () => {
          const running = work();
          await held.reachedBy(running);
          await inTabs(`fetch("/session", { method: "POST", body: JSON.stringify({ account: "b" }) }).then((response) => response.status)`);
          held.release();
          const { error } = await running;
          return error;
        });
      };
      const read = await switched(0, () => call("get_conversation", { id: "c-2" }));
      await call("whoami", {});
      const write = await switched(3, () => call("send_message", { conversation: "c-1", text: "second", intentId: "i-2" }));
      const texts = async (account: "a" | "b") => (await Effect.runPromise(site.messages(account, "c-1"))).map(({ text }) => text);
      return { positive, read, write, a: await texts("a"), b: await texts("b"), stored: storeRows(root, "a", "SELECT id FROM entity WHERE kind = 'conversation' AND id = 'c-2'") };
    });
    const seeded = ["Message 1", "Message 2", "Message 3"];
    expect(seen).toEqual({ positive: [{ id: "c-1-m4" }, "Pat and Ada"], read: "SessionChanged", write: "OutcomeUnknown", a: [...seeded, "first"], b: seeded, stored: [] });
  }, 120_000);

  test("a read whose reply names no account returns and stores its result only while a stays signed in from the first proof to the second", async () => {
    type Rule = Parameters<Front["during"]>[0];
    const paused = pausedCalls();
    const untouched: Rule = { matches: () => false, answer: (forward) => forward() };
    const seen = await composedBehindFront({ intercept: paused.intercept }, async ({ call, inTabs, paused: setPaused, replaceDocuments, restart, root, sent }, front) => {
      await restart(undefined, { recipe: unnamedConversation() });
      const storedIds = () => storeRows(root, "a", "SELECT id FROM entity WHERE kind = 'conversation' AND id LIKE 'c-%' ORDER BY id");
      const signInAsB = () => inTabs(`fetch("/session", { method: "POST", body: JSON.stringify({ account: "b" }) }).then((response) => response.status)`);
      const read = async (id: string, rule: Rule, meanwhile: (running: Promise<unknown>) => Promise<unknown> = async () => undefined) => {
        await call("whoami", {});
        let proofs = 0;
        const counting: Rule = { matches: (method, url) => (asksSession(method, url) && (proofs += 1), false), answer: (forward) => forward() };
        const { value, requests } = await front.during(rule, () =>
          front.during(counting, () =>
            sent(async () => {
              const running = call("get_conversation", { id });
              await meanwhile(running);
              return running;
            }),
          ),
        );
        return { answer: value.error ?? field(value.result, "title"), proofs, reads: requests.conversation };
      };
      const switchedDuring = (id: string, stop: Pick<ReturnType<typeof heldOnce>, "reachedBy" | "release">, rule = untouched) =>
        read(id, rule, async (running) => {
          await stop.reachedBy(running);
          await signInAsB();
          stop.release();
        });
      const switchedAt = (id: string, matches: Rule["matches"]) => {
        const held = heldOnce(matches);
        return switchedDuring(id, held, held.rule);
      };
      const atSecondProof = (id: string, answer: Rule["answer"]) => {
        let proofs = 0;
        return read(id, { matches: (method, url) => asksSession(method, url) && (proofs += 1) === 2, answer });
      };
      const pausedDuring = async (id: string) => {
        const held = heldOnce((method, url) => method === "GET" && url.pathname === `/api/conversations/${id}`);
        const cut = await read(id, held.rule, async (running) => {
          await held.reachedBy(running);
          await setPaused("a");
          held.release();
        });
        const stored = storedIds();
        await setPaused("a", false);
        return { ...cut, stored };
      };
      const observed = {
        unchanged: await atSecondProof("c-1", (forward) => forward()),
        beforeRequest: await switchedAt("c-2", asksSession),
        beforeReply: await switchedAt("c-2", (method, url) => method === "GET" && url.pathname === "/api/conversations/c-2"),
        beforeSecondProof: await switchedDuring("c-2", paused.after(readsConversation("c-2"))),
        replacedDocument: await atSecondProof("c-2", async (forward) => (await replaceDocuments("location.reload()"), forward())),
        pausedBeforeSecondProof: await pausedDuring("c-3"),
        resumed: await read("c-3", untouched),
        redirected: await atSecondProof("c-2", () => new Response(null, { status: 302, headers: { location: "/login" } })),
        throttled: await atSecondProof("c-2", () => new Response("{}", { status: 429, headers: { "retry-after": "600" } })),
      };
      const next = await sent(() => call("get_conversation", { id: "c-2" }));
      return { ...observed, next: { answer: next.value.error, requests: next.requests }, stored: storedIds() };
    });
    const refused = (answer: string) => ({ answer, proofs: 2, reads: 1 });
    expect(seen).toEqual({
      unchanged: { answer: "Pat and Ada", proofs: 2, reads: 1 },
      beforeRequest: refused("SessionChanged"),
      beforeReply: refused("SessionChanged"),
      beforeSecondProof: refused("SessionChanged"),
      replacedDocument: refused("SessionChanged"),
      pausedBeforeSecondProof: { answer: "AccountPaused", proofs: 1, reads: 1, stored: [["c-1"]] },
      resumed: { answer: "Kim and Ada", proofs: 2, reads: 1 },
      redirected: refused("Redirected"),
      throttled: refused("Cooldown"),
      next: { answer: "Cooldown", requests: {} },
      stored: [["c-1"], ["c-3"]],
    });
  }, 180_000);

  test("when Chrome dies with one write waiting and one applied at the site, the waiting one is never sent, both stay unknown, and neither is sent again", async () => {
    const paused = pausedCalls();
    const seen = await composed({ intercept: paused.intercept }, async ({ call, sent, site, killChrome, outcomes }) => {
      await call("whoami", {});
      const reply = await Effect.runPromise(site.hold("send", "after"));
      const applied = () => call("send_message", { conversation: "c-1", text: "applied", intentId: "i-applied" });
      const waiting = () => call("send_message", { conversation: "c-2", text: "waiting", intentId: "i-waiting" });
      const first = applied();
      await Effect.runPromise(reply.reached);
      const stop = paused.before(sends);
      const second = waiting();
      await stop.reachedBy(second);
      killChrome();
      const lost = (await first).error;
      stop.release();
      const cut = (await second).error;
      await Effect.runPromise(reply.release);
      const again = await sent(async () => [(await applied()).error, (await waiting()).error]);
      const next = await call("get_conversation", { id: "c-1", fresh: true });
      const { requests, effects } = await Effect.runPromise(site.count("send"));
      return { lost, cut, again, next: next.observation?.source, requests, effects, outcomes: await outcomes() };
    });
    expect(seen).toEqual({
      lost: "OutcomeUnknown",
      cut: "OutcomeUnknown",
      again: { value: ["OutcomeUnknown", "OutcomeUnknown"], requests: {}, proved: false },
      next: "live",
      requests: 1,
      effects: 1,
      outcomes: ["maybe_committed", "maybe_committed"],
    });
  }, 120_000);
});

describe("a site that turns away a signed-in account", () => {
  test("an account whose probe is redirected to the declared security check or login page answers three calls after one request, also after a restart, and a repair at the check opens its window before any probe", async () => {
    const recipe = recipeWithAuth({ checkpoint: [{ location: "/checkpoint/challenge" }], signedOut: [{ location: "/login" }] });
    const recipes = new Map([[integration, recipe]]);
    const redirectedTo = (location: string) => {
      const root = scratch("signed-out-chrome");
      return behindFront(async (front) => {
        const account = await savedWithoutChrome(root, "a", recipes);
        const watch = watching();
        const started = () => connectEngineAt(root, chromeBrowser(root, watch.instrument, ({ evaluate }) => Effect.asVoid(evaluate(signedInAs("a")))), { chromes: "installed", recipes });
        let engine = await started();
        let probes = 0;
        const counting: Parameters<Front["during"]>[0] = { matches: (method, url) => (asksSession(method, url) && (probes += 1), false), answer: (forward) => forward() };
        const redirecting: typeof counting = { matches: (method, url) => asksSession(method, url) && (probes += 1) > 0, answer: () => new Response(null, { status: 302, headers: { location } }) };
        const call = () => answerOf(actionOver(engine.target, "tool call", { tool: "get_conversation", account, input: { id: "c-1" } }));
        try {
          return await front.during(counting, async () => {
            const answers = [await front.during(redirecting, call), await call()];
            const chromes = watch.watched().length;
            await engine.stop();
            engine = await started();
            answers.push(await call());
            const seen = { answers, probes, requests: front.requests(), chromes, restarted: watch.watched().length - chromes, state: (await engine.list()).accounts.map(({ state }) => state) };
            if (location === "/login") return { ...seen, window: "not opened", before: 0 };
            const attempt = await engine.start({ account });
            const opened = await engine.waits(attempt);
            return { ...seen, window: "state" in opened ? opened.state : opened.error, before: probes - seen.probes };
          });
        } finally {
          await engine.stop();
        }
      });
    };
    const stopped = (mark: string, state: "checkpoint" | "signedOut") => ({ answers: [mark, mark, mark], probes: 1, requests: [], chromes: 1, restarted: 0, state: [state] });
    expect({ check: await redirectedTo("/checkpoint/challenge/token-7"), login: await redirectedTo("/login") }).toEqual({
      check: { ...stopped("AccountCheckpoint", "checkpoint"), window: "waiting", before: 0 },
      login: { ...stopped("SignedOut", "signedOut"), window: "not opened", before: 0 },
    });
  }, 240_000);

  test("a read whose request is out while another call meets the security check gets its answer, and then Chrome ends", async () => {
    const recipes = new Map([[integration, recipeWithAuth({ checkpoint: [{ location: "/checkpoint/challenge" }] })]]);
    const root = scratch("read-at-check-chrome");
    const seen = await behindFront(async (front) => {
      const account = await savedWithoutChrome(root, "a", recipes);
      const watch = watching();
      const engine = await connectEngineAt(root, chromeBrowser(root, watch.instrument, ({ evaluate }) => Effect.asVoid(evaluate(signedInAs("a")))), { chromes: "installed", recipes });
      const read = (id: string) => answerOf(actionOver(engine.target, "tool call", { tool: "get_conversation", account, input: { id } }));
      const stopped = () => watch.watched().map((chrome) => chrome.stopped);
      const held = heldOnce((_, url) => url.pathname === "/api/conversations/c-1");
      try {
        return await front.during(held.rule, async () => {
          const first = read("c-1");
          await held.reachedBy(first);
          const second = await front.during({ matches: asksSession, answer: () => new Response(null, { status: 302, headers: { location: "/checkpoint/challenge" } }) }, () => read("c-2"));
          await Bun.sleep(1_000);
          const beside = stopped();
          held.release();
          const answer = await first;
          await settles(async () => stopped().every(Boolean), "The end of Chrome");
          return { second, beside, answer, chromes: stopped().length };
        });
      } finally {
        held.release();
        await engine.stop();
      }
    });
    expect(seen).toEqual({ second: "AccountCheckpoint", beside: [false], answer: expect.objectContaining({ result: expect.objectContaining({ id: "c-1" }) }), chromes: 1 });
  }, 120_000);

  test("a read or its probe answered 999 gives RequestDenied, the next read names the time and sends nothing, also after a restart, and a read after one hour reaches the site", async () => {
    const time = shifted();
    const start = Date.parse("2100-03-10T10:00:00.000Z");
    const minute = (count: number) => time.at(new Date(start + count * 60_000).toISOString());
    minute(0);
    const denying = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => void socket.end("HTTP/1.1 999 Request denied\r\ncontent-length: 0\r\nconnection: close\r\n\r\n") } });
    try {
      const seen = await composedBehindFront({ clock: time.clock }, async ({ call, site, restart }, front) => {
        const sessions = async () => (await Effect.runPromise(site.count("session"))).requests;
        const read = async () => {
          const [requests, proofs] = [front.requests().length, await sessions()];
          const { error, meta, result, text } = await call("get_conversation", { id: "c-1", fresh: true });
          const until = field(field(meta, "nextAction"), "until");
          return { answer: error ?? field(result, "title"), requests: front.requests().length - requests, proved: (await sessions()) > proofs, minutes: typeof until === "string" && text.includes(until) ? 5 * Math.floor((Date.parse(until) - start) / 300_000) : undefined };
        };
        const deniedAt = async (path: string, from: number) => {
          minute(from);
          const denied = await front.during({ matches: (_, url) => url.pathname === path, answer: () => fetch(`http://127.0.0.1:${denying.port}/`) }, read);
          const held = await read();
          await restart();
          minute(from + 58);
          const restarted = await read();
          minute(from + 65);
          return { denied, held, restarted, later: await read() };
        };
        return { read: await deniedAt("/api/conversations/c-1", 0), probe: await deniedAt("/session", 100) };
      });
      const held = (minutes: number) => ({ answer: "Cooldown", requests: 0, proved: false, minutes });
      const later = { answer: "Pat and Ada", requests: 1, proved: true, minutes: undefined };
      const denied = { answer: "RequestDenied", minutes: undefined };
      expect(seen).toEqual({
        read: { denied: { ...denied, requests: 1, proved: true }, held: held(60), restarted: held(60), later },
        probe: { denied: { ...denied, requests: 0, proved: false }, held: held(160), restarted: held(160), later },
      });
    } finally {
      denying.stop(true);
    }
  }, 120_000);
});
