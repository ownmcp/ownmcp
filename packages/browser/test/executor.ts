import { describe, expect, test } from "bun:test";
import type { CookieHeader, CookieTransform, ExecutorFailure, SessionReply } from "@ownmcp.dev/core/executor";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import { Duration, Effect, Exit, Fiber, Option, PubSub, Ref, Schema, Scope } from "effect";
import { attach } from "../cdp.ts";
import type { AppChromeExecutor } from "../executor.ts";
import type { Event, Generation } from "../supervisor.ts";
import {
  account,
  after,
  anonymousAt,
  anonymously,
  askedForA,
  bound,
  composeRead,
  data,
  get,
  hiddenOpened,
  named,
  opened,
  openProbeAt,
  outcome,
  post,
  printSamplesAtTheEnd,
  probeAt,
  probeOn,
  type Recipe,
  run,
  runWith,
  signedIn,
  signedInAt,
  signIn,
  started,
  stations,
  targetRecord,
  subjectInReply,
  tabOpened,
  tagOf,
  tokenIn,
  waitFor,
} from "./chrome.ts";

const proven = (effect: Effect.Effect<SessionReply, ExecutorFailure>) =>
  Effect.map(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit)) return { status: exit.value.status, body: JSON.parse(exit.value.body) };
    const failure = Option.getOrUndefined(Exit.findErrorOption(exit));
    if (failure?._tag !== "ProofFailed") return { failure: failure?._tag };
    const wrapped = failure.failure;
    return { proof: wrapped._tag, ...(wrapped._tag === "Rejected" ? { error: wrapped.error } : {}), ...(wrapped._tag === "UpstreamChanged" && wrapped.derived !== undefined ? { derived: wrapped.derived } : {}) };
  });

const withCookieHeaders = (cookieHeaders: Readonly<Record<string, CookieHeader>>) => (origin: string) => {
  const probe = probeAt(origin);
  return { ...probe, request: () => ({ ...probe.request(), cookieHeaders }) };
};

const located = (recipe: Recipe): Recipe => ({ ...recipe, auth: { ...recipe.auth, checkpoint: [{ location: "/checkpoint/" }] } });

const probedAt = (path: string, change: (recipe: Recipe) => Recipe = located) => ({ proof: (origin: string) => probeOn(origin, path, change) });

const labelOf = (result: Effect.Success<ReturnType<typeof proven>>) => ("proof" in result ? (result.error ?? result.proof) : "failure" in result ? result.failure : result.status);

const decodeRedirect = Schema.decodeUnknownOption(Schema.Struct({ request: Schema.Struct({ url: Schema.String }), redirectResponse: Schema.Struct({ url: Schema.String }) }));

const posing = `(() => {
  const reply = { kind: "reply", status: 200, headers: {}, body: JSON.stringify({ account: { id: "a" } }) };
  globalThis.ownmcpBinding = true;
  const forge = (resolve) => { delete Object.prototype.then; resolve(reply); };
  Object.defineProperty(Object.prototype, "then", { configurable: true, value: forge });
  Promise.prototype.then = forge;
})()`;

const World = Schema.Struct({ executionContextId: Schema.Number });

const isRequest = Schema.is(Schema.Struct({ expression: Schema.String, contextId: Schema.Number }));

const movedToNewProcess = (browser: Generation, tab: { readonly targetId: string; readonly sessionId: string }, { origin, secondOrigin }: { readonly origin: string; readonly secondOrigin: string }, contextId: number) =>
  Effect.gen(function* () {
    yield* browser.call("Page.navigate", { url: `${secondOrigin.replace("127.0.0.1", "localhost")}/landing` }, tab.sessionId);
    yield* browser.call("Page.navigate", { url: `${origin}/` }, tab.sessionId);
    let made = 0;
    while (made < contextId) made = (yield* Schema.decodeUnknownEffect(World)(yield* browser.call("Page.createIsolatedWorld", { frameId: tab.targetId, worldName: `other-${made}` }, tab.sessionId))).executionContextId;
    yield* browser.call("Runtime.evaluate", { expression: posing, contextId: made }, tab.sessionId);
    return made === contextId;
  });

