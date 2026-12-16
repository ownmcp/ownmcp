import { describe, expect, test } from "bun:test";
import type { SessionReply } from "@ownmcp/core/executor";
import { FixtureSite } from "@ownmcp/fixture-site";
import { Duration, Effect, Exit, Fiber, Option, PubSub, Ref, Schema, Scope } from "effect";
import type { AppChromeExecutor, Proof } from "../executor.ts";
import type { Event } from "../supervisor.ts";
import { account, askedForA, bound, data, get, opened, outcome, post, run, signedIn, signedInAt, signIn, started, subjectInReply, tagOf, waitFor } from "./chrome.ts";

const proof = { url: "/session", subject: ["account", "id"] } as const;
const decodeRedirect = Schema.decodeUnknownOption(Schema.Struct({ request: Schema.Struct({ url: Schema.String }), redirectResponse: Schema.Struct({ url: Schema.String }) }));
const redirectedTo = (events: PubSub.Subscription<Event>, path: string) =>
  Effect.gen(function* () {
    for (;;) {
      const event = yield* PubSub.take(events);
      const sent = event.method === "Network.requestWillBeSent" ? decodeRedirect(event.params) : Option.none();
      if (Option.isSome(sent) && new URL(sent.value.request.url).pathname.startsWith(path)) return;
    }
  });
const checkpoint = ["/checkpoint/"];