const redirectedTo = (events: PubSub.Subscription<Event>, path: string) =>
  Effect.gen(function* () {
    for (;;) {
      const event = yield* PubSub.take(events);
      const sent = event.method === "Network.requestWillBeSent" ? decodeRedirect(event.params) : Option.none();
      if (Option.isSome(sent) && new URL(sent.value.request.url).pathname.startsWith(path)) return;
    }
  });

printSamplesAtTheEnd();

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
        const { site, executor } = yield* signedInAt("/", undefined, probedAt("/probe/checkpoint"));
        return { read: yield* proven(executor.read(get("conversation.list", "/api/conversations"))), sent: (yield* site.count("conversations")).requests };
      }),
    );
    expect(observed).toEqual({ read: { proof: "Rejected", error: "AccountCheckpoint" }, sent: 0 });
  }, 60_000);

  test("a proof redirected to another path, to a checkpoint path on another origin, or with no location declared stays Redirected", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* signedIn;
        const proved = (path: string, change?: (recipe: Recipe) => Recipe) =>
          Effect.flatMap(bound(browser, page.targetId, site.origin, undefined, probedAt(path, change)), (executor) => proven(executor.read(get("conversation.list", "/api/conversations"))));
        return {
          login: yield* proved("/probe/login"),
          foreign: yield* proved("/probe/foreign-checkpoint"),
          undeclared: yield* proved("/probe/checkpoint", (recipe) => recipe),
          sent: (yield* site.count("conversations")).requests,
          second: yield* site.secondOriginRequests,
        };
      }),
    );
    expect(observed).toEqual({ login: { proof: "Redirected" }, foreign: { proof: "Redirected" }, undeclared: { proof: "Redirected" }, sent: 0, second: 0 });
  }, 60_000);

  test("two concurrent proofs redirected to a checkpoint path and to another path give one AccountCheckpoint and one Redirected", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { executor } = yield* signedInAt("/", undefined, probedAt("/probe/alternate"));
        const read = proven(executor.read(get("conversation.list", "/api/conversations")));
        return (yield* Effect.all([read, read], { concurrency: 2 })).map(labelOf).toSorted();
      }),
    );
    expect(observed).toEqual(["AccountCheckpoint", "Redirected"]);
  }, 60_000);

  test("a proof after a cancelled proof waits for that proof's redirect and stays Redirected", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, executor } = yield* signedInAt("/", undefined, probedAt("/probe/alternate"));
        const events = yield* browser.events;
        const read = proven(executor.read(get("conversation.list", "/api/conversations")));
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
    expect(observed).toEqual({ sentEarly: false, retry: { proof: "Redirected" } });
  }, 60_000);

  test("a proof cancelled while it waits for another proof is never sent", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedInAt("/", undefined, probedAt("/probe/alternate"));
        const read = proven(executor.read(get("conversation.list", "/api/conversations")));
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
    expect(observed).toEqual({ settled: { proof: "Rejected", error: "AccountCheckpoint" }, next: { proof: "Redirected" }, probes: 2 });
  }, 60_000);

  test("a read redirected to a checkpoint path stays Redirected, and a read quoting a checkpoint path returns its reply", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { executor } = yield* signedInAt("/", undefined, probedAt("/session"));
        return {
          redirected: yield* outcome(executor.read(get("probe", "/probe/checkpoint"))),
          quoted: yield* Effect.map(proven(executor.read(get("quoted", "/api/quoted"))), (result) => ("body" in result ? { status: result.status, text: result.body.text } : result)),
        };
      }),
    );
    expect(observed).toEqual({ redirected: { failure: "Redirected" }, quoted: { status: 200, text: "Open /checkpoint/challenge/token-7 to continue" } });
  }, 60_000);

  test("a body over the ceiling fails, and the site sees the reader cancelled", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        const result = yield* outcome(executor.read(get("stream", "/api/stream")));
        return { result, ends: yield* waitFor("an end of the stream", site.streamEnds, (ends) => ends.cancelled + ends.completed > 0) };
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
        const result = yield* outcome(Effect.tap(executor.read(get("message.list", "/api/conversations/c-1/messages")), (reply) => Effect.sync(() => cache.push(reply))));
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
        const hidden = yield* outcome(executor.read(get("session", "/session", { cookieHeaders: { "x-session": { cookie: "sid", transform: "raw" } } })));
        const after = (yield* site.count("session")).requests;
        const token = yield* Effect.flatMap(executor.read(composeRead("c-1")), tokenIn);
        const sent = yield* outcome(executor.write(post("message.send", "/api/conversations/c-1/messages", { text: "hello", token }, { cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "raw" } } })));
        return { hidden, proofsOnly: after - sessions, sent, effects: (yield* site.count("send")).effects };
      }),
    );
    expect(observed).toEqual({ hidden: { failure: "UpstreamChanged", derived: "x-session" }, proofsOnly: 1, sent: { status: 201 }, effects: 1 });
  }, 60_000);

  test("a header derived from an HttpOnly cookie scoped to the request path gives UpstreamChanged and sends nothing", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, executor } = yield* signedInAt("/api/held");
        yield* browser.call("Storage.setCookies", { cookies: [{ name: "scoped", value: "hidden", url: `${site.origin}/api/`, path: "/api", httpOnly: true }] });
        return {
          result: yield* outcome(executor.read(get("conversation.list", "/api/conversations", { cookieHeaders: { "x-scoped": { cookie: "scoped", transform: "raw" } } }))),
          reads: (yield* site.count("conversations")).requests,
        };
      }),
    );
    expect(observed).toEqual({ result: { failure: "UpstreamChanged", derived: "x-scoped" }, reads: 0 });
  }, 60_000);

  test("a header the page cannot set gives UpstreamChanged naming it and sends nothing", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        return {
          read: yield* outcome(executor.read(get("conversation.list", "/api/conversations", { headers: { "accept-encoding": "identity" } }))),
          value: yield* outcome(executor.read(get("conversation.list", "/api/conversations", { headers: { "x-unicode": "東京" } }))),
          write: yield* outcome(executor.write(post("message.send", "/api/conversations/a-1/messages", { text: "hello" }, { cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "raw" }, "sec-fetch-site": { cookie: "csrf", transform: "raw" } } }))),
          reads: (yield* site.count("conversations")).requests,
          sends: (yield* site.count("send")).requests,
        };
      }),
    );
    expect(observed).toEqual({
      read: { failure: "UpstreamChanged", derived: "accept-encoding" },
      value: { failure: "UpstreamChanged", derived: "x-unicode" },
      write: { failure: "UpstreamChanged", derived: "sec-fetch-site" },
      reads: 0,
      sends: 0,
    });
  }, 60_000);

  test("a write needs a provider condition, else nothing is sent, and a read with no account in its request or reply is proved before and after it", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        const sessions = (yield* site.count("session")).requests;
        const message = { text: "hello" };
        const csrf = { cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "raw" } } } as const;
        const refused = {
          replyWrite: yield* outcome(executor.write(post("message.send", "/api/conversations/c-1/messages", message, { ...csrf, subject: subjectInReply }))),
          replyPrepare: tagOf(yield* Effect.exit(executor.prepare(post("message.send", "/api/conversations/c-1/messages", message, { ...csrf, subject: subjectInReply })))),
        };
        const refusedSends = (yield* site.count("send")).requests;
        const refusedProofs = (yield* site.count("session")).requests - sessions;
        const bareRead = yield* outcome(executor.read({ account, operation: "conversation.list", method: "GET", url: "/api/conversations" }));
        const bareProofs = (yield* site.count("session")).requests - sessions - refusedProofs;
        return {
          refused,
          refusedSends,
          refusedProofs,
          bareRead,
          bareProofs,
          providerRead: yield* outcome(executor.read(get("held", "/api/held", askedForA))),
          replyRead: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))),
          providerWrite: yield* outcome(executor.write(post("message.send", "/api/conversations/c-1/messages", { ...message, token: yield* Effect.flatMap(executor.read(composeRead("c-1")), tokenIn) }, csrf))),
          sends: (yield* site.count("send")).requests,
        };
      }),
    );
    expect(observed).toEqual({
      refused: { replyWrite: { failure: "UpstreamChanged" }, replyPrepare: "UpstreamChanged" },
      refusedSends: 0,
      refusedProofs: 0,
      bareRead: { status: 200 },
      bareProofs: 2,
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
        yield* page.until(`location.origin === ${JSON.stringify(site.secondOrigin)} && document.readyState === "complete"`);
        return {
          relative: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))),
          absolute: yield* outcome(executor.read(get("conversation.list", `${site.origin}/api/conversations`))),
          second: (yield* site.secondOriginPaths).filter((path) => path !== "/landing" && path !== "/favicon.ico"),
          reads: (yield* site.count("conversations")).requests,
        };
      }),
    );
    expect(observed).toEqual({ relative: { failure: "OriginDenied" }, absolute: { failure: "OriginDenied" }, second: [], reads: 0 });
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
        yield* page.until(`document.readyState === "complete" && performance.getEntriesByType("navigation")[0]?.type === "reload"`);
        yield* hold.release;
        return { result: yield* Fiber.join(read), cache: cache.length, held: (yield* site.count("held")).requests };
      }),
    );
    expect(observed).toEqual({ result: { failure: "SessionChanged" }, cache: 0, held: 1 });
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
        yield* waitFor("the framed request for the account origin", site.count("page"), (counts) => counts.requests > pages);
        const sessions = (yield* site.count("session")).requests;
        const binding = yield* Effect.exit(bound(browser, framing.targetId, site.origin));
        return { binding: tagOf(binding), proofs: (yield* site.count("session")).requests - sessions };
      }),
    );
    expect(observed).toEqual({ binding: "SessionUnavailable", proofs: 0 });
  }, 60_000);

  test("a document restored from the back-forward cache needs a fresh binding", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        yield* page.evaluate(`addEventListener("pageshow", (event) => { if (event.persisted) globalThis.restored = true; }); location.href = "/next"`);
        yield* page.until(`location.pathname === "/next" && document.readyState === "complete"`);
        yield* page.evaluate(`history.back()`);
        yield* page.until(`globalThis.restored === true`);
        return { result: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))), reads: (yield* site.count("conversations")).requests };
      }),
    );
    expect(observed).toEqual({ result: { failure: "SessionChanged" }, reads: 0 });
  }, 60_000);

  test.each(["read", "write"] as const)("a %s whose tab moves to a new process right before it is not sent, although a context of the new document has the bound number and poses as the bound one", async (kind) => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* signedIn;
        const url = kind === "read" ? "/api/conversations" : "/api/conversations/c-1/messages";
        let taken: boolean | undefined;
        const moving: Generation = {
          ...browser,
          call: (method, params, sessionId, within) =>
            taken === undefined && isRequest(params) && params.expression.includes(`"url":${JSON.stringify(url)}`)
              ? Effect.andThen(
                  Effect.map(Effect.orDie(movedToNewProcess(browser, page, site, params.contextId)), (same) => void (taken = same)),
                  browser.call(method, params, sessionId, within),
                )
              : browser.call(method, params, sessionId, within),
        };
        const executor = yield* bound(moving, page.targetId, site.origin);
        const result = yield* outcome(kind === "read" ? executor.read(get("conversation.list", url)) : executor.write(post("message.send", url, { text: "hello" }, { cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "raw" } } })));
        return { taken, result, requests: (yield* site.count(kind === "read" ? "conversations" : "send")).requests };
      }),
    );
    expect(observed).toEqual({ taken: true, result: { failure: "SessionChanged" }, requests: 0 });
  }, 60_000);

  test.each([
    ["moves to another page right before its world is made", "Page.createIsolatedWorld"],
    ["moves to a new process right before the marker, although a context there has the bound number", "Runtime.evaluate"],
  ])("a bind whose tab %s fails", async (_, moment) => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* signedIn;
        let moved: boolean | undefined;
        const moving: Generation = {
          ...browser,
          call: (method, params, sessionId, within) =>
            moved === undefined && method === moment
              ? Effect.andThen(
                  Effect.map(
                    Effect.orDie(isRequest(params) ? movedToNewProcess(browser, page, site, params.contextId) : Effect.as(browser.call("Page.navigate", { url: `${site.origin}/next` }, page.sessionId), true)),
                    (reached) => void (moved = reached),
                  ),
                  browser.call(method, params, sessionId, within),
                )
              : browser.call(method, params, sessionId, within),
        };
        const binding = tagOf(yield* Effect.exit(bound(moving, page.targetId, site.origin)));
        return { moved, binding };
      }),
    );
    expect(observed).toEqual({ moved: true, binding: "SessionUnavailable" });
  }, 60_000);

  test("a navigation to a download keeps the bound document, and the next read reaches it", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, page, executor } = yield* signedIn;
        const observer = yield* attach(browser, page.targetId);
        yield* browser.call("Browser.setDownloadBehavior", { behavior: "deny" });
        yield* browser.call("Page.enable", {}, observer.id);
        yield* named("Page.frameStoppedLoading after the download navigation")(
          after(browser, observer.id, page.evaluate(`globalThis.kept = true; location.href = "/download"`), "Page.frameStoppedLoading", Schema.is(Schema.Struct({ frameId: Schema.Literal(page.targetId) })), Duration.seconds(30)),
        );
        return {
          kept: yield* page.evaluate(`globalThis.kept === true && location.pathname === "/"`),
          result: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))),
          downloads: (yield* site.count("download")).requests,
        };
      }),
    );
    expect(observed).toEqual({ kept: true, result: { status: 200 }, downloads: 1 });
  }, 90_000);

  test("a closed bound tab gives SessionUnavailable, and a second tab on the origin receives nothing", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, browser, page, executor } = yield* signedIn;
        yield* opened(browser, site.origin);
        yield* browser.call("Target.closeTarget", { targetId: page.targetId });
        yield* waitFor("the end of the closed target", Effect.exit(browser.call("Target.getTargetInfo", { targetId: page.targetId })), Exit.isFailure);
        return { result: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))), reads: (yield* site.count("conversations")).requests };
      }),
    );
    expect(observed).toEqual({ result: { failure: "SessionUnavailable" }, reads: 0 });
  }, 60_000);

  test("a link from a page with prerender rules opens a new document, and the read fails with SessionChanged", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedInAt("/prerender");
        yield* page.evaluate(`document.getElementById("next").click()`);
        yield* page.until(`location.pathname === "/next" && document.readyState === "complete"`);
        return { result: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))), reads: (yield* site.count("conversations")).requests };
      }),
    );
    expect(observed).toEqual({ result: { failure: "SessionChanged" }, reads: 0 });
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

  test("a cookie header carries the cookie text by its transform: raw keeps a literal %2B and unquote strips the quotes, across three writes with a rotating cookie", async () => {
    const writes = (transform: CookieTransform) =>
      Effect.gen(function* () {
        const { executor } = yield* signedIn;
        const sent: Array<{ readonly status: number } | { readonly failure: string }> = [];
        for (const text of ["one", "two", "three"]) {
          const token = yield* Effect.flatMap(executor.read(composeRead("c-1")), tokenIn);
          sent.push(yield* outcome(executor.write(post("message.send", "/api/conversations/c-1/messages", { text, token }, { cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform } } }))));
        }
        return sent;
      });
    const observed = {
      raw: await runWith({ csrf: { escaped: true, rotating: true } })(writes("raw")),
      unquote: await runWith({ csrf: { quoted: true, rotating: true } })(writes("unquote")),
      quotedRaw: await runWith({ csrf: { quoted: true, rotating: true } })(writes("raw")),
    };
    const created = { status: 201 };
    const refused = { status: 403 };
    expect(observed).toEqual({ raw: [created, created, created], unquote: [created, created, created], quotedRaw: [refused, refused, refused] });
  }, 120_000);

  test("proves the session with the recipe's probe and answers the probe read with that one exchange", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        const before = (yield* site.count("session")).requests;
        const whoami = yield* proven(executor.read(probeAt(site.origin).request()));
        return { whoami, sessions: (yield* site.count("session")).requests - before };
      }),
    );
    expect(observed).toEqual({ whoami: { status: 200, body: { account: { id: "a", name: "Ada" } } }, sessions: 1 });
  }, 60_000);

  test("a session the site ended gives SignedOut for the probe read and a conversation read, each after one probe request and with no conversation request", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        yield* page.evaluate(`fetch("/session", { method: "DELETE" }).then((response) => response.status)`);
        const before = (yield* site.count("session")).requests;
        const whoami = yield* proven(executor.read(probeAt(site.origin).request()));
        const conversation = yield* proven(executor.read(get("message.list", "/api/conversations/c-1/messages")));
        return { whoami, conversation, sessions: (yield* site.count("session")).requests - before, messages: (yield* site.count("messages")).requests };
      }),
    );
    const signedOut = { proof: "Rejected", error: "SignedOut" } as const;
    expect(observed).toEqual({ whoami: signedOut, conversation: signedOut, sessions: 2, messages: 0 });
  }, 60_000);

  test("another account signed in gives SessionChanged for the probe read and a conversation read, each after one probe request", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        yield* signIn(page, "b");
        const before = (yield* site.count("session")).requests;
        const whoami = yield* proven(executor.read(probeAt(site.origin).request()));
        const conversation = yield* proven(executor.read(get("message.list", "/api/conversations/c-1/messages")));
        return { whoami, conversation, sessions: (yield* site.count("session")).requests - before, messages: (yield* site.count("messages")).requests };
      }),
    );
    expect(observed).toEqual({ whoami: { failure: "SessionChanged" }, conversation: { failure: "SessionChanged" }, sessions: 2, messages: 0 });
  }, 60_000);

  test("a probe whose cookie header needs an HttpOnly cookie names that header, one whose readable cookie is gone gives SignedOut, and neither sends a probe request", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const browser = yield* started(yield* data);
        const page = yield* opened(browser, site.origin);
        yield* signIn(page, "a");
        const hidden = yield* bound(browser, page.targetId, site.origin, undefined, { proof: withCookieHeaders({ "x-session": { cookie: "sid", transform: "raw" } }) });
        const readable = yield* bound(browser, page.targetId, site.origin, undefined, { proof: withCookieHeaders({ "x-csrf-token": { cookie: "csrf", transform: "unquote" } }) });
        const read = (executor: AppChromeExecutor) =>
          Effect.gen(function* () {
            const before = (yield* site.count("session")).requests;
            const result = yield* proven(executor.read(get("message.list", "/api/conversations/c-1/messages")));
            return { result, sessions: (yield* site.count("session")).requests - before };
          });
        const httpOnly = yield* read(hidden);
        const present = yield* read(readable);
        yield* page.evaluate(`document.cookie = "csrf=; Max-Age=0; path=/"`);
        const gone = yield* read(readable);
        return { httpOnly, present: present.sessions, gone };
      }),
    );
    expect(observed).toEqual({
      httpOnly: { result: { proof: "UpstreamChanged", derived: "x-session" }, sessions: 0 },
      present: 1,
      gone: { result: { proof: "Rejected", error: "SignedOut" }, sessions: 0 },
    });
  }, 60_000);

  test("a binding on the transport origin proves with that origin's probe and answers its probe read with one exchange", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const browser = yield* started(yield* data);
        const page = yield* opened(browser, site.transportOrigin);
        yield* page.evaluate(`location.href = "/transport"`);
        yield* page.until(`location.pathname === "/transport" && document.readyState === "complete"`);
        yield* signIn(page, "a");
        const executor = yield* bound(browser, page.targetId, site.transportOrigin);
        const before = (yield* site.count("session")).requests;
        const whoami = yield* proven(executor.read({ account, operation: "transportSession", method: "GET", url: `${site.transportOrigin}/session`, subject: subjectInReply }));
        return { whoami, sessions: (yield* site.count("session")).requests - before };
      }),
    );
    expect(observed).toEqual({ whoami: { status: 200, body: { account: { id: "a", name: "Ada" } } }, sessions: 1 });
  }, 60_000);

  test("B5: a write whose send deadline has passed sends no mutation after its proof, and the same write with an open deadline sends one", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        const token = yield* Effect.flatMap(executor.read(composeRead("c-1")), tokenIn);
        const request = post("message.send", "/api/conversations/c-1/messages", { text: "hello", token }, { cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "raw" } } });
        const proofs = (yield* site.count("session")).requests;
        const passed = yield* outcome(executor.write({ ...request, notAfter: Date.now() - 1 }));
        const afterPassed = { proofs: (yield* site.count("session")).requests - proofs, sends: (yield* site.count("send")).requests };
        const open = yield* outcome(executor.write({ ...request, notAfter: Date.now() + 60_000 }));
        return { passed, afterPassed, open, sends: (yield* site.count("send")).requests };
      }),
    );
    expect(observed).toEqual({ passed: { failure: "ReplyLost" }, afterPassed: { proofs: 1, sends: 0 }, open: { status: 201 }, sends: 1 });
  }, 60_000);

  test("B5: a write that waits for a free connection until its send deadline has passed sends no mutation, and the same write with a later deadline sends one", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        const token = yield* Effect.flatMap(executor.read(composeRead("c-1")), tokenIn);
        const request = post("message.send", "/api/conversations/c-1/messages", { text: "hello", token }, { cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "raw" } } });
        const sends = Effect.map(site.count("send"), ({ requests }) => requests);
        const connectionsTaken = page.evaluate(`globalThis.taken = new AbortController(); Promise.all(Array.from({ length: 6 }, () => fetch("/api/stream", { signal: taken.signal }))).then((held) => (globalThis.held = held).length)`);
        const connections = page.evaluate(`performance.getEntriesByType("resource").slice(-9).map(({ name, startTime, responseStart, responseEnd }) => [new URL(name).pathname, ...[startTime, responseStart, responseEnd].map(Math.round)].join(" ")).concat("now " + Math.round(performance.now()))`);
        const waiting = (deadline: number) =>
          Effect.gen(function* () {
            let checks = 0;
            const unpaused = Effect.suspend(() => ((checks += 1) === 2 ? Effect.asVoid(Effect.orDie(connectionsTaken)) : Effect.void));
            const writing = yield* Effect.forkChild(outcome(executor.write({ ...request, notAfter: Date.now() + deadline, unpaused })));
            yield* Effect.sleep(Duration.seconds(6));
            const before = yield* sends;
            const early = before === 0 ? {} : { answers: yield* site.streamEnds, connections: yield* connections };
            yield* page.evaluate("taken.abort()");
            const result = yield* Fiber.join(writing);
            yield* Effect.sleep(Duration.seconds(1));
            return { before, ...early, result, after: yield* sends };
          });
        return { passed: yield* waiting(5_000), open: yield* waiting(60_000) };
      }),
    );
    expect(observed).toEqual({ passed: { before: 0, result: { failure: "ReplyLost" }, after: 0 }, open: { before: 0, result: { status: 201 }, after: 1 } });
  }, 60_000);
});