describe("the Chrome executor against the fixture site", () => {
  test("a request to a second origin is refused inside the page, and the second origin sees no request", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        return {
          own: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))),
          absolute: yield* outcome(executor.read(get("conversation.list", `${site.secondOrigin}/landing`))),
          second: yield* site.secondOriginRequests,
        };
      }),
    );
    expect(observed).toEqual({ own: { status: 200 }, absolute: { failure: "OriginDenied" }, second: 0 });
  }, 60_000);

  test("a redirect returns Redirected and is not followed", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        return {
          once: yield* outcome(executor.read(get("redirect", "/redirect/302"))),
          chain: yield* outcome(executor.read(get("redirect", "/redirect/chain"))),
          first: (yield* site.count("redirect")).requests,
          second: yield* site.secondOriginRequests,
        };
      }),
    );
    expect(observed).toEqual({ once: { failure: "Redirected" }, chain: { failure: "Redirected" }, first: 2, second: 0 });
  }, 60_000);

  test("a proof redirected to a declared checkpoint path gives AccountCheckpoint, and the read is not sent", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedInAt("/", undefined, { proof: { ...proof, url: "/probe/checkpoint", checkpoint } });
        return { read: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))), sent: (yield* site.count("conversations")).requests };
      }),
    );
    expect(observed).toEqual({ read: { failure: "AccountCheckpoint" }, sent: 0 });
  }, 60_000);

  test("a proof redirected to another path, to a checkpoint path on another origin, or with no checkpoint declared gives SessionChanged", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* signedIn;
        const proved = (extra: Partial<Proof>) =>
          Effect.flatMap(bound(browser, page.targetId, site.origin, undefined, { proof: { ...proof, ...extra } }), (executor) => outcome(executor.read(get("conversation.list", "/api/conversations"))));
        return {
          login: yield* proved({ url: "/probe/login", checkpoint }),
          foreign: yield* proved({ url: "/probe/foreign-checkpoint", checkpoint }),
          undeclared: yield* proved({ url: "/probe/checkpoint" }),
          sent: (yield* site.count("conversations")).requests,
          second: yield* site.secondOriginRequests,
        };
      }),
    );
    expect(observed).toEqual({ login: { failure: "SessionChanged" }, foreign: { failure: "SessionChanged" }, undeclared: { failure: "SessionChanged" }, sent: 0, second: 0 });
  }, 60_000);

  test("two concurrent proofs redirected to a checkpoint path and to another path give one AccountCheckpoint and one SessionChanged", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { executor } = yield* signedInAt("/", undefined, { proof: { ...proof, url: "/probe/alternate", checkpoint } });
        const read = outcome(executor.read(get("conversation.list", "/api/conversations")));
        return (yield* Effect.all([read, read], { concurrency: 2 })).map((result) => ("failure" in result ? result.failure : result.status)).toSorted();
      }),
    );
    expect(observed).toEqual(["AccountCheckpoint", "SessionChanged"]);
  }, 60_000);

  test("a proof after a cancelled proof waits for that proof's redirect and gives SessionChanged", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, executor } = yield* signedInAt("/", undefined, { proof: { ...proof, url: "/probe/alternate", checkpoint } });
        const events = yield* browser.events;
        const read = outcome(executor.read(get("conversation.list", "/api/conversations")));
        const first = yield* site.hold("alternate", "before");
        const cancelled = yield* Effect.forkChild(read);
        yield* first.reached;
        yield* Fiber.interrupt(cancelled);
        const second = yield* site.hold("alternate", "before");
        const retry = yield* Effect.forkChild(read);
        const early = yield* Effect.timeoutOption(second.reached, Duration.millis(500));
        yield* first.release;
        yield* redirectedTo(events, "/checkpoint/");
        yield* second.reached;
        yield* second.release;
        return { sentEarly: Option.isSome(early), retry: yield* Fiber.join(retry) };
      }),
    );
    expect(observed).toEqual({ sentEarly: false, retry: { failure: "SessionChanged" } });
  }, 60_000);

  test("a proof cancelled while it waits for another proof is never sent", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedInAt("/", undefined, { proof: { ...proof, url: "/probe/alternate", checkpoint } });
        const read = outcome(executor.read(get("conversation.list", "/api/conversations")));
        const first = yield* site.hold("alternate", "before");
        const running = yield* Effect.forkChild(read);
        yield* first.reached;
        const queued = yield* Effect.forkChild(read);
        yield* Effect.sleep(Duration.millis(300));
        yield* Fiber.interrupt(queued);
        yield* first.release;
        const settled = yield* Fiber.join(running);
        return { settled, next: yield* read, probes: (yield* site.count("alternate")).requests };
      }),
    );
    expect(observed).toEqual({ settled: { failure: "AccountCheckpoint" }, next: { failure: "SessionChanged" }, probes: 2 });
  }, 60_000);

  test("a read redirected to a checkpoint path stays Redirected, and a read quoting a checkpoint path returns its reply", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { executor } = yield* signedInAt("/", undefined, { proof: { ...proof, checkpoint } });
        return {
          redirected: yield* outcome(executor.read(get("probe", "/probe/checkpoint"))),
          quoted: yield* outcome(executor.read(get("quoted", "/api/quoted"))),
        };
      }),
    );
    expect(observed).toEqual({ redirected: { failure: "Redirected" }, quoted: { status: 200 } });
  }, 60_000);

  test("a body over the ceiling fails, and the site sees the reader cancelled", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        const result = yield* outcome(executor.read(get("stream", "/api/stream")));
        return { result, ends: yield* waitFor(site.streamEnds, (ends) => ends.cancelled + ends.completed > 0) };
      }),
    );
    expect(observed).toEqual({ result: { failure: "CeilingReached" }, ends: { cancelled: 1, completed: 0 } });
  }, 60_000);

  test("an account switch during a read returns SessionChanged in place of the reply", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        const result = yield* outcome(executor.read(get("session", "/session", { method: "POST", body: JSON.stringify({ account: "b" }) })));
        const now = yield* page.evaluate(`fetch("/session").then((response) => response.json()).then((body) => body.account.id)`);
        return { result, now, sessions: (yield* site.count("session")).requests };
      }),
    );
    expect(observed).toEqual({ result: { failure: "SessionChanged" }, now: "b", sessions: 4 });
  }, 60_000);

  test("a new browser generation gives SessionChanged, no generation gives SessionUnavailable, and neither sends the read", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const directory = yield* data;
        const first = yield* Scope.make();
        const before = yield* Scope.provide(started(directory), first);
        const page = yield* Scope.provide(opened(before, site.origin), first);
        yield* signIn(page, "a");
        const current = yield* Ref.make(Option.some(before));
        const executor: AppChromeExecutor = yield* bound(before, page.targetId, site.origin, Ref.get(current));
        yield* Scope.close(first, Exit.void);
        yield* Ref.set(current, Option.some(yield* started(directory)));
        const replaced = yield* outcome(executor.read(get("conversation.list", "/api/conversations")));
        yield* Ref.set(current, Option.none());
        const gone = yield* outcome(executor.read(get("conversation.list", "/api/conversations")));
        return { replaced, gone, reads: (yield* site.count("conversations")).requests };
      }),
    );
    expect(observed).toEqual({ replaced: { failure: "SessionChanged" }, gone: { failure: "SessionUnavailable" }, reads: 0 });
  }, 90_000);

  test("a read while another subject is signed in fails with SessionChanged and never reaches the cache", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        const cache: Array<SessionReply> = [];
        yield* signIn(page, "b");
        const result = yield* outcome(Effect.tap(executor.read(get("message.list", "/api/conversations/b-1/messages")), (reply) => Effect.sync(() => cache.push(reply))));
        return { result, cache: cache.length, reads: (yield* site.count("messages")).requests };
      }),
    );
    expect(observed).toEqual({ result: { failure: "SessionChanged" }, cache: 0, reads: 0 });
  }, 60_000);

  test("a read checked by its reply returns an error status unchanged, so the recipe classifies it before any subject check", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { executor } = yield* signedIn;
        return yield* outcome(executor.read(get("message.list", "/api/conversations/a-404/messages")));
      }),
    );
    expect(observed).toEqual({ status: 404 });
  }, 60_000);

  test("a read that needs an HttpOnly cookie gives UpstreamChanged and sends nothing, and a readable cookie reaches its header", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        const sessions = (yield* site.count("session")).requests;
        const hidden = yield* outcome(executor.read(get("session", "/session", { cookieHeaders: { "x-session": "sid" } })));
        const after = (yield* site.count("session")).requests;
        const sent = yield* outcome(executor.write(post("message.send", "/api/conversations/a-1/messages", { text: "hello" }, { cookieHeaders: { "x-csrf-token": "csrf" } })));
        return { hidden, proofsOnly: after - sessions, sent, effects: (yield* site.count("send")).effects };
      }),
    );
    expect(observed).toEqual({ hidden: { failure: "UpstreamChanged", derived: "x-session" }, proofsOnly: 1, sent: { status: 201 }, effects: 1 });
  }, 60_000);

  test("a write needs a provider condition and a read needs it or a subject in the reply, else nothing is sent", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        const sessions = (yield* site.count("session")).requests;
        const message = { text: "hello" };
        const csrf = { cookieHeaders: { "x-csrf-token": "csrf" } };
        const refused = {
          bareRead: yield* outcome(executor.read({ account, operation: "conversation.list", method: "GET", url: "/api/conversations" })),
          replyWrite: yield* outcome(executor.write(post("message.send", "/api/conversations/a-1/messages", message, { ...csrf, subject: subjectInReply }))),
          replyPrepare: tagOf(yield* Effect.exit(executor.prepare(post("message.send", "/api/conversations/a-1/messages", message, { ...csrf, subject: subjectInReply })))),
        };
        const refusedReads = (yield* site.count("conversations")).requests;
        const refusedSends = (yield* site.count("send")).requests;
        const refusedProofs = (yield* site.count("session")).requests - sessions;
        return {
          refused,
          refusedReads,
          refusedSends,
          refusedProofs,
          providerRead: yield* outcome(executor.read(get("held", "/api/held", askedForA))),
          replyRead: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))),
          providerWrite: yield* outcome(executor.write(post("message.send", "/api/conversations/a-1/messages", message, csrf))),
          sends: (yield* site.count("send")).requests,
        };
      }),
    );
    expect(observed).toEqual({
      refused: { bareRead: { failure: "UpstreamChanged" }, replyWrite: { failure: "UpstreamChanged" }, replyPrepare: "UpstreamChanged" },
      refusedReads: 0,
      refusedSends: 0,
      refusedProofs: 0,
      providerRead: { status: 200 },
      replyRead: { status: 200 },
      providerWrite: { status: 201 },
      sends: 1,
    });
  }, 60_000);

  test("a relative and an absolute read after the tab moved to the second origin fail, and neither origin sees the read", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        yield* page.evaluate(`location.href = ${JSON.stringify(`${site.secondOrigin}/landing`)}`);
        const moved = yield* page.until(`location.origin === ${JSON.stringify(site.secondOrigin)} && document.readyState === "complete"`);
        return {
          moved,
          relative: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))),
          absolute: yield* outcome(executor.read(get("conversation.list", `${site.origin}/api/conversations`))),
          second: (yield* site.secondOriginPaths).filter((path) => path !== "/landing" && path !== "/favicon.ico"),
          reads: (yield* site.count("conversations")).requests,
        };
      }),
    );
    expect(observed).toEqual({ moved: true, relative: { failure: "OriginDenied" }, absolute: { failure: "OriginDenied" }, second: [], reads: 0 });
  }, 60_000);

  test("a reload while a read is in flight returns SessionChanged, and the reply never reaches the cache", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        const cache: Array<SessionReply> = [];
        const hold = yield* site.hold("held", "before");
        const read = yield* Effect.forkChild(outcome(Effect.tap(executor.read(get("held", "/api/held")), (reply) => Effect.sync(() => cache.push(reply)))));
        yield* hold.reached;
        yield* page.evaluate(`location.reload()`);
        const reloaded = yield* page.until(`document.readyState === "complete" && performance.getEntriesByType("navigation")[0]?.type === "reload"`);
        yield* hold.release;
        return { reloaded, result: yield* Fiber.join(read), cache: cache.length, held: (yield* site.count("held")).requests };
      }),
    );
    expect(observed).toEqual({ reloaded: true, result: { failure: "SessionChanged" }, cache: 0, held: 1 });
  }, 60_000);

  test("a child frame on the account origin is not bound as the top document", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const browser = yield* started(yield* data);
        const signing = yield* opened(browser, site.origin);
        yield* signIn(signing, "a");
        const framing = yield* opened(browser, site.secondOrigin);
        const pages = (yield* site.count("page")).requests;
        yield* framing.evaluate(`location.href = ${JSON.stringify(`${site.secondOrigin}/frame?src=${encodeURIComponent(`${site.origin}/`)}`)}`);
        yield* framing.until(`location.pathname === "/frame" && document.readyState === "complete"`);
        const framed = (yield* waitFor(site.count("page"), (counts) => counts.requests > pages)).requests > pages;
        const sessions = (yield* site.count("session")).requests;
        const binding = yield* Effect.exit(bound(browser, framing.targetId, site.origin));
        return { framed, binding: tagOf(binding), proofs: (yield* site.count("session")).requests - sessions };
      }),
    );
    expect(observed).toEqual({ framed: true, binding: "SessionUnavailable", proofs: 0 });
  }, 60_000);

  test("a document restored from the back-forward cache needs a fresh binding", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        yield* page.evaluate(`addEventListener("pageshow", (event) => { if (event.persisted) globalThis.restored = true; }); location.href = "/next"`);
        yield* page.until(`location.pathname === "/next" && document.readyState === "complete"`);
        yield* page.evaluate(`history.back()`);
        const restored = yield* page.until(`globalThis.restored === true`);
        return { restored, result: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))), reads: (yield* site.count("conversations")).requests };
      }),
    );
    expect(observed).toEqual({ restored: true, result: { failure: "SessionChanged" }, reads: 0 });
  }, 60_000);

  test("a navigation to a download keeps the bound document, and the next read reaches it", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        yield* page.evaluate(`globalThis.kept = true; location.href = "/download"`);
        yield* waitFor(site.count("download"), (counts) => counts.requests > 0);
        yield* Effect.sleep(Duration.seconds(1));
        return {
          kept: yield* page.evaluate(`globalThis.kept === true && location.pathname === "/"`),
          result: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))),
          downloads: (yield* site.count("download")).requests,
        };
      }),
    );
    expect(observed).toEqual({ kept: true, result: { status: 200 }, downloads: 1 });
  }, 60_000);

  test("a closed bound tab gives SessionUnavailable, and a second tab on the origin receives nothing", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, page, executor } = yield* signedIn;
        yield* opened(browser, site.origin);
        yield* browser.call("Target.closeTarget", { targetId: page.targetId });
        const closed = yield* waitFor(Effect.exit(browser.call("Target.getTargetInfo", { targetId: page.targetId })), Exit.isFailure);
        return { gone: Exit.isFailure(closed), result: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))), reads: (yield* site.count("conversations")).requests };
      }),
    );
    expect(observed).toEqual({ gone: true, result: { failure: "SessionUnavailable" }, reads: 0 });
  }, 60_000);

  test("a link from a page with prerender rules opens a new document, and the read fails with SessionChanged", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedInAt("/prerender");
        yield* page.evaluate(`document.getElementById("next").click()`);
        const activated = yield* page.until(`location.pathname === "/next" && document.readyState === "complete"`);
        return { activated, result: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))), reads: (yield* site.count("conversations")).requests };
      }),
    );
    expect(observed).toEqual({ activated: true, result: { failure: "SessionChanged" }, reads: 0 });
  }, 60_000);

  test("a call over the in-flight limit retires the generation, and both calls fail with SessionUnavailable", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, executor } = yield* signedInAt("/", 1);
        const hold = yield* site.hold("held", "before");
        const first = yield* Effect.forkChild(outcome(executor.read(get("held", "/api/held"))));
        yield* hold.reached;
        const second = yield* outcome(executor.read(get("conversation.list", "/api/conversations")));
        yield* hold.release;
        return {
          first: yield* Fiber.join(first),
          second,
          retired: tagOf(yield* Effect.exit(browser.call("Browser.getVersion", {}))),
          reads: (yield* site.count("conversations")).requests,
        };
      }),
    );
    expect(observed).toEqual({ first: { failure: "SessionUnavailable" }, second: { failure: "SessionUnavailable" }, retired: "QueueOverflow", reads: 0 });
  }, 60_000);
});