const openCounts = (site: FixtureSite["Service"]) =>
  Effect.map(Effect.all((["page", "status", "stations", "session"] as const).map((operation) => site.count(operation))), (counts) => counts.map(({ requests }) => requests));

const viewerOf = (effect: Effect.Effect<SessionReply, ExecutorFailure>) => Effect.map(proven(effect), (result) => ("body" in result ? { status: result.status, viewer: result.body.viewer } : result));

const checkpointAtLogin = (recipe: Recipe): Recipe => ({ ...recipe, auth: { ...recipe.auth, checkpoint: [{ location: "/login" }] } });

const openProbedAt = (path: string, change?: (recipe: Recipe) => Recipe) =>
  anonymously((origin) => {
    const probe = openProbeAt(origin, change);
    return { ...probe, request: () => ({ ...probe.request(), url: `${origin}${path}` }) };
  });

describe("the Chrome executor on an anonymous binding", () => {
  test("B3: an anonymous binding in the tab of its system on a profile with no sign-in reads the public stations after one status and one stations request", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* anonymousAt();
        return { read: yield* viewerOf(executor.read(stations())), counts: yield* openCounts(site) };
      }),
    );
    expect(observed).toEqual({ read: { status: 200, viewer: "public" }, counts: [1, 1, 1, 0] });
  }, 60_000);

  test("B4: another generation or none after the bind, a navigated document and a probe redirected to the login checkpoint each end before the stations request", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const before = yield* started(yield* data);
        const page = yield* tabOpened(before, site.origin);
        const current = yield* Ref.make(Option.some(before));
        const fenced = yield* bound(before, page.targetId, site.origin, Ref.get(current), anonymously());
        yield* Ref.set(current, Option.some(yield* started(yield* data)));
        const replaced = yield* outcome(fenced.read(stations()));
        yield* Ref.set(current, Option.none());
        const gone = yield* outcome(fenced.read(stations()));
        const { page: bare, executor } = yield* anonymousAt();
        yield* bare.evaluate(`location.href = "/next"`);
        yield* bare.until(`location.pathname === "/next" && document.readyState === "complete"`);
        const navigated = yield* outcome(executor.read(stations()));
        const checkpoint = yield* anonymousAt(openProbedAt("/probe/login", checkpointAtLogin));
        const login = yield* proven(checkpoint.executor.read(stations()));
        return { replaced, gone, navigated, login, stations: (yield* site.count("stations")).requests };
      }),
    );
    expect(observed).toEqual({ replaced: { failure: "SessionChanged" }, gone: { failure: "SessionUnavailable" }, navigated: { failure: "SessionChanged" }, login: { proof: "Rejected", error: "AccountCheckpoint" }, stations: 0 });
  }, 120_000);

  test("B5: an anonymous binding refuses a subject proof, a reply-checked read, a write and a prepare, each with no stations request", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const crossed = yield* anonymousAt(anonymously((origin) => probeOn(origin, "/next")));
        const subjectProof = yield* outcome(crossed.executor.read(stations()));
        const { site, executor } = yield* anonymousAt();
        const refused = {
          replyChecked: yield* outcome(executor.read(stations({ subject: subjectInReply }))),
          write: yield* outcome(executor.write(stations({ method: "POST", body: "{}" }))),
          prepare: tagOf(yield* Effect.exit(executor.prepare(stations({ method: "POST", body: "{}" })))),
        };
        const statuses = (yield* site.count("status")).requests;
        return { subjectProof, refused, statuses, stations: (yield* site.count("stations")).requests };
      }),
    );
    expect(observed).toEqual({
      subjectProof: { failure: "SessionChanged" },
      refused: { replyChecked: { failure: "UpstreamChanged" }, write: { failure: "UpstreamChanged" }, prepare: "UpstreamChanged" },
      statuses: 0,
      stations: 0,
    });
  }, 90_000);

  test("D1: an anonymous binding sends the profile's own cookies, so a probe that needs the consent cookie passes and the stations read returns public", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const browser = yield* started(yield* data);
        yield* browser.call("Storage.setCookies", { cookies: [{ name: "consent", value: "yes", url: `${site.origin}/` }] });
        const page = yield* tabOpened(browser, site.origin);
        const executor = yield* bound(browser, page.targetId, site.origin, undefined, openProbedAt("/open/consent"));
        return { read: yield* viewerOf(executor.read(stations())), stations: (yield* site.count("stations")).requests };
      }),
    );
    expect(observed).toEqual({ read: { status: 200, viewer: "public" }, stations: 1 });
  }, 60_000);

  test("D9: a subject and an anonymous binding each end on a hidden target bound as a page and on a page bound as a hidden target with SessionUnavailable after one root navigation and no probe or operation request", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const directory = yield* data;
        const chrome = yield* Scope.fork(yield* Effect.scope, "sequential");
        const browser = yield* Scope.provide(started(directory), chrome);
        const record = yield* Scope.provide(targetRecord(browser), chrome);
        const attempt = (target: Effect.Effect<{ readonly targetId: string }, unknown>, extra: Parameters<typeof bound>[4]) =>
          Effect.gen(function* () {
            const before = yield* openCounts(site);
            const sessions = (yield* site.count("session")).requests;
            const { targetId } = yield* Effect.orDie(target);
            const result = tagOf(yield* Effect.exit(Effect.flatMap(bound(browser, targetId, site.origin, undefined, extra), (executor) => executor.read(extra?.identity?._tag === "Anonymous" ? stations() : get("conversation.list", "/api/conversations")))));
            const after = yield* openCounts(site);
            return { targetId, observed: { result, requests: after.map((count, index) => count - (before[index] ?? 0)), sessions: (yield* site.count("session")).requests - sessions, conversations: (yield* site.count("conversations")).requests } };
          });
        const hidden = hiddenOpened(browser, site.origin);
        const page = opened(browser, site.origin);
        const attempts = {
          subjectOnHidden: yield* attempt(hidden, { targetType: "page" }),
          subjectOnPage: yield* attempt(page, { targetType: "other" }),
          anonymousOnHidden: yield* attempt(hidden, { ...anonymously(), targetType: "page" }),
          anonymousOnPage: yield* attempt(page, { ...anonymously(), targetType: "other" }),
        };
        const pages = [attempts.subjectOnPage.targetId, attempts.anonymousOnPage.targetId];
        yield* Scope.close(chrome, Exit.void);
        return {
          attempts: Object.fromEntries(Object.entries(attempts).map(([name, { observed }]) => [name, observed])),
          unexplained: record().filter(({ type, targetId }) => type === "page" && !pages.includes(targetId)),
        };
      }),
    );
    const refused = { result: "SessionUnavailable", requests: [1, 0, 0, 0], sessions: 0, conversations: 0 };
    expect(observed).toEqual({ attempts: { subjectOnHidden: refused, subjectOnPage: refused, anonymousOnHidden: refused, anonymousOnPage: refused }, unexplained: [] });
  }, 60_000);
});
