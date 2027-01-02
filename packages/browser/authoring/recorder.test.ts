import { describe, expect, test } from "bun:test";
import { CustodianUnavailable } from "@ownmcp.dev/core/redact";
import { Deferred, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { AnswerTooLarge, type BrowserFailure, NoAnswer, PipeEnded, Refused } from "../errors.ts";
import type { Event } from "../supervisor.ts";
import { alone, exchange, type Exchange, type Feed, gone, makeFeed, mixed, navigated, opened, recorded, recordedOn, recordingOn, requested, type Setup, shared, site, slashed, stored, type StoredCookie, tab, type Taken, windowOpened, withCookies, written } from "../test/feed.ts";
import { makeCookies } from "./cookies.ts";
import { searchedAtMost } from "./posted.ts";
import { makeMarks, type Observation, type ObservedBody, record, type Recorder } from "./recorder.ts";
import { framesIn, unreported } from "./reported.ts";
import { makeRoom } from "./room.ts";

const mebibyte = 1024 * 1024;

const outlined = `{"a":"[value:short]"}`;

const textOf = (body: ObservedBody | undefined): string | undefined => (body !== undefined && "text" in body ? body.text : undefined);

const states = (requests: ReadonlyArray<Observation>) => requests.map(({ sent, received }) => [sent.state, received.state]);

const received = async (body: string, setup: Parameters<typeof recorded>[0] = {}, type = "application/json") => {
  const { requests } = await recorded(setup, [{ id: "r", body, answered: { "content-type": type } }]);
  return textOf(requests[0]?.received);
};

const detached = { method: "Target.detachedFromTarget", params: { sessionId: tab.session } };

const worker = (sessionId: string, type = "worker", parent: string = tab.session) => ({ method: "Target.attachedToTarget", params: { sessionId, waitingForDebugger: true, targetInfo: { type, targetId: `target of ${sessionId}` } }, sessionId: parent });

const skipped = (sessionId: string, method: Extract<Event, { readonly skipped: true }>["method"] = "Network.requestWillBeSent") => ({ method, sessionId, skipped: true }) as const satisfies Event;

describe("a recording that missed an event", () => {
  test.each([
    ["the page", tab.session, "lost"],
    ["a worker of the page", "w", "lost"],
    ["another tab", "other", "ended"],
  ] as const)("of %s says so, and holds text only when it missed nothing", async (_, session, closed) => {
    const { requests, receipt, observed } = await recorded({}, [worker("w"), { id: "before", body: "{}" }, skipped(session), { id: "after", body: "{}" }]);
    const text = closed === "ended" ? "complete" : "outline";
    expect([receipt.closed, observed?.closed, requests.map(({ received: { state } }) => state)]).toEqual([closed, closed, [text, text]]);
  });

  test("says so when the page left its document, too", async () => {
    const { receipt } = await recorded({ navigates: false }, [skipped(tab.session), navigated("l2")]);
    expect(receipt.closed).toBe("lost");
  });

  test.each([
    ["the page", tab.session, 1],
    ["a frame with a process of its own", "f", 2],
    ["another tab", "other", 2],
  ])("of %s that may be a new document takes no request behind it that may be of that document", async (_, session, taken) => {
    const { requests, receipt } = await recorded({ navigates: true }, [worker("f", "iframe"), { id: "before" }, skipped(session, "Page.frameNavigated"), { id: "after" }]);
    expect([requests.length, receipt.hops, receipt.closed]).toEqual([taken, taken, session === "other" ? "ended" : "lost"]);
  });

  const worded = ["blue", "harbor", "seven"].join("-");
  const body = JSON.stringify({ t: worded });

  test.each([
    "Page.windowOpen",
    "Page.frameRequestedNavigation",
    "Page.downloadWillBegin",
    "Network.requestWillBeSent",
    "Network.requestWillBeSentExtraInfo",
    "Network.responseReceived",
    "Network.responseReceivedExtraInfo",
    "Network.webSocketCreated",
    "Network.webSocketWillSendHandshakeRequest",
    "Network.webSocketHandshakeResponseReceived",
    "Network.webSocketFrameSent",
  ] as const)("a %s holds no value that only this event would have shown to be a credential", async (method) => {
    const [whole, missed, late] = await Promise.all([recorded({}, [{ id: "r", body }]), recorded({}, [{ id: "r", body }, skipped(tab.session, method)]), recorded({}, [{ id: "r", body }, navigated("l2"), skipped(tab.session, method)])]);
    expect([whole, missed, late].map(({ requests }) => [requests.length, JSON.stringify(requests).includes(worded)])).toEqual([[1, true], [1, false], [1, false]]);
  });

  test.each([
    ["arrives behind the last answer of the page", (feed: Feed) => Effect.as(feed.publish([skipped(tab.session)]), {}), "lost", false],
    ["may still be on its way", () => Effect.fail(new NoAnswer({ method: "Browser.getVersion" })), "lost", false],
    ["can no longer come, since Chrome has ended", () => Effect.fail(new PipeEnded({ detail: "end of input" })), "ended", true],
  ] as const)("holds a value only when no event %s", async (_, answers, closed, isKept) => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("r", body);
        feed.replies.set("Browser.getVersion undefined", answers(feed));
        return yield* recordedOn(feed, {}, () => feed.publish(exchange({ id: "r" })));
      }),
    );
    expect([receipt.closed, JSON.stringify(requests).includes(worded)]).toEqual([closed, isKept]);
  });

  test("ends without a wait once the page, a worker and a frame have answered", async () => {
    const { receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        return yield* recordedOn(feed, {}, () => feed.publish([worker("w"), worker("f", "iframe")]));
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect([receipt.closed, receipt.unheard]).toEqual(["ended", 0]);
  });

  test("holds names alone when it misses the event while it ends", async () => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("r", "{}");
        return yield* recordedOn(feed, {}, () =>
          Effect.andThen(
            feed.publish(exchange({ id: "r" })),
            Effect.sync(() => void feed.replies.set(`Target.setAutoAttach ${tab.session}`, Effect.as(feed.publish([skipped(tab.session)]), {}))),
          ),
        );
      }),
    );
    expect([receipt.closed, requests.map(({ received: { state } }) => state)]).toEqual(["lost", ["outline"]]);
  });
});

describe("the scope of a recording", () => {
  test("holds the active document and its worker, and leaves out what belongs to no known document", async () => {
    const { requests, receipt } = await recorded({}, [
      worker("w"),
      worker("shared", "shared_worker"),
      { id: "page", url: `${site}/page` },
      { id: "worker", url: `${site}/worker`, session: "w", frame: undefined },
      { id: "frame", url: `${site}/frame`, frame: "child" },
      { id: "unknown", url: `${site}/unknown`, frame: undefined },
      { id: "elsewhere", url: `${site}/elsewhere`, session: "other" },
      { id: "shared", url: `${site}/shared`, session: "shared" },
    ]);
    expect(requests.map(({ address }) => String(address))).toEqual([`${site}/page`, `${site}/worker`]);
    expect([receipt.hops, receipt.excluded]).toEqual([2, 2]);
  });

  test("holds no worker once the page has a frame, since either can own it", async () => {
    const { requests } = await recorded({}, [{ method: "Page.frameAttached", params: {}, sessionId: tab.session }, worker("w"), { id: "worker", session: "w", frame: undefined }]);
    expect(requests).toEqual([]);
  });

  test("ends with the document of a click and goes on into the one successor of a navigation, and holds no value of a document that it left", async () => {
    const steps = [{ id: "asked", url: `${site}/asked`, body: "{}" }, worker("w"), { id: "worked", url: `${site}/worked`, session: "w", frame: undefined, body: "{}" }, { id: "open", url: `${site}/next`, loader: "l2", until: "answered" }, navigated("l2"), { id: "after", url: `${site}/after`, loader: "l2", body: "{}" }, { id: "late", url: `${site}/late`, session: "w", frame: undefined, body: "{}" }] as const;
    const left = (part: number) => `${site}/[path:${part}]`;
    const clicked = await recorded({ navigates: false }, steps);
    const moved = await recorded({ navigates: true }, steps);
    const again = await recorded({ navigates: true }, [...steps, navigated("l3"), { id: "later", url: `${site}/later`, loader: "l3" }]);
    expect([clicked, moved, again].map(({ requests, receipt }) => [requests.map(({ address, received: { state } }) => [address, state]), receipt.closed, receipt.unheard])).toEqual<ReadonlyArray<unknown>>([
      [[[left(1), "outline"], [left(2), "outline"], [left(3), "incomplete"]], "lost", 1],
      [[[null, "unavailable"], [null, "unavailable"], [`${site}/next`, "incomplete"], [`${site}/after`, "complete"]], "ended", 0],
      [[[left(1), "outline"], [left(2), "outline"], [left(3), "incomplete"], [left(4), "outline"]], "lost", 1],
    ]);
  });

  const joinedFrame = (waitingForDebugger: boolean) => ({ method: "Target.attachedToTarget", params: { sessionId: "f", waitingForDebugger, targetInfo: { type: "iframe", targetId: "far" } }, sessionId: tab.session });
  const inFrame = (id: string, loader: string) => ({ ...navigated(loader, id), sessionId: "f" });
  const frameGone = { method: "Target.detachedFromTarget", params: { sessionId: "f" }, sessionId: tab.session };

  const isThere = (feed: Feed): void => {
    const name = `Target.setAutoAttach ${tab.session}`;
    const reply: Effect.Effect<object> = Effect.suspend(() => {
      feed.replies.delete(name);
      return Effect.as(feed.publish([joinedFrame(false)]), {});
    });
    feed.replies.set(name, reply);
  };

  test.each([
    ["a new frame of another site loads", false, 0, false, [joinedFrame(true), inFrame("far", "f1")]],
    ["a new frame of another site stays empty", false, 0, false, [joinedFrame(true)]],
    ["a frame of another site stays", false, 0, true, []],
    ["a frame in a frame of another site goes to another document", false, 0, true, [inFrame("inner", "i2")]],
    ["a frame of another site goes to another document", false, 1, true, [inFrame("far", "f2")]],
    ["a new frame of another site goes to a second document", false, 1, false, [joinedFrame(true), inFrame("far", "f1"), inFrame("far", "f2")]],
    ["a frame of another site goes to another document and is removed", false, 1, true, [inFrame("far", "f2"), frameGone]],
    ["a frame of another site is removed", false, 1, true, [frameGone]],
    ["a navigation takes a frame of another site away with its page", true, 0, true, [navigated("l2"), frameGone]],
    ["a navigation takes a frame of another site away before its page", true, 0, true, [frameGone, navigated("l2")]],
    ["a navigation takes a worker away with its page", true, 0, false, [worker("w"), navigated("l2"), { ...frameGone, params: { sessionId: "w" } }]],
    ["a frame of another site leaves the next document", true, 1, false, [navigated("l2"), joinedFrame(true), inFrame("far", "f1"), frameGone]],
  ] as const)("counts each document that leaves, since nobody hears its last requests: %s", async (_, navigates, unheard, wasThere, events) => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        if (wasThere) isThere(feed);
        feed.answer("r", `{"a":1}`);
        return yield* recordedOn(feed, { navigates }, () => feed.publish([...events, ...exchange({ id: "r", loader: navigates ? "l2" : tab.loader })]));
      }),
    );
    expect([receipt.unheard, receipt.closed, requests.map(({ received: body }) => textOf(body))]).toEqual([unheard, unheard === 0 ? "ended" : "lost", [unheard === 0 ? `{"a":1}` : outlined]]);
  });

  const inTab = "session of two";
  const moves = (session: string) => ["1", "2"].map((loader) => ({ ...navigated(loader, `target of ${session}`), sessionId: session }));
  const parted = [navigated("l2"), { ...frameGone, params: { sessionId: "w" }, sessionId: inTab }];

  test.each([
    ["a frame of an earlier tab goes to another document", [worker("f", "iframe", inTab), ...moves("f"), navigated("l2")], []],
    ["a frame in a frame of an earlier tab goes to another document", [worker("f", "iframe", inTab), worker("g", "iframe", "f"), ...moves("f").slice(0, 1), ...moves("g"), navigated("l2")], []],
    ["a worker of an earlier tab was never heard and ends", [worker("w", "worker", inTab), ...parted], ["Network.enable w"]],
    ["a worker of the page was never heard", [worker("w"), navigated("l2")], ["Network.enable w"]],
    ["a worker of the page was never heard and ends", [worker("w"), navigated("l2"), { ...frameGone, params: { sessionId: "w" } }], ["Network.enable w"]],
    ["a service worker was never heard", [worker("w", "service_worker"), navigated("l2")], ["Network.enable w"]],
    ["a service worker was never heard and ends", [worker("w", "service_worker"), ...parted], ["Network.enable w"]],
    ["a service worker does not answer at the end", [worker("w", "service_worker"), navigated("l2")], ["Runtime.evaluate w"]],
  ] as const)("counts what a navigation of the page does not take away: %s", async (_, events, refusing) => {
    const { receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.earlier.push(opened("two"));
        for (const name of refusing) feed.replies.set(name, Effect.fail(new Refused({ method: "Network.enable", detail: "Not allowed" })));
        return yield* recordedOn(feed, { navigates: true }, () => Effect.forEach(events, (event) => Effect.andThen(feed.publish([event]), Effect.sleep(5)), { discard: true }));
      }),
    );
    expect([receipt.closed, receipt.unheard]).toEqual(["lost", 1]);
  });

  test.each([
    ["the worker of the page before again", "target of w", false, 0],
    ["another worker that was already running", "target of v", false, 1],
  ] as const)("looks at what Chrome reports after a navigation during its last answer: %s", async (_, targetId, waitingForDebugger, unheard) => {
    const { receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        const again = { method: "Target.attachedToTarget", params: { sessionId: "again", waitingForDebugger, targetInfo: { type: "worker", targetId } }, sessionId: tab.session };
        return yield* recordedOn(feed, { navigates: true }, () =>
          Effect.andThen(
            feed.publish([worker("w"), { ...frameGone, params: { sessionId: "w" } }, navigated("l2")]),
            Effect.andThen(Effect.sleep(20), Effect.sync(() => void feed.replies.set(`Target.setAutoAttach ${tab.session}`, Effect.as(feed.publish([again]), {})))),
          ),
        );
      }),
    );
    expect([receipt.closed, receipt.unheard]).toEqual([unheard === 0 ? "ended" : "lost", unheard]);
  });

  const inWords = ["blue", "harbor", "seven"].join("-");
  const answering = (name: string, reply: Effect.Effect<object>) => (feed: Feed): void => {
    feed.replies.set(name, reply);
  };
  const losing = (method: string) => (feed: Feed): void => {
    feed.loses.add(method);
  };
  const signs = ["Network.enable", "Target.setAutoAttach", "Page.enable", "Page.getFrameTree", "Runtime.evaluate"].flatMap((method) => [
    [`${method} of a frame gets no answer`, inFrame("far", "f2"), answering(`${method} f`, Effect.never)] as const,
    [`${method} of a frame gets its answer after 3 s`, inFrame("far", "f2"), answering(`${method} f`, Effect.as(Effect.sleep("3 seconds"), {}))] as const,
  ]);

  test.each([
    ["nothing is missing", inFrame("far", "f2"), losing("nothing")],
    ["Chrome does not say that the frame left", inFrame("far", "f2"), losing("Page.frameNavigated")],
    ["Chrome does not report the frame", inFrame("far", "f2"), losing("Target.attachedToTarget")],
    ["Chrome does not list its frames at the end", inFrame("inner", "i2"), answering("Target.getTargets undefined", Effect.never)],
    ["Chrome answers with something else than its list", inFrame("inner", "i2"), answering("Target.getTargets undefined", Effect.succeed({}))],
    ["Chrome does not say that the page left", navigated("l2"), losing("Page.frameNavigated")],
    ...signs,
  ] as const)("holds no body when a document leaves and %s", async (_, leaves, missing) => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        isThere(feed);
        missing(feed);
        feed.answer("r", JSON.stringify({ t: inWords }));
        const recording = yield* Effect.forkChild(recordedOn(feed, {}, () => feed.publish([...exchange({ id: "r" }), leaves])));
        yield* TestClock.adjust("12 seconds");
        return yield* Fiber.join(recording);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect([receipt.closed, receipt.unheard, JSON.stringify(requests).includes(inWords)]).toEqual(["lost", 1, false]);
  });

  test.each([
    ["is running", "Ready", tab.session, 1],
    ["starts", "Running", tab.session, 1],
    ["was refused", "Failure", tab.session, 0],
    ["runs under another page", "Ready", "other", 0],
  ] as const)("counts a page that Chrome renders before anybody opens it when it %s", async (_, status, sessionId, unheard) => {
    const { receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        const states = feed.publish(["Pending", status].slice(status === "Failure" ? 1 : 0).map((state) => ({ method: "Preload.prerenderStatusUpdated", params: { pipelineId: "p", status: state }, sessionId })));
        feed.replies.set(`Preload.enable ${tab.session}`, Effect.as(states, {}));
        return yield* recordedOn(feed, {}, () => Effect.void);
      }),
    );
    expect(receipt.unheard).toBe(unheard);
  });

  test.each([
    ["a worker ends", "worker", false, 1],
    ["a worker ends with a navigation", "worker", true, 0],
    ["a frame ends with a navigation", "iframe", true, 0],
    ["a service worker ends", "service_worker", false, 1],
    ["a service worker ends beside a navigation", "service_worker", true, 1],
  ] as const)("says whether the recording missed something that was there before: %s", async (_, type, navigates, unheard) => {
    const { receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        const running = { method: "Target.attachedToTarget", params: { sessionId: "w", targetInfo: { type, targetId: "w" } }, sessionId: tab.session };
        feed.replies.set(`Target.setAutoAttach ${tab.session}`, Effect.suspend(() => (feed.calls.filter(({ method }) => method === "Target.setAutoAttach").length === 1 ? Effect.as(feed.publish([running]), {}) : Effect.succeed({}))));
        return yield* recordedOn(feed, { navigates }, () => feed.publish([...(navigates ? [navigated("l2")] : []), { method: "Target.detachedFromTarget", params: { sessionId: "w" }, sessionId: tab.session }]));
      }),
    );
    expect(receipt.unheard).toBe(unheard);
  });

  test.each([
    ["ran before", false, 1],
    ["starts under the recorder", true, 0],
  ] as const)("looks at a frame that Chrome reports beside its last list, which %s", async (_, waitingForDebugger, unheard) => {
    const { receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        const late = { method: "Target.attachedToTarget", params: { sessionId: "f", waitingForDebugger, targetInfo: { type: "iframe", targetId: "f" } }, sessionId: tab.session };
        feed.replies.set("Target.getTargets undefined", Effect.as(feed.publish([late]), { targetInfos: [{ targetId: "f", type: "iframe", parentFrameId: tab.frame }] }));
        return yield* recordedOn(feed, {}, () => Effect.void);
      }),
    );
    expect(receipt.unheard).toBe(unheard);
  });

  test("leaves out the service worker of an extension beside a frame without an address", () => {
    const frames = new Map(framesIn({ frame: { id: "main", url: site }, childFrames: [{ frame: { id: "empty", url: "about:blank" } }] }));
    expect(unreported({ targetInfos: [{ targetId: "ext", type: "service_worker", url: "chrome-extension://abc/sw.js" }] }, { frames, targets: new Set(), counts: () => false })).toBe(0);
  });

  const lists: ReadonlyArray<readonly [string, ReadonlyArray<object>, number, ReadonlyArray<Event>?]> = [
    ["the page itself and a page of another tab", [{ targetId: tab.target, type: "page" }, { targetId: "far", type: "page", openerId: "other" }], 0],
    ["a frame of the page", [{ targetId: "in", type: "iframe", parentFrameId: tab.frame }], 1],
    ["a frame of another page", [{ targetId: "in", type: "iframe", parentFrameId: "far" }], 0],
    ["a worker in a frame of the page", [{ targetId: "w", type: "worker", parentId: "in" }, { targetId: "in", type: "iframe", parentFrameId: tab.frame }], 2],
    ["a tab of the page and a tab of that tab", [{ targetId: "three", type: "page", openerId: "two" }, { targetId: "two", type: "page", openerId: tab.target }], 2],
    ["a shared worker", [{ targetId: "shared", type: "shared_worker" }], 1],
    ["a service worker of the page's site", [{ targetId: "sw", type: "service_worker", url: `${site}/sw.js` }], 1],
    ["service workers of another site and of an extension", [{ targetId: "sw", type: "service_worker", url: "https://other.example/sw.js" }, { targetId: "ext", type: "service_worker", url: "chrome-extension://abc/sw.js" }], 0],
    ["a tab that the recording counts already", [{ targetId: "known", type: "page", openerId: tab.target }], 1, [opened("known")]],
  ];

  test.each(lists)("counts what Chrome lists at the end and never reported: %s", async (_, targetInfos, unheard, events = []) => {
    const { receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Target.getTargets undefined", Effect.succeed({ targetInfos }));
        return yield* recordedOn(feed, {}, () => feed.publish(events));
      }),
    );
    expect(receipt.unheard).toBe(unheard);
  });

  test.each([detached, { method: "Inspector.targetCrashed", params: {}, sessionId: tab.session }])("ends when the tab goes, says so and holds names alone: %p", async (ending) => {
    const { requests, receipt } = await recorded({}, [
      { id: "done", body: `{"a":1}` },
      { id: "open", until: "sent" },
      ending,
      { id: "late" },
    ]);
    expect([receipt.closed, receipt.unheard]).toEqual(["lost", 1]);
    expect<unknown>(requests.map(({ address, received: { state } }) => [address, state])).toEqual([[`${site}/[path:1]`, "outline"], [`${site}/[path:1]`, "incomplete"]]);
  });

  test("ends when Chrome goes", async () => {
    const closed = await Effect.runPromise(
      Effect.gen(function* () {
        const gone = yield* Deferred.make<PipeEnded>();
        const feed = yield* makeFeed(Deferred.await(gone));
        const { receipt } = yield* recordedOn(feed, {}, () =>
          Effect.andThen(feed.publish(exchange({ id: "open", until: "sent" })), Effect.andThen(Deferred.succeed(gone, new PipeEnded({ detail: "gone" })), Effect.yieldNow)),
        );
        return [receipt.closed, receipt.hops];
      }),
    );
    expect(closed).toEqual(["lost", 1]);
  });
});

describe("a request in a recording", () => {
  test("has one entry per redirect, also under one request id, and a second session with the same id is apart", async () => {
    const { requests } = await recorded({}, [
      worker("w"),
      { id: "r", url: `${site}/one`, until: "sent" },
      { id: "r", session: "w", frame: undefined, url: `${site}/worker`, body: "{}" },
      { id: "r", url: `${site}/two`, redirects: { status: 302, headers: { location: "/two" } }, body: "{}" },
    ]);
    expect(requests.map(({ reference, address, status, received: { state } }) => [reference, String(address), status, state])).toEqual([
      [1, `${site}/one`, 302, "absent"],
      [2, `${site}/worker`, 200, "complete"],
      [3, `${site}/two`, 200, "complete"],
    ]);
  });

  test("says when it was sent, which request led to it and why it has no answer", async () => {
    const failing = (requestId: string, params: object): Event => ({ method: "Network.loadingFailed", params: { requestId, ...params }, sessionId: tab.session });
    const { requests } = await recorded({}, [
      { id: "r", at: 5_000.4, until: "sent" },
      { id: "other", at: 5_001, until: "sent" },
      { id: "r", at: 5_002, redirects: { status: 302, headers: {} }, until: "sent" },
      failing("r", { errorText: "net::ERR_CONNECTION_REFUSED" }),
      failing("other", { errorText: mixed, canceled: true, blockedReason: "mixed-content", corsErrorStatus: { corsError: "MissingAllowOriginHeader", failedParameter: mixed } }),
    ]);
    expect(requests.map(({ reference, at, redirectedFrom, failed }): unknown => ({ reference, at, redirectedFrom, failed }))).toEqual([
      { reference: 1, at: 5_000, redirectedFrom: undefined, failed: undefined },
      { reference: 2, at: 5_001, redirectedFrom: undefined, failed: { blocked: "mixed-content", cors: "MissingAllowOriginHeader", canceled: true } },
      { reference: 3, at: 5_002, redirectedFrom: 1, failed: { error: "net::ERR_CONNECTION_REFUSED" } },
    ]);
  });

  test("says when it ended and its kind, and the size of a reply only when its text is left out", async () => {
    const { requests } = await recorded({}, [
      { id: "whole", at: 5_000, took: 320, type: "XHR", body: '{"a":"ü"}' },
      { id: "failed", at: 5_001, took: 9_000, until: "failed", size: 7 },
      { id: "r", at: 5_002, until: "sent" },
      { id: "r", at: 5_050, took: 5, redirects: { status: 302, headers: {} }, body: "" },
      { id: "running", at: 5_003, until: "answered", type: "EventSource" },
      { id: "odd", at: 5_004, type: mixed },
      { id: "image", at: 5_005, answered: { "content-type": "image/png" }, size: 9 },
      { id: "largest", at: 5_006, size: 8 * mebibyte + 1 },
    ]);
    expect(requests.map(({ at, until, kind, size }): unknown => [at, until, kind, size])).toEqual([
      [5_000, 5_320, "XHR", undefined],
      [5_001, 14_001, "Fetch", undefined],
      [5_002, 5_050, "Fetch", undefined],
      [5_050, 5_055, "Fetch", undefined],
      [5_003, undefined, "EventSource", undefined],
      [5_004, 5_004, undefined, undefined],
      [5_005, 5_005, "Fetch", 9],
      [5_006, 5_006, "Fetch", 8 * mebibyte + 1],
    ]);
  });

  test("names why a body is not there", async () => {
    const { requests } = await recorded({}, [
      { id: "interrupted", until: "failed" },
      { id: "binary", answered: { "content-type": "image/png" }, body: new Uint8Array([1, 2]) },
      { id: "code", type: "Script", answered: { "content-type": "text/javascript" }, body: "run()" },
      { id: "invalid", body: `{"a":` },
      { id: "bytes", body: new Uint8Array([0x22, 0xff, 0x22]) },
      { id: "wide", answered: { "content-type": "application/x-ndjson" }, body: Buffer.from(`{"token":"${mixed}"}\n`, "utf16le") },
      { id: "evicted" },
      { id: "empty", body: "" },
      { id: "undelivered", body: "", answered: { "content-type": "application/json", "content-length": "9" } },
      { id: "nothing", status: 204 },
      { id: "large", method: "POST", sent: "omitted", body: "{}" },
    ]);
    expect(states(requests)).toEqual([
      ["absent", "incomplete"],
      ["absent", "unsupported"],
      ["absent", "unsupported"],
      ["absent", "invalid"],
      ["absent", "invalid"],
      ["absent", "invalid"],
      ["absent", "unavailable"],
      ["absent", "absent"],
      ["absent", "unavailable"],
      ["absent", "absent"],
      ["unavailable", "complete"],
    ]);
  });

  test.each([
    "application/json",
    "application/vnd.api+json; version=1",
    "application/vnd.github.v3+json",
    "application/vnd.shop.normalized+json+2.1",
    "application/vnd.shop.normalized+json+2.1; charset=UTF-8",
    "Application/Problem+JSON",
    "application/json+protobuf",
  ])("is read as JSON with the type %s, without a secret of it", async (type) => {
    const secrets = { known: slashed, issued: mixed, password: "hunter2 red", asked: "hello wor", message: { text: "only once", viewOnce: true } };
    const body = JSON.stringify({ title: "Chair", ...secrets });
    const setup = { typed: ["hello wor"], holds: [slashed] };
    const { requests } = await recorded(setup, [{ id: "r", method: "POST", headers: { "content-type": type }, sent: body, answered: { "content-type": type }, body }]);
    const plain = await received(body, setup);
    expect(plain).toContain(`"title":"Chair"`);
    expect([textOf(requests[0]?.sent), textOf(requests[0]?.received)]).toEqual([plain, plain]);
    for (const secret of [slashed, mixed, "hunter2", "hello", "only once"]) expect(JSON.stringify(requests)).not.toContain(secret);
  });

  test.each(["application/jsonx", "application/json-archive", "application/xjson+zip", "application/zip", "image/png"])("is left out with the type %s", async (type) => {
    const { requests } = await recorded({}, [{ id: "r", answered: { "content-type": type }, body: "{}" }]);
    expect(states(requests)).toEqual([["absent", "unsupported"]]);
  });

  const bytes = { "content-type": "application/octet-stream" };

  test.each([
    ["the parts of a page", `1:"$Sreact.fragment"\n2:["$","a",null,{"href":"/find?q=hello+wor","token":"${mixed}","children":"Grüße"}]\n3:{"password":"hunter2 red","asked":"hello wor","id":"${slashed}"}\n`],
    ["JSON", JSON.stringify({ title: "Grüße", session_token: mixed, asked: "hello wor", known: slashed, password: "hunter2 red" })],
    ["JSON with a protected message", JSON.stringify({ title: "Grüße", message: { text: `${mixed} hunter2 hello wor`, viewOnce: true } })],
    ["a sentence", `Grüße, Authorization: Bearer ${mixed}\n\thello wor\n${slashed}`],
  ])("is kept like text when it has no type of its own and can be read: %s", async (_, body) => {
    const setup = { typed: ["hello wor"], holds: [slashed] };
    const { requests } = await recorded(setup, [{ id: "r", method: "POST", headers: bytes, sent: body, answered: bytes, body: new TextEncoder().encode(body) }]);
    const plain = await received(body, setup, "text/plain");
    expect(plain).toBeDefined();
    expect([textOf(requests[0]?.sent), textOf(requests[0]?.received)]).toEqual([plain, plain]);
    for (const secret of [slashed, mixed, "hunter2", "hello"]) expect(JSON.stringify(requests)).not.toContain(secret);
  });

  test("is left out with its type and its size when its bytes are no text", async () => {
    const message = Buffer.concat([Buffer.from([0x0a, 0x0b]), Buffer.from("hello wor 1")]);
    const { requests } = await recorded({}, [
      { id: "broken", answered: bytes, body: new Uint8Array([0x22, 0xff, 0x22]) },
      { id: "message", answered: bytes, body: message },
      { id: "sent", method: "POST", headers: bytes, sent: message.toString(), answered: bytes, body: "ok" },
      { id: "image", answered: { "content-type": "image/png" }, body: new Uint8Array(7) },
      { id: "font", type: "Font", answered: bytes, body: "text" },
    ]);
    expect(requests.map(({ headers, sent, received: body, size }): unknown => [Reflect.get(Object(headers), "received"), sent.state, body.state, size])).toEqual([
      [bytes, "absent", "unsupported", 3],
      [bytes, "absent", "unsupported", 13],
      [bytes, "unsupported", "complete", undefined],
      [{ "content-type": "image/png" }, "absent", "unsupported", 7],
      [bytes, "absent", "unsupported", 4],
    ]);
  });

  test("is kept whole up to 8,388,608 bytes", async () => {
    const limit = 8 * mebibyte;
    const { requests } = await recorded({ ceiling: 64 * mebibyte }, [
      { id: "at", body: "é".repeat(limit / 2), answered: { "content-type": "text/plain" } },
      { id: "above", body: `${"é".repeat(limit / 2)}x`, answered: { "content-type": "text/plain" } },
    ]);
    expect(requests.map(({ received: body }): ReadonlyArray<unknown> => [body.state, Buffer.byteLength(textOf(body) ?? ""), textOf(body)?.at(-1)])).toEqual([
      ["complete", limit, "é"],
      ["overLimit", 0, undefined],
    ]);
  });

  test("is asked for only when its type is recorded and its size stays within 8 MiB", async () => {
    const [asked, unasked] = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("small", "{}");
        const image = { "content-type": "image/png" };
        const { requests } = yield* recordedOn(feed, { ceiling: 4 * mebibyte }, () =>
          feed.publish([{ id: "small", size: 2 }, { id: "large", size: mebibyte }, { id: "largest", size: 8 * mebibyte + 1 }, { id: "image", answered: image }, { id: "head", method: "HEAD", answered: { "content-type": "text/html", "content-length": "9" } }].flatMap(exchange)),
        );
        return [feed.calls.filter(({ method }) => method === "Network.getResponseBody").map(({ params }) => params), requests.slice(1).map(({ received: { state } }) => state)] as const;
      }),
    );
    expect(asked).toEqual([{ requestId: "small" }, { requestId: "large" }]);
    expect(unasked).toEqual(["unavailable", "overLimit", "unsupported", "absent"]);
  });

  describe("that arrives in pieces", () => {
    const narrow = { ceiling: 64 * 1024 + 6 * 100 };
    const bytes = (text: string) => new TextEncoder().encode(text);
    const inBase64 = (piece: Uint8Array) => Buffer.from(piece).toString("base64");
    const arriving = async (type: string, whole: Uint8Array, at: ReadonlyArray<number>, { until = "finished", early, body, charset, setup = narrow }: { charset?: string; until?: "answered" | "finished"; early?: Effect.Effect<object, Refused>; body?: string; setup?: Setup } = {}) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const feed = yield* makeFeed();
          const [first = new Uint8Array(), ...later] = [0, ...at].map((from, index) => whole.slice(from, at[index]));
          feed.replies.set("Network.streamResourceContent s", early ?? Effect.succeed({ bufferedData: inBase64(first) }));
          if (body !== undefined) feed.answer("r", body);
          const events = exchange({ id: "r", answered: { "content-type": type }, size: first.length, ...(charset === undefined ? {} : { charset }) });
          const pieces = later.map((piece) => ({ method: "Network.dataReceived", params: { requestId: "r", dataLength: piece.length, data: inBase64(piece) }, sessionId: "s" }));
          const { requests, held } = yield* recordingOn(feed, setup, (recorder, taken) =>
            Effect.gen(function* () {
              yield* feed.publish([...events.slice(0, 3), ...pieces, ...(until === "finished" ? events.slice(3) : [])]);
              yield* recorder.end({ startedAt: 0, listeners: [] });
              return { requests: taken.requests, held: yield* recorder.held };
            }),
          );
          return { received: requests[0]?.received, streamed: requests[0]?.streamed, held, asked: feed.calls.flatMap(({ method }) => (/streamResourceContent|getResponseBody/u.test(method) ? [method.replace("Network.", "")] : [])) };
        }),
      );

    test("is whole, and a known value across two pieces is masked", async () => {
      const text = JSON.stringify({ name: "Zoë", filler: "plain ".repeat(40), token: mixed });
      const whole = bytes(text);
      const { received: body, streamed, held, asked } = await arriving("application/json", whole, [120, whole.length - 10], { setup: { ...narrow, holds: [mixed] } });
      expect([body?.state, streamed, held, asked]).toEqual(["complete", true, 0, ["streamResourceContent"]]);
      expect(JSON.parse(String(body && textOf(body)))).toEqual({ name: "Zoë", filler: "plain ".repeat(40), token: expect.stringMatching(/^\[/u) });
      expect(JSON.stringify(body)).not.toContain(mixed.slice(0, 8));
    });

    test("is asked for as a whole when a piece is missing or Chrome refuses to follow it", async () => {
      const body = JSON.stringify({ items: "plain ".repeat(40) });
      const short = await arriving("application/json", bytes(body), [120], { early: Effect.succeed({ bufferedData: "" }), body });
      const refused = await arriving("application/json", bytes(body), [120], { early: Effect.fail(new Refused({ method: "Network.streamResourceContent", detail: "already finished loading" })), body });
      for (const { received, streamed, asked } of [short, refused]) expect([received, streamed, asked]).toEqual([{ state: "complete", text: body }, undefined, ["streamResourceContent", "getResponseBody"]] as never);
    });

    test("is left to Chrome when its text has another encoding", async () => {
      const text = JSON.stringify({ token: mixed, filler: "plain ".repeat(40) });
      const wide = Buffer.from(text, "utf16le");
      const told = await arriving("application/json", wide, [120], { body: text, charset: "UTF-16LE" });
      expect([told.received?.state, told.asked]).toEqual(["complete", ["getResponseBody"]]);
      expect(await arriving("application/json", wide, [120])).toMatchObject({ received: { state: "invalid" }, asked: ["streamResourceContent"] });
      expect(await arriving("application/x-ndjson", Buffer.from(`{"token":"${mixed}"}\n\n`, "utf16le"), [20], { until: "answered" })).toMatchObject({ received: { state: "incomplete" } });
    });

    test("is followed only when one answer may be too small for it", async () => {
      const body = JSON.stringify({ items: "plain" });
      expect(await arriving("application/json", bytes(body), [], { body })).toMatchObject({ received: { state: "complete", text: body }, asked: ["getResponseBody"] });
    });

    test.each([
      ["text/event-stream", "data: {\"n\":1}\n\ndata: {\"name\":\"Zoë\"}\n\n", `data: {"token":"${mixed}`],
      ["application/x-ndjson", "{\"n\":1}\n{\"name\":\"Zoë\"}\n", `{"token":"${mixed}`],
    ])("keeps the whole messages of a %s that still runs at the end", async (type, messages, unfinished) => {
      const whole = bytes(`${messages}${unfinished}é`).slice(0, -1);
      const inside = bytes(messages).indexOf(0xc3) + 1;
      const { received: body, streamed, held } = await arriving(type, whole, [inside, whole.length - 4], { until: "answered" });
      expect([body, streamed, held]).toEqual([{ state: "cut", text: messages }, true, 0] as never);
    });

    test("stays incomplete while it runs when it has no messages", async () => {
      const { received: body } = await arriving("application/json", bytes(JSON.stringify({ token: mixed, filler: "plain ".repeat(40) })), [120], { until: "answered" });
      expect(body).toEqual({ state: "incomplete" });
    });

    test("is left out above 8 MiB and leaves the memory", async () => {
      const whole = bytes("plain text ".repeat(800_000));
      expect(await arriving("text/plain", whole, [mebibyte, 5 * mebibyte])).toMatchObject({ received: { state: "overLimit" }, held: 0 });
    });
  });

  test("takes at most 32 MiB of bodies per action, and the memory is free at the end", async () => {
    const [requests, after] = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const feed = yield* makeFeed();
          const seen: Array<Observation> = [];
          const recorder = yield* record<never>({
            generation: feed.generation,
            target: tab.target,
            navigates: false,
            typed: [],
            required: ["never"],
            custodians: Effect.succeed([]),
            marks: makeMarks("s"),
            sink: { request: (request) => Effect.sync(() => void seen.push(request)), cookie: () => Effect.void, message: () => Effect.void, observed: () => Effect.void, stopped: Effect.never },
          });
          yield* feed.publish(Array.from({ length: 17 }, (_, index) => exchange({ id: `${index}`, method: "POST", sent: "x".repeat(2 * mebibyte), until: "sent" })).flat());
          while ((yield* recorder.held) < 32 * mebibyte) yield* Effect.sleep(1);
          yield* recorder.end({ startedAt: 0, listeners: [] });
          return [seen, yield* recorder.held] as const;
        }),
      ),
    );
    expect(after).toBe(0);
    expect(requests.map(({ sent }): string => sent.state)).toEqual([...Array.from({ length: 16 }, () => "unavailable"), "overLimit"]);
  });

  test("counts its address and its headers, and a page that fills their room has no further entry", async () => {
    const { requests, receipt } = await recorded({}, [
      ...Array.from({ length: 10 }, (_, index) => ({ id: `${index}`, url: `${site}/${"x".repeat(mebibyte)}`, until: "sent" }) as const),
      { id: "last", method: "POST", sent: "{}", answered: { "content-type": "application/json", "x-large": "y".repeat(mebibyte) }, body: "{}" },
    ]);
    expect([requests.length, receipt.excluded]).toEqual([8, 3]);
    expect<unknown>([requests.at(-1)?.headers, requests.at(-1)?.received.state]).toEqual([{ sent: {}, received: { "content-type": "application/json" } }, "complete"]);
  });

  test("leaves the memory when the recording is given up", async () => {
    const held = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        const recorder = yield* Effect.scoped(
          Effect.gen(function* () {
            const begun = yield* record<never>({ generation: feed.generation, target: tab.target, navigates: false, typed: [], required: [], marks: makeMarks("s"),
            custodians: Effect.succeed([]), sink: { request: () => Effect.void, cookie: () => Effect.void, message: () => Effect.void, observed: () => Effect.void, stopped: Effect.never } });
            yield* feed.publish(exchange({ id: "r", method: "POST", headers: { "x-handle": "a-handle" }, sent: "text", until: "sent" }));
            while ((yield* begun.held) === 0) yield* Effect.sleep(1);
            return begun;
          }),
        );
        return yield* recorder.held;
      }),
    );
    expect(held).toBe(0);
  });

  test("waits at most five seconds for its last bodies", async () => {
    const { requests } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("slow", Effect.never);
        const recording = yield* Effect.forkChild(recordedOn(feed, {}, () => feed.publish(exchange({ id: "slow", body: "{}" }))));
        yield* TestClock.adjust("5500 millis");
        return yield* Fiber.join(recording);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(states(requests)).toEqual([["absent", "unavailable"]]);
  });

  test.each([
    ["tab", [windowOpened, opened("two", tab.target, "about:blank"), gone("two")], "Target.attachToTarget two"],
    ["worker", [worker("w"), { method: "Target.detachedFromTarget", params: { sessionId: "w" }, sessionId: tab.session }], "Network.enable w"],
  ] as const)("waits for no answer of a %s that is gone", async (_, events, call) => {
    const isOver = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set(call, Effect.never);
        return yield* Effect.isSuccess(Effect.timeout(recordedOn(feed, {}, () => feed.publish(events)), "2 seconds"));
      }),
    );
    expect(isOver).toBe(true);
  });

  test("leaves the memory when a deletion ends the recording, and nothing after it is held", async () => {
    const [before, after, hops] = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const feed = yield* makeFeed();
          const deleted = yield* Deferred.make<void>();
          const recorder = yield* record<never>({
            generation: feed.generation,
            target: tab.target,
            navigates: false,
            typed: [],
            required: [],
            custodians: Effect.succeed([]),
            marks: makeMarks("s"),
            sink: { request: () => Effect.void, cookie: () => Effect.void, message: () => Effect.void, observed: () => Effect.void, stopped: Deferred.await(deleted) },
          });
          yield* feed.publish(exchange({ id: "r", method: "POST", sent: "text", until: "sent" }));
          while ((yield* recorder.held) === 0) yield* Effect.sleep(1);
          const full = yield* recorder.held;
          yield* Deferred.succeed(deleted, undefined);
          while ((yield* recorder.held) > 0) yield* Effect.sleep(1);
          yield* feed.publish(exchange({ id: "later", method: "POST", sent: "text", until: "sent" }));
          yield* Effect.sleep(5);
          return [full > 0, yield* recorder.held, (yield* recorder.end({ startedAt: 0, listeners: [] })).hops];
        }),
      ),
    );
    expect([before, after, hops]).toEqual([true, 0, 0]);
  });
});

describe("an upload in a recording", () => {
  const boundary = "----WebKitFormBoundaryx7";
  const multipart = { "Content-Type": `multipart/form-data; boundary=${boundary}` };
  const field = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const upload = (name: string, filename: string, type: string, content: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n${content}\r\n`;
  const ends = `--${boundary}--\r\n`;
  const picture = "\xff\xd8\xffPICTUREBYTES";
  const uploaded = (body: string, { headers = multipart, wire }: { readonly headers?: Readonly<Record<string, string>>; readonly wire?: number } = {}, more: ReadonlyArray<Partial<Exchange>> = []) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        const bytes = Buffer.from(body, "latin1");
        feed.replies.set("Network.getRequestPostData s", Effect.succeed({ postData: bytes.toString("base64"), base64Encoded: true }));
        const onWire = { method: "Network.requestWillBeSentExtraInfo", params: { requestId: "up", headers: { "content-length": String(wire ?? bytes.length) } }, sessionId: tab.session };
        return yield* recordedOn(feed, {}, () => feed.publish([...exchange({ id: "up", method: "POST", headers, sent: "omitted", until: "sent" }), onWire, ...more.flatMap((one, index) => exchange({ id: `more-${index}`, ...one }))]));
      }),
    );
  const shown = async (body: string, wire?: number) => JSON.parse(textOf((await uploaded(body, wire === undefined ? {} : { wire })).requests[0]?.sent) ?? "null") as unknown;

  test("has each field, and the name, the type and the size of each file, without a byte of it", async () => {
    const body = [field("note", "hello Zo\xc3\xab"), upload("doc", "a %22b%22.jpg", "image/jpeg", picture), field("note", "again"), upload("other", "list.csv", "text/csv", "secret,words"), ends].join("");
    const { requests, receipt } = await uploaded(body);
    expect(receipt.unheard).toBe(0);
    expect(requests[0]?.sent.state).toBe("complete");
    expect(JSON.parse(textOf(requests[0]?.sent) ?? "")).toEqual([{ note: "hello Zoë" }, { doc: { filename: `a "b".jpg`, type: "image/jpeg", size: picture.length } }, { note: "again" }, { other: { filename: "list.csv", type: "text/csv", size: 12 } }]);
    for (const content of ["PICTUREBYTES", "secret,words"]) expect(JSON.stringify(requests)).not.toContain(content);
  });

  test("is taken out whole when it carries a file that may be seen for a while only, and stays for an empty file field", async () => {
    const sentWith = async (content: string) => textOf((await uploaded([field("to", "Ann"), field("ttl", "3600"), upload("media", "pier.jpg", "image/jpeg", content), ends].join(""))).requests[0]?.sent);
    expect(await sentWith(picture)).toBe("[protected]");
    expect(await sentWith("")).toContain(`{"to":"Ann"}`);
  });

  test("holds no credential of a field, there and in a later address", async () => {
    const { requests } = await uploaded([field("password", "hunter2"), field("session_token", mixed), field("data", JSON.stringify({ access_token: slashed })), ends].join(""), {}, [{ url: `${site}/find?q=${mixed}` }]);
    for (const value of ["hunter2", mixed, slashed]) expect(JSON.stringify(requests)).not.toContain(value);
    expect(textOf(requests[0]?.sent)).toMatch(/"password":"\[redacted:/u);
  });

  test("holds no protected message whose marker is a field beside it", async () => {
    const { requests } = await uploaded([field("text", "only once"), field("viewOnce", "true"), ends].join(""));
    expect(requests[0]?.sent).toEqual({ state: "complete", text: "[protected]" } as never);
  });

  const unread = upload("doc", "a.jpg", "image/jpeg", "");
  const named = { filename: "a.jpg", type: "image/jpeg" };
  test.each([
    ["one file", unread, 2000, [{ doc: { ...named, size: 2000 } }]],
    ["two files", unread + unread, 2000, [{ doc: { ...named, size: null, together: 2000 } }, { doc: { ...named, size: null, together: 2000 } }]],
    ["a file beside one that the page made", unread + upload("made", "m.png", "image/png", "1234"), 2000, [{ doc: { ...named, size: 2000 } }, { made: { filename: "m.png", type: "image/png", size: 4 } }]],
    ["a file that is empty", unread, 0, [{ doc: { ...named, size: 0 } }]],
  ] as const)("says how large it is when Chrome leaves out the content: %s", async (_, files, left, parts) => {
    expect(await shown(files + ends, files.length + ends.length + left)).toEqual(parts);
  });

  test("says that the size is open when Chrome tells no length", async () => {
    expect(await shown(unread + ends, Number.NaN)).toEqual([{ doc: { ...named, size: null } }]);
  });

  test("is there as fields too when Chrome hands over its text at once", async () => {
    const { requests } = await recorded({}, [{ id: "a", method: "POST", headers: multipart, sent: field("note", "hello") + ends }]);
    expect(textOf(requests[0]?.sent)).toBe(`[{"note":"hello"}]`);
  });

  test("that Chrome hands over at once teaches the masks what its file holds", async () => {
    const { requests } = await recorded({}, [
      { id: "a", method: "POST", headers: multipart, sent: upload("doc", "a.json", "application/json", JSON.stringify({ access_token: mixed })) + ends },
      { id: "b", url: `${site}/find?q=${mixed}` },
    ]);
    expect(textOf(requests[0]?.sent)).toContain(`"size":${JSON.stringify({ access_token: mixed }).length}`);
    expect(JSON.stringify(requests)).not.toContain(mixed);
  });

  test.each([
    ["a parameter before the name of the file", `name="doc"; x=1; filename="a.txt"`],
    ["a name of the file in another form", `name="doc"; filename*=UTF-8''a.txt`],
    ["a name without quotes", "name=doc; filename=a.txt"],
  ])("with a head that no browser writes stays out as a whole: %s", async (_, head) => {
    const { requests } = await uploaded(`--${boundary}\r\nContent-Disposition: form-data; ${head}\r\n\r\nof the file\r\n${ends}`);
    expect(requests[0]?.sent).toEqual({ state: "unsupported" });
    expect(JSON.stringify(requests)).not.toContain("of the file");
  });

  test.each([
    ["a picture", { "content-type": "image/jpeg" }, picture, undefined, { sent: { state: "unsupported" }, sentSize: picture.length }],
    ["a file whose content Chrome leaves out", { "content-type": "text/plain" }, "", 300, { sent: { state: "unsupported" }, sentSize: 300 }],
    ["text in bytes", { "content-type": "application/json" }, `{"a":1}`, undefined, { sent: { state: "complete", text: `{"a":1}` } }],
    ["text before a file that Chrome leaves out", { "content-type": "text/plain" }, "words", 300, { sent: { state: "cut", text: "words" } }],
    ["a form without its end", multipart, field("note", "hello"), undefined, { sent: { state: "unsupported" }, sentSize: field("note", "hello").length }],
    ["nothing", { "content-type": "text/plain" }, "", 0, { sent: { state: "absent" } }],
  ] as const)("without a form has its text, or its size: %s", async (_, headers, body, wire, expected) => {
    const { requests } = await uploaded(body, { headers, ...(wire === undefined ? {} : { wire }) });
    const { sent, sentSize } = requests[0] ?? {};
    expect<unknown>({ sent, ...(sentSize === undefined ? {} : { sentSize }) }).toEqual(expected);
  });

  test("above the largest answer of Chrome says so, with its size", async () => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Network.getRequestPostData s", Effect.fail(new AnswerTooLarge({ budget: 1 })));
        const onWire = { method: "Network.requestWillBeSentExtraInfo", params: { requestId: "up", headers: { "Content-Length": "20000000" } }, sessionId: tab.session };
        return yield* recordedOn(feed, {}, () => feed.publish([onWire, ...exchange({ id: "up", method: "POST", headers: multipart, sent: "omitted" })]));
      }),
    );
    expect([receipt.unheard, requests[0]?.evidence, requests[0]?.sent.state, requests[0]?.sentSize]).toEqual([1, "body-unavailable", "overLimit", 20_000_000]);
  });
});

describe("a WebSocket in a recording", () => {
  const event = (name: string, params: object): Event => ({ method: `Network.webSocket${name}`, params: { requestId: "w", ...params }, sessionId: tab.session });
  const address = "wss://shop.example/live?room=7";
  const opening = (url = address, headers: Readonly<Record<string, string>> = {}) => [
    event("Created", { url }),
    event("WillSendHandshakeRequest", { timestamp: 1000, wallTime: 5, request: { headers } }),
    event("HandshakeResponseReceived", { timestamp: 1000.04, response: { status: 101, headers: { Upgrade: "websocket" } } }),
  ];
  const carried = (direction: "Sent" | "Received", payloadData: string | Uint8Array, seconds = 0, opcode = typeof payloadData === "string" ? 1 : 2) =>
    event(`Frame${direction}`, { timestamp: 1000 + seconds, response: { opcode, mask: false, payloadData: typeof payloadData === "string" ? payloadData : Buffer.from(payloadData).toString("base64") } });
  const closed = event("Closed", { timestamp: 1002 });
  const bytes = (text: string) => new TextEncoder().encode(text);

  test("has its address, its times and each message with its direction and its content", async () => {
    const { requests, messages, receipt } = await recorded({}, [...opening(), carried("Sent", `{"join":"room"}`, 0.1), carried("Received", "hello Zoë", 0.25), closed]);
    expect(requests as ReadonlyArray<unknown>).toEqual([
      { reference: 1, at: 5_000, until: 7_000, kind: "WebSocket", evidence: "unlinked", method: "GET", address, status: 101, headers: { sent: {}, received: { Upgrade: "[redacted:header]" } }, sent: { state: "absent" }, received: { state: "absent" } },
    ]);
    expect(messages as ReadonlyArray<unknown>).toEqual([
      { socket: 1, at: 5_100, sent: { state: "complete", text: `{"join":"room"}` } },
      { socket: 1, at: 5_250, received: { state: "complete", text: "hello Zoë" } },
    ]);
    expect([receipt.hops, receipt.candidates]).toEqual([1, []]);
  });

  test("holds no credential in its address or a message, whichever way it came first", async () => {
    const { requests, messages } = await recorded({ holds: [slashed] }, [
      { id: "a", headers: { authorization: `Bearer ${mixed}` } },
      ...opening(`wss://shop.example/live?access_token=${mixed}`, { Cookie: `sid=${mixed}` }),
      carried("Sent", JSON.stringify({ text: `see ${slashed}`, token: mixed })),
      carried("Received", `42["told","${mixed}"]`),
      carried("Received", bytes(`{"session_token":"correctHorseBattery"}`)),
      { id: "b", url: `${site}/find?q=correctHorseBattery` },
    ]);
    const stored = JSON.stringify([requests, messages]);
    for (const value of [mixed, slashed, encodeURIComponent(slashed), "correctHorse"]) expect(stored).not.toContain(value);
    expect(messages.map(({ sent, received }) => (sent ?? received)?.state)).toEqual(["complete", "complete", "complete"]);
  });

  test("holds no typed text and no protected message", async () => {
    const { messages } = await recorded({ typed: ["hello world"] }, [...opening(), carried("Sent", `{"text":"hello world"}`), carried("Received", JSON.stringify({ message: { text: "two", viewOnce: true } }))]);
    expect(messages.map(({ sent, received }) => textOf(sent ?? received))).toEqual([`{"text":"[typed:1]"}`, `{"message":"[protected]"}`]);
  });

  test("names why the content of a message is not there", async () => {
    const { messages } = await recorded({}, [
      ...opening(),
      carried("Received", new Uint8Array([0x22, 0xff, 0x22])),
      carried("Received", bytes("a\u0000b")),
      carried("Received", "", 0, 9),
      carried("Sent", ""),
      carried("Sent", new Uint8Array()),
      event("FrameReceived", {}),
      carried("Received", "x".repeat(8 * mebibyte + 1)),
    ]);
    expect(messages.map(({ sent, received, size }): unknown => [(sent ?? received)?.state, size])).toEqual([["unsupported", 3], ["unsupported", 3], ["absent", undefined], ["absent", undefined], ["unavailable", undefined], ["unavailable", undefined], ["overLimit", 8 * mebibyte + 1]]);
  });

  test("that was open before has no address, and its messages are there", async () => {
    const { requests, messages } = await recorded({}, [carried("Received", "one"), carried("Received", "two", 0.5), closed]);
    expect(requests).toMatchObject([{ kind: "WebSocket", address: null, status: null, headers: null }]);
    expect(messages.map(({ socket, received }) => [socket, textOf(received)])).toEqual([[1, "one"], [1, "two"]]);
    expect((messages[1]?.at ?? 0) - (messages[0]?.at ?? 0)).toBe(500);
  });

  test("that fails names the error of Chrome alone", async () => {
    const { requests } = await recorded({}, [event("Created", { url: address }), event("FrameError", { timestamp: 1001, errorMessage: `WebSocket connection to '${mixed}' failed: net::ERR_CONNECTION_REFUSED` }), closed]);
    expect(requests).toMatchObject([{ address, status: null, failed: { error: "net::ERR_CONNECTION_REFUSED" } }]);
    expect(JSON.stringify(requests)).not.toContain(mixed);
  });

  test("keeps only the names of its messages when the recording missed something, and nothing without the saved secrets", async () => {
    const steps = [...opening(), carried("Sent", `{"note":"a plain word"}`)];
    const lost = await recorded({}, [...steps, skipped(tab.session)]);
    expect(lost.receipt.closed).toBe("lost");
    expect(textOf(lost.messages[0]?.sent)).toContain("note");
    expect(JSON.stringify([lost.messages, lost.requests])).not.toMatch(/plain|live|room=7/u);
    const unread = await recorded({ required: ["never"] }, steps);
    expect(unread.messages).toMatchObject([{ sent: { state: "unavailable" } }]);
    expect(unread.requests).toMatchObject([{ address: null, headers: null }]);
  });

  test("counts each message that has no room", async () => {
    const ping = carried("Received", "", 0, 9);
    const { messages, receipt } = await recorded({}, [...opening(), ...Array.from({ length: 66_000 }, () => ping)]);
    expect([messages.length + receipt.excluded, receipt.excluded > 0, receipt.sockets.received]).toEqual([66_000, true, 66_000]);
  });
});

describe("a cookie in a recording", () => {
  const over = "li_at=; Path=/; Max-Age=0";

  test("names the reply that set, deleted or refused it, also in a chain of redirects", async () => {
    const { cookies } = await recorded({}, [
      withCookies("r", { sets: ["one=1; Path=/; HttpOnly", "old=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT"] }),
      { id: "r", url: `${site}/one`, until: "sent" },
      { id: "r", url: `${site}/two`, redirects: { status: 302, headers: {} }, until: "sent" },
      { id: "r", url: `${site}/three`, redirects: { status: 307, headers: {}, isTold: false }, until: "sent" },
      withCookies("r", { sets: [over], refused: [["far=1; Domain=other.example", "InvalidDomain"]] }),
      { id: "r", url: `${site}/four`, redirects: { status: 302, headers: {} } },
    ]);
    expect(cookies.map(({ request, by, change, name, domain, reasons }): unknown => [request, by, change, String(name), domain, reasons])).toEqual([
      [1, "reply", "set", "one", undefined, []],
      [1, "reply", "deleted", "old", undefined, []],
      [3, "reply", "deleted", "li_at", undefined, []],
      [3, "browser", "refused", "far", "other.example", ["InvalidDomain"]],
    ]);
  });

  test("is there when its reply belongs to a frame, or to a request from before the recording", async () => {
    const { cookies, requests } = await recorded({}, [
      { id: "framed", frame: "child", until: "sent" },
      withCookies("framed", { sets: ["in_frame=1"] }),
      withCookies("earlier", { sets: [over] }),
      withCookies("elsewhere", { session: "another tab", sets: ["foreign=1"] }),
    ]);
    expect(requests).toEqual([]);
    expect(cookies.map(({ request, change, name }): unknown => [request, change, String(name)])).toEqual([
      [undefined, "set", "in_frame"],
      [undefined, "deleted", "li_at"],
    ]);
  });

  test("is there when its page goes away after the reply", async () => {
    const { cookies, receipt } = await recorded({ navigates: true }, [{ id: "r" }, withCookies("r", { sets: [over] }), navigated("l2")]);
    expect([receipt.closed, cookies.map(({ request, change, name }): unknown => [request, change, String(name)])]).toEqual(["ended", [[1, "deleted", "li_at"]]]);
  });

  test("that Chrome holds back is there once, and one of another path is not", async () => {
    const withheld = [["li_at", mixed, "SameSiteLax"], ["deep", "1", "NotOnPath"], ["sent", "1", ""]] as const;
    const { cookies } = await recorded({}, [{ id: "a" }, withCookies("a", { withheld }), { id: "b" }, withCookies("b", { withheld })]);
    expect(cookies.map(({ request, by, change, name, reasons }): unknown => [request, by, change, String(name), reasons])).toEqual([[1, "browser", "withheld", "li_at", ["SameSiteLax"]]]);
  });

  test("has a mark in place of its value, the same for the same value, and no secret in its name, its domain or its path", async () => {
    const { cookies } = await recorded({ typed: ["hunter family"], holds: [slashed] }, [
      { id: "a" },
      withCookies("a", { sets: [`li_at=${mixed}; Path=/`, `again=${mixed}`, "other=1", `${mixed}=1`, "hunter family=1", `known=1; Domain=${mixed}.example; Path=/${slashed}`], refused: [[`lost=${mixed}`, "SecureOnly"]] }),
      withCookies("a", { withheld: [["held", mixed, "SameSiteLax"]] }),
    ]);
    const valueOf = (of: string): unknown => cookies.find(({ name }) => String(name) === of)?.value;
    expect(valueOf("li_at")).toMatch(/^\[value:s:\d+\]$/u);
    expect([valueOf("again"), valueOf("lost"), valueOf("held")]).toEqual([valueOf("li_at"), valueOf("li_at"), valueOf("li_at")]);
    expect(valueOf("other")).toBe("[value:short]");
    expect(cookies).toHaveLength(8);
    for (const secret of [mixed, slashed, "hunter"]) expect(JSON.stringify(cookies)).not.toContain(secret);
  });

  test("keeps the others, and its own change without its name, when its name cannot be read", async () => {
    const { cookies, requests } = await recorded({}, [
      { id: "a", body: "{}" },
      withCookies("a", { sets: [`${"n".repeat(5_000)}=1; Path=/`, "kept=1", over], refused: [[`${"%25".repeat(9)}%41=1; Domain=${"d".repeat(5_000)}`, "SecureOnly"]] }),
    ]);
    expect(states(requests)).toEqual([["absent", "complete"]]);
    expect(cookies.map(({ request, change }): unknown => [request, change])).toEqual([[1, "set"], [1, "set"], [1, "deleted"], [1, "refused"]]);
    expect(cookies.slice(0, 3).map(({ name }) => String(name))).toEqual(["[redacted:shape]", "kept", "li_at"]);
    expect(JSON.stringify(cookies)).not.toMatch(/n{20}|d{20}/u);
  });

  const member = written("48392", "01748");

  test.each([
    ["of a page of another website that a request goes out without", { withheld: [["sid", member, "SameSiteLax"]] }],
    ["of another path", { withheld: [["sid", member, "NotOnPath"]] }],
    ["without a name that Chrome holds back", { withheld: [["", member, "SameSiteLax"]] }],
    ["without a name that a reply sets", { sets: [member] }],
    ["that Chrome refused", { refused: [[`sid=${member}`, "SecureOnly"]] }],
  ] as const)("%s stands in no body and no address", async (_, jar) => {
    const { requests } = await recorded({}, [{ id: "a", body: JSON.stringify({ member, shown: "kept" }) }, { id: "b", url: `${site}/users/${member}/inbox?of=${member}` }, withCookies("b", jar)]);
    expect(textOf(requests[0]?.received)).toContain("kept");
    expect(JSON.stringify(requests)).not.toContain(member);
  });

  test("is the same cookie in a header, which has one letter per byte, and in Chrome's own words", async () => {
    const [words, bytes] = [`Müller-${member}`, Buffer.from(`Müller-${member}`).toString("latin1")];
    const reply = withCookies("a", { sets: [`sid=${bytes}`, `far=${bytes}`], refused: [] });
    const { cookies } = await recorded({}, [{ id: "a" }, withCookies("a", { withheld: [["sid", words, "SameSiteLax"]] }), { ...reply, params: { ...Object(reply.params), blockedCookies: [{ cookieLine: `far=${words}`, blockedReasons: ["SecureOnly"] }] } }]);
    expect(cookies.map(({ change, name }): unknown => [change, String(name)])).toEqual([["withheld", "sid"], ["set", "sid"], ["refused", "far"]]);
    expect(new Set(cookies.map(({ value }) => value)).size).toBe(1);
  });

  test("masks a word as its value only under the name of a credential, also when another name came first", async () => {
    const words = async (...names: ReadonlyArray<string>) => textOf((await recorded({}, [{ id: "a", body: '{"to":"harbor-blue"}' }, withCookies("a", { withheld: names.map((name) => [name, "harbor-blue", "NotOnPath"]) })])).requests[0]?.received);
    expect(await words("theme")).toContain("harbor-blue");
    expect(await words("theme", "session")).not.toContain("harbor-blue");
  });

  const ends = async (attributes: string, date?: string) => {
    const answered = withCookies("a", { sets: [`sid=1; ${attributes}`] });
    const headers = { ...Object(Reflect.get(Object(answered.params), "headers")), ...(date === undefined ? {} : { Date: date }) };
    const { cookies } = await recorded({}, [{ id: "a" }, { ...answered, params: { ...Object(answered.params), headers } }]);
    expect(cookies).toHaveLength(1);
    const { change, expires, at } = cookies[0] ?? {};
    return [change, expires, at] as const;
  };

  test.each([
    "Expires=0",
    "Expires=-1",
    "Expires=2000",
    "Expires=Thu, 01 Jan 1970",
    "Expires=Thu, 01 Foo 1970 00:00:00 GMT",
    "Expires=Sat, 31 Feb 1970 00:00:00 GMT",
    "Expires=Thu, 01 Jan 1970 25:00:00 GMT",
    "Expires=session",
    "Expires",
  ])("is set for the session by a reply that Chrome reads no date in: %s", async (attributes) => {
    expect((await ends(attributes)).slice(0, 2)).toEqual(["set", undefined]);
  });

  test.each([
    ["Thu, 01 Jan 1970 00:00:00 GMT", 0],
    ["Thu, 01-Jan-1970 00:00:10 GMT", 10_000],
    ["Thu, 01-Jan-70 00:00:10 GMT", 10_000],
    ["01 January 1970 0:0:10", 10_000],
    ["jan 1 00:00:10 1970", 10_000],
    ["Wed, 31 Dec 2098 23:59:59 GMT", undefined],
  ] as const)("ends at the date of its reply in every form that Chrome reads: %s", async (date, past) => {
    const [change, expires, at = 0] = await ends(`Expires=${date}`);
    if (past !== undefined) expect([change, expires]).toEqual(["deleted", undefined]);
    else expect([change, Number(expires) - at]).toEqual(["set", 400 * 24 * 60 * 60 * 1000]);
  });

  test("ends by the clock of its server", async () => {
    const from = (minutes: number) => new Date(Math.floor(Date.now() / 1000) * 1000 + minutes * 60_000).toUTCString();
    const lasts = async (attributes: string, date?: string) => {
      const [change, expires, at = 0] = await ends(attributes, date);
      return [change, expires === undefined ? undefined : Math.round((expires - at) / 60_000)];
    };
    expect(await lasts(`Expires=${from(-30)}`, from(-60))).toEqual(["set", 30]);
    expect(await lasts(`Expires=${from(30)}`, from(60))).toEqual(["deleted", undefined]);
    expect(await lasts(`Expires=${from(30)}`)).toEqual(["set", 30]);
    expect(await lasts(`Expires=${from(30)}`, "no date")).toEqual(["set", 30]);
    expect(await lasts(`Max-Age=1800; Expires=${from(-90)}`, from(-60))).toEqual(["set", 30]);
  });

  test("keeps its name also where a part of it reads like a secret, and masks a part that is one", async () => {
    const hash = written("0a1b2c3d4e5f6071", "8293a4b5c6d7e8f9");
    const names = [`SSESS${hash}`, `wordpress_logged_in_${hash}`, written("sb-abcdefghij", "klmnopqrst-auth-token"), "ASPSESSIONIDQQCDRTSA", `${hash}_mixpanel`];
    const named = async (sets: ReadonlyArray<string>) => (await recorded({}, [{ id: "a" }, withCookies("a", { sets })])).cookies.map(({ name }) => String(name));
    expect(await named(names.map((name) => `${name}=1`))).toEqual(names);
    const [own] = await named([`wordpress_${hash}=1`, `session=${hash}`]);
    expect(own).toMatch(/^wordpress_\[redacted:known/u);
  });

  test("that Chrome holds back is there again when the room was full the first time", async () => {
    const withheld = [["li_at", "x".repeat(1.5 * mebibyte), "SameSiteLax"]] as const;
    const fills = Array.from({ length: 7 }, (_, index) => ({ id: `${index}`, url: `${site}/${"x".repeat(mebibyte)}`, until: "sent" }) as const);
    const { receipt } = await recorded({}, [...fills, { id: "a", until: "sent" }, withCookies("a", { withheld }), withCookies("b", { withheld })]);
    expect(receipt.excluded).toBe(2);
  });

  test("keeps no value when the recording missed an event", async () => {
    const { cookies, receipt } = await recorded({}, [{ id: "a" }, withCookies("a", { sets: [over] }), skipped(tab.session)]);
    expect([receipt.closed, cookies.map(({ name, change, value }): unknown => [name, change, value])]).toEqual(["lost", [["li_at", "deleted", undefined]]]);
  });

  test("counts as excluded when the room is full, and the next reply keeps its request", async () => {
    const { cookies, receipt } = await recorded({}, [
      ...Array.from({ length: 7 }, (_, index) => ({ id: `${index}`, url: `${site}/${"x".repeat(mebibyte)}`, until: "sent" }) as const),
      { id: "r", until: "sent" },
      withCookies("r", { sets: [`large=${"x".repeat(1.5 * mebibyte)}`] }),
      { id: "r", redirects: { status: 302, headers: {} }, until: "answered" },
      withCookies("r", { sets: [over] }),
    ]);
    expect([receipt.excluded, cookies.map(({ request, name }): unknown => [request, String(name)])]).toEqual([1, [[9, "li_at"]]]);
  });
});

describe("a request in a recording that missed something", () => {
  const word = written("harbor", "seven");
  const lost = async (exchanges: ReadonlyArray<Exchange | Event>, setup: Parameters<typeof recorded>[0] = {}) => await recorded(setup, [...exchanges, skipped(tab.session)]);
  const numbered = (text: unknown) => String(text).replace(/\[value:[a-z]+:\d+\]/gu, "[#]");

  test("names each cookie as a whole recording does", async () => {
    const names = [written("SSESS0a1b2c3d4e5f60", "718293a4b5c6d7e8f9"), ".AspNetCore.Session", "li_at"];
    const jar = [withCookies("a", { sets: [...names, word].map((name) => `${name}=1`) }), withCookies("a", { sends: [...names, word].map((name) => [name, "1"] as const) })];
    const exchanges = [{ id: "a", body: JSON.stringify({ word }) }, ...jar];
    const { requests, cookies } = await lost(exchanges);
    expect(cookies.map(({ name }) => String(name))).toEqual([...names, word]);
    expect(requests[0]?.cookies?.map(String)).toEqual([...names, word]);
    expect((await recorded({}, exchanges)).cookies.map(({ name }) => String(name))).toEqual([...names, word]);
  });

  test("has its host, its status, and the names of its fields and headers, and a mark for each value", async () => {
    const { requests, receipt } = await lost([
      {
        id: "a",
        url: `${site}:8443/members/${word}?page=2&filter=${word}#${word}`,
        method: "POST",
        status: 403,
        headers: { "x-shop-note": word, "content-type": "application/x-www-form-urlencoded" },
        sent: `first=${word}&second=`,
        answered: { "content-type": "application/json", "x-shop-place": word },
        body: JSON.stringify({ items: [{ title: word, count: 1_234_567_890, isNew: true, gone: null, empty: "" }, []] }),
      },
    ]);
    const [request] = requests;
    expect([receipt.closed, request?.status, request?.method, numbered(request?.address)]).toEqual(["lost", 403, "POST", `${site}:8443/[path:1]/[path:2]?page=[value:short]&filter=[#]#[#]`]);
    expect(JSON.parse(numbered(JSON.stringify(request?.headers)))).toEqual({ sent: { "x-shop-note": "[#]", "content-type": "[#]" }, received: { "content-type": "[#]", "x-shop-place": "[#]" } });
    expect([request?.sent.state, numbered(textOf(request?.sent))]).toEqual(["outline", "first=[#]&second="]);
    expect([request?.received.state, numbered(textOf(request?.received))]).toEqual(["outline", '{"items":[{"title":"[#]","count":"[#]","isNew":"[value:short]","gone":null,"empty":""},[]]}']);
  });

  test("keeps the time and the error of a request without any reply", async () => {
    const { requests, receipt } = await lost([
      { id: "a", at: 5_000, url: `${site}/${word}`, until: "sent" },
      { method: "Network.loadingFailed", params: { requestId: "a", errorText: "net::ERR_INTERNET_DISCONNECTED" }, sessionId: tab.session },
    ]);
    const [request] = requests;
    expect([receipt.closed, request?.at, request?.failed, request?.status, numbered(request?.address)]).toEqual(["lost", 5_000, { error: "net::ERR_INTERNET_DISCONNECTED" }, null, `${site}/[path:1]`]);
  });

  test("tells the parts of its paths apart, short ones too, and tells nothing else about them", async () => {
    const paths = ["/api/cart", "/api/user", `/${word}/cart/`, `/${encodeURIComponent(`${word} ü`)}`, `/${word}%20%C3%BC`, "//"];
    const { requests, cookies } = await lost([...paths.map((path, at) => ({ id: String(at), url: `${site}${path}?a=${word}` })), withCookies("0", { sets: [`sid=${word}; Path=/${word}/cart`] })]);
    expect(requests.map(({ address }) => String(address).replace(/\?.*/u, "").replace(site, ""))).toEqual(["/[path:3]/[path:2]", "/[path:3]/[path:4]", "/[path:1]/[path:2]/", "/[path:5]", "/[path:5]", "//"]);
    expect([cookies.map(({ path }) => String(path)), JSON.stringify(requests).includes(word)]).toEqual([["/[path:1]/[path:2]"], false]);
  });

  test("has a mark for the name of a cookie from 65 letters on, and a whole recording has the name", async () => {
    const [long, next] = ["app.".padEnd(65, "plain."), "app.".padEnd(64, "plain.")];
    const jar = [[long, "1"], [next, "1"]] as const;
    const exchanges = [{ id: "a" }, withCookies("a", { sends: jar }), withCookies("a", { sets: jar.map(([name]) => `${name}=1`) })];
    const shown = ({ requests, cookies }: Taken) => [requests[0]?.cookies?.map(String), cookies.map(({ name }) => String(name))];
    expect(shown(await lost(exchanges))).toEqual([[expect.stringMatching(/^\[value:[a-z]+:\d+\]$/u), next], [expect.stringMatching(/^\[value:[a-z]+:\d+\]$/u), next]]);
    expect(shown(await recorded({}, exchanges))).toEqual([[long, next], [long, next]]);
  });

  test("has the same mark for the same value in each place, and no number for a short one", async () => {
    const spaced = `${word} ü@shop.example`;
    const { requests } = await lost([
      { id: "a", url: `${site}/${word}?a=${word}&b=${slashed.replace("/", "-")}`, headers: { "x-shop-note": word }, body: JSON.stringify({ c: word, d: "4938" }) },
      { id: "b", url: `${site}/${encodeURIComponent(spaced)}?a=${encodeURIComponent(spaced)}#${encodeURIComponent(spaced)}`, body: JSON.stringify([spaced]) },
    ]);
    for (const request of requests) {
      const marks = JSON.stringify(request).match(/\[value:[a-z]+:\d+\]/gu) ?? [];
      expect(marks.filter((mark) => mark === marks[0])).toHaveLength(3);
    }
    expect(JSON.stringify(requests)).toContain('\\"d\\":\\"[value:short]\\"');
  });

  test("takes no number of the recordings that follow, and its marks are its own", async () => {
    const marks = makeMarks("s", 3);
    const body = (...values: ReadonlyArray<string>) => JSON.stringify(values.map((value) => `${value} ${mixed}`));
    await lost([{ id: "a", body: body("one", "two", "three", "four") }], { marks });
    const { requests } = await recorded({ marks }, [{ id: "a", body: JSON.stringify([mixed, mixed]) }]);
    expect(textOf(requests[0]?.received)).toBe('["[value:s:1]","[value:s:1]"]');
    const again = await lost([{ id: "a", body: JSON.stringify([mixed]) }], { marks });
    expect(textOf(again.requests[0]?.received)).toMatch(/^\["\[value:(?!s:)[a-z]+:\d\]"\]$/u);
  });

  const shapes: ReadonlyArray<readonly [place: string, exchange: Omit<Exchange, "id">]> = [
    ["a segment of the path", { url: `${site}/a/${word}/b` }],
    ["an encoded segment", { url: `${site}/a/${encodeURIComponent(`${word} ü`)}` }],
    ["the query", { url: `${site}/?q=${word}` }],
    ["a query that is no field", { url: `${site}/?${word}` }],
    ["a query that ends in padding", { url: `${site}/?${word}==` }],
    ["a query that ends in one sign of padding", { url: `${site}/?${word}=` }],
    ["a text that is sent as a form", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent: `Dear ${word}, one & two = three` }],
    ["a form that is no field", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent: word }],
    ["the user of the address", { url: `https://${word}:${word}@shop.example/` }],
    ["a header", { headers: { authorization: word } }],
    ["a header that is readable otherwise", { headers: { accept: word } }],
    ["a header of the reply", { answered: { location: `/${word}`, "content-type": "text/html" } }],
    ["a JSON string", { body: JSON.stringify([word]) }],
    ["JSON in JSON", { body: JSON.stringify({ inner: JSON.stringify({ deep: word }) }) }],
    ["a page", { answered: { "content-type": "text/html" }, body: `<p>${word}</p>` }],
    ["plain text", { answered: { "content-type": "text/plain" }, body: word }],
    ["an event stream", { answered: { "content-type": "text/event-stream" }, body: `event: ${word}\ndata: {"a":"${word}"}\n\n` }],
    ["lines of JSON", { answered: { "content-type": "application/x-ndjson" }, body: `{"a":"${word}"}\n{"b":"${word}"}` }],
    ["JSON that is broken", { body: `{"a":"${word}"` }],
    ["a form", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent: `a=${word}&b=${word}` }],
    ["the type of the reply", { answered: { "content-type": `application/json; charset=${word}` }, body: "{}" }],
  ];

  test.each(shapes)("holds no text that nobody knows as a secret in %s", async (_, one) => {
    const taken = await lost([{ id: "a", body: "", ...one }, withCookies("a", { sets: [`li_at=${word}; Path=/${word}`] })]);
    expect(taken.requests).toHaveLength(1);
    for (const secret of [word, word.toUpperCase()]) expect(JSON.stringify(taken)).not.toContain(secret);
  });

  test("has a mark for a random text that stands between the fields, with and without padding, and the name of an empty field", async () => {
    const short = written("kQ7mP2v", "L9rT");
    const { requests } = await lost([short, `${short}=`, `${short}==`].map((one, at) => ({ id: `${at}`, url: `${site}/?page=1&${one}&empty=` })));
    expect(requests.map(({ address }) => [String(address).includes(short), String(address).endsWith("&empty=")])).toEqual([[false, true], [false, true], [false, true]]);
  });

  const named = async (names: ReadonlyArray<string>, beside: ReadonlyArray<Exchange | Event> = [], setup: Parameters<typeof recorded>[0] = {}) => {
    const { requests } = await lost([{ id: "a", body: JSON.stringify(Object.fromEntries(names.map((name) => [name, null]))) }, ...beside], setup);
    return Object.keys(JSON.parse(textOf(requests[0]?.received) ?? "null"));
  };
  const holder = written("harbor-", "4938170026");

  test.each<readonly [secret: string, name: string, beside: ReadonlyArray<Exchange | Event>, setup: Parameters<typeof recorded>[0]]>([
    ["a secret of an account", holder, [], { holds: [holder] }],
    ["the value of a cookie", holder, [withCookies("a", { sets: [`who=${holder}; Path=/`] })], {}],
    ["a token of another reply", holder, [{ id: "b", body: JSON.stringify({ access_token: holder }) }], {}],
    ["a typed text", holder, [], { typed: [holder] }],
    ["a random text", mixed, [], {}],
  ])("has a mark in place of %s in a name, alone and as a part of it", async (_, secret, beside, setup) => {
    const [alone, part, plain] = await named([secret, `user.${secret}`, "plain"], beside, setup);
    expect([alone, part].join()).not.toContain(secret);
    expect([alone?.startsWith("["), part?.startsWith("user.["), plain]).toEqual([true, true, "plain"]);
  });

  test("has a known secret, a typed text and a random text out of the names of fields and headers, too", async () => {
    const { requests } = await lost([{ id: "a", url: `${site}/?${word}=1&${mixed}=1&known_name=1`, headers: { [mixed]: "1", [word]: "1" } }], { typed: [word], holds: ["known_name"] });
    for (const secret of [mixed, word, "known_name"]) expect(JSON.stringify(requests)).not.toContain(secret);
  });

  test("has a mark in place of a name with more than 64 characters", async () => {
    expect(await named(["plain ".repeat(11), "plain"])).toEqual([expect.stringMatching(/^\[value:[a-z]+:\d\]$/u), "plain"]);
  });

  test("keeps each other name: of a structure, of an ordinary field whose name is a value elsewhere, of a person", async () => {
    const names = ["@type", "$type", "*elements", "first name", "items[]", "a.b", "address1", "x-y", "title", "likes", "ghopper", "user_48213", "ids[4915112345678]", "ada@shop.example", "urn:li:fsd_profile:ada"];
    const beside = [{ id: "b", url: `${site}/?sort=title`, body: JSON.stringify({ field: "likes", owner: "ghopper" }) }];
    expect(await named(names, beside)).toEqual(names);
    const person = { first: "Ada", last: "Example" };
    const people = { ada: person, bob: person, eve: person };
    const { requests } = await lost([{ id: "a", body: JSON.stringify({ people }) }]);
    expect(Object.keys(JSON.parse(textOf(requests[0]?.received) ?? "{}").people)).toEqual(["ada", "bob", "eve"]);
  });

  test("keeps two fields apart whose names have the same mark", async () => {
    expect(await named(["493817", "493818"], [], { typed: ["493817", "493818"] })).toHaveLength(2);
  });

  test("has the cookies of its replies, with the request, and no guess about a change without one", async () => {
    const taken = await lost([{ id: "a" }, withCookies("a", { sends: [["li_at", mixed]] }), withCookies("a", { sets: ["li_at=; Path=/; Max-Age=0"] })]);
    expect(taken.cookies.map(({ request, by, change, name }): unknown => [request, by, change, String(name)])).toEqual([[1, "reply", "deleted", "li_at"]]);
    expect([taken.requests[0]?.cookies?.map(String), taken.observed?.cookies]).toEqual([["li_at"], "unread"]);
  });

  test("names no request for a cookie when it is open which one of a chain it belongs to", async () => {
    const taken = await lost([{ id: "a", until: "sent" }, { id: "a", redirects: { status: 302, headers: {} } }, withCookies("a", { sets: ["li_at=; Path=/; Max-Age=0"] })]);
    expect(taken.cookies.map(({ request, change }): unknown => [request, change])).toEqual([[undefined, "deleted"]]);
  });

  test.each([[true, lost], [false, async (exchanges: ReadonlyArray<Exchange | Event>) => await recorded({}, exchanges)]] as const)("names no request for a cookie of a chain whose first request went out before, and the recording is lost: %p", async (isLost, taking) => {
    const went = { method: "Network.requestWillBeSent", params: { requestId: "a", loaderId: tab.loader, documentURL: site, type: "Fetch", timestamp: 1, wallTime: 1, request: { url: `${site}/next`, method: "GET", headers: {} }, redirectResponse: { status: 302, headers: {} }, redirectHasExtraInfo: true }, sessionId: tab.session };
    const taken = await taking([withCookies("a", { sets: ["li_at=1; Path=/"] }), went, withCookies("a", { sends: [["li_at", "1"]] })]);
    expect([taken.receipt.closed === "lost", taken.cookies.map(({ request, change, name }): unknown => [request, change, String(name)]), taken.requests.map(({ cookies }) => cookies)]).toEqual([isLost, [[undefined, "set", "li_at"]], [undefined]]);
  });

  test("is bare when a place for known secrets does not answer", async () => {
    const taken = await lost([{ id: "a", body: JSON.stringify({ name: word }) }], { custodians: Effect.succeed([]) });
    expect([taken.requests.map(({ address, received: { state } }): unknown => [address, state]), taken.cookies]).toEqual([[[null, "unavailable"]], []]);
  });

  test("keeps its full masked text when it failed and nothing was missed", async () => {
    const { requests, receipt } = await recorded({}, [{ id: "a", url: `${site}/orders`, until: "failed" }, { id: "b", url: `${site}/login`, status: 401, body: JSON.stringify({ reason: "signed out" }) }]);
    expect([receipt.closed, requests.map(({ address, received: body }): unknown => [String(address), textOf(body)])]).toEqual(["ended", [[`${site}/orders`, undefined], [`${site}/login`, '{"reason":"signed out"}']]]);
  });
});

describe("the end of a session in a recording", () => {
  const over = "li_at=; Path=/; Max-Age=0";
  const session = stored("li_at", mixed, { httpOnly: true });

  const ending = (before: ReadonlyArray<StoredCookie>, after: ReadonlyArray<StoredCookie>, events: ReadonlyArray<Exchange | Event> = [], setup: Parameters<typeof recorded>[0] = {}, windows: ReadonlyArray<string> = []) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.earlier.push(alone("window"), alone("hidden"));
        for (const window of windows) feed.replies.set(`Browser.getWindowForTarget ${window}`, Effect.succeed({ windowId: 1 }));
        feed.stored.push(...before);
        return yield* recordedOn(feed, setup, () =>
          Effect.andThen(
            feed.publish(events.flatMap((item) => ("id" in item ? exchange(item) : [item]))),
            Effect.sync(() => void feed.stored.splice(0, feed.stored.length, ...after)),
          ),
        );
      }),
    );

  const told = ({ cookies }: Taken) => cookies.map(({ request, by, change, name, httpOnly }): unknown => [request, by, change, String(name), httpOnly]);

  test("is the deletion in a reply, once, when a reply deleted the cookie", async () => {
    const taken = await ending([session], [], [{ id: "a" }, { id: "b" }, withCookies("b", { sets: [over] })]);
    expect([told(taken), taken.observed?.cookies]).toEqual([[[2, "reply", "deleted", "li_at", false]], "compared"]);
  });

  test("holds no value that a script cannot read, also when no request sent its cookie", async () => {
    const plain = written("green", "-curtains");
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.stored.push(stored("refresh", mixed, { httpOnly: true, path: "/renew" }), stored("look", plain));
        feed.answer("a", JSON.stringify({ notes: [`Hello ${mixed}.`, `Hello ${plain}.`] }));
        return yield* recordedOn(feed, {}, () => feed.publish(exchange({ id: "a", answered: { "content-type": "application/json" } })));
      }),
    );
    const body = textOf(seen.requests[0]?.received) ?? "";
    expect([body.includes(mixed), body.includes(plain)]).toEqual([false, true]);
  });

  test("holds no value that a script cannot read when its cookie is gone at the end", async () => {
    const plain = written("green", "-curtains");
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.stored.push(stored("look", plain, { httpOnly: true }));
        feed.answer("a", JSON.stringify({ note: `Hello ${plain}.` }));
        return yield* recordedOn(feed, {}, () => Effect.andThen(Effect.sync(() => void (feed.stored.length = 0)), feed.publish(exchange({ id: "a", answered: { "content-type": "application/json" } }))));
      }),
    );
    expect([textOf(seen.requests[0]?.received) !== undefined, JSON.stringify(seen.requests).includes(plain)]).toEqual([true, false]);
  });

  test("holds no value that a WebSocket sets for the site alone", async () => {
    const plain = written("green", "-curtains");
    const shaken = (attribute: string) => ({ method: "Network.webSocketHandshakeResponseReceived", params: { requestId: "ws", timestamp: 1, response: { status: 101, statusText: "", headers: { "Set-Cookie": `look=${plain}; Path=/${attribute}` } } }, sessionId: tab.session });
    const bodies = await Promise.all(["; HttpOnly", ""].map(async (attribute) => textOf((await recorded({}, [shaken(attribute), { id: "a", body: JSON.stringify({ note: `Hello ${plain}.` }) }])).requests[0]?.received) ?? ""));
    expect(bodies.map((body) => [body !== "", body.includes(plain)])).toEqual([[true, false], [true, true]]);
  });

  test("holds no value that a person typed into a password or code field, nor its first letters, and a short one only as a whole value", async () => {
    const [password, code] = [written("Winter", "garten42"), written("60", "41")];
    const typing = (value: string) => Array.from(value, (_, at): Event => ({ method: "Runtime.bindingCalled", params: { name: "entered", payload: `1 ${value.slice(0, at + 1)}`, executionContextId: 7 }, sessionId: tab.session }));
    const words = ["Wint", password.slice(0, 9), password, code, "harbor", "19"];
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("a", JSON.stringify({ notes: words.map((word) => `Hello ${word}.`), values: words, apart: [...code], other: [..."7294"] }));
        return yield* recordedOn(feed, {}, () => Effect.andThen(feed.publish([...typing(password), ...typing(code), ...typing("19")]), feed.publish(exchange({ id: "a", answered: { "content-type": "application/json" } }))));
      }),
    );
    const body = textOf(seen.requests[0]?.received) ?? "";
    expect([words.filter((word) => body.includes(`Hello ${word}.`)), words.filter((word) => body.includes(`"${word}"`))]).toEqual([["Wint", password.slice(0, 9), code, "harbor", "19"], ["harbor", "19"]]);
    expect([body.includes(JSON.stringify([...code])), body.includes(JSON.stringify([..."7294"]))]).toEqual([false, true]);
  });

  test("is the reply that cleared all cookies of its site", async () => {
    const taken = await ending([session, stored("other", "1", { domain: ".elsewhere.example" })], [], [{ id: "a" }, { id: "b" }, { method: "Network.responseReceivedExtraInfo", params: { requestId: "b", headers: { "Clear-Site-Data": '"cache", "cookies"' } }, sessionId: tab.session }]);
    expect(told(taken)).toEqual([[2, "reply", "deleted", "li_at", true]]);
  });

  test("has no reply when no reply deleted the cookie, and tells whether a script can", async () => {
    const taken = await ending([session, stored("theme", "dark")], [], [{ id: "a" }, withCookies("a", { sets: ["theme=dark; Path=/", "li_at=; Path=/deep; Max-Age=0", "li_at=; Domain=other.example; Max-Age=0"] })]);
    expect(told(taken).slice(3)).toEqual([[undefined, "unheard", "deleted", "li_at", true], [undefined, "unheard", "deleted", "theme", false]]);
  });

  test("is the expiry of the cookie when its time is over", async () => {
    const taken = await ending([stored("li_at", mixed, { expires: 1 }), stored("kept", "1", { expires: 99_999_999_999 })], []);
    expect(told(taken)).toEqual([[undefined, "expiry", "deleted", "li_at", false], [undefined, "unheard", "deleted", "kept", false]]);
  });

  test("is Chrome's own when the last window closed and took every cookie without an expiry with it", async () => {
    const [dated, other] = [stored("dated", "1", { expires: 99_999_999_999 }), stored("other", "1", { domain: ".elsewhere.example" })];
    const taken = await ending([session, dated, other], [dated], [gone("window")], {}, ["window"]);
    expect(taken.cookies.map(({ by, change, name, reasons, expires }): unknown => [by, change, String(name), reasons, expires])).toEqual([["browser", "deleted", "li_at", ["LastWindowClosed"], undefined]]);
    expect(told(await ending([session, dated], [dated]))).toEqual([[undefined, "unheard", "deleted", "li_at", true]]);
    for (const [after, closed, windows] of [[[other], "window", ["window"]], [[dated], "window", ["window", "other"]], [[dated], "window", ["window", tab.target]], [[dated], "hidden", ["window"]]] as const) expect(told(await ending([session, dated, other], [...after], [gone(closed)], {}, windows)).at(0)).toEqual([undefined, "unheard", "deleted", "li_at", true]);
    const late = await ending([session, dated], [], [gone("window")], {}, ["window"]);
    expect(late.cookies.map(({ by, name, expires }): unknown => [by, String(name), expires])).toEqual([["browser", "li_at", undefined], ["unheard", "dated", 99_999_999_999_000]]);
  });

  test("has no change of a cookie when the cookie is still there, and the request names it", async () => {
    const taken = await ending([session, stored("held", "1")], [session, stored("held", "1")], [
      { id: "a", status: 401 },
      withCookies("a", { withheld: [["li_at", mixed, ""], ["li_at", mixed, ""], [slashed, "1", ""], ["held", "1", "SameSiteLax"]] }),
      { id: "b" },
    ], { holds: [slashed] });
    expect(taken.requests.map(({ status, cookies }): unknown => [status, cookies?.map(String)])).toEqual([[401, ["li_at", expect.stringMatching(/^\[redacted:/u)]], [200, undefined]]);
    expect([told(taken), taken.observed?.cookies]).toEqual([[[1, "browser", "withheld", "held", false]], "compared"]);
  });

  test("names a cookie that a script set, with a mark in place of its value", async () => {
    const taken = await ending([], [stored("fresh", mixed), stored("replied", "1")], [{ id: "a" }, withCookies("a", { sets: ["replied=1; Path=/"] })]);
    expect(told(taken)).toEqual([[1, "reply", "set", "replied", false], [undefined, "unheard", "set", "fresh", false]]);
    expect(taken.cookies[1]?.value).toMatch(/^\[value:s:\d+\]$/u);
    expect(JSON.stringify(taken)).not.toContain(mixed);
  });

  const member = written("48392", "01748");
  const asks = [{ id: "a", body: JSON.stringify({ member, shown: "kept" }) }, { id: "b", url: `${site}/api/users/${member}/inbox?of=${member}` }] as const;

  test.each([
    ["a script sets for another path", [], [stored("sid", member, { path: "/app" })], {}],
    ["has no name", [], [stored("", member)], {}],
    ["is set behind the last request", [], [stored("sid", member)], { behind: true }],
    ["was there before the action and no request carries", [stored("sid", member, { path: "/app" })], [stored("sid", member, { path: "/app" })], {}],
    ["went away during the action", [stored("sid", member, { path: "/app" })], [], {}],
  ] as const)("holds no value of a cookie that %s, in a body or an address", async (_, before, after, { behind = false }: { readonly behind?: boolean }) => {
    const { requests } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("a", asks[0].body);
        feed.stored.push(...before);
        const changes = Effect.sync(() => void feed.stored.splice(0, feed.stored.length, ...after));
        const asked = Effect.andThen(feed.publish(asks.flatMap(exchange)), Effect.sleep("300 millis"));
        return yield* recordedOn(feed, {}, () => (behind ? Effect.andThen(asked, changes) : Effect.andThen(changes, asked)));
      }),
    );
    expect(textOf(requests[0]?.received)).toContain("kept");
    expect(JSON.stringify(requests)).not.toContain(member);
  });

  test("masks a header that is the short value of a cookie only Chrome's list has", async () => {
    const shown = async (cookies: ReadonlyArray<StoredCookie>) => JSON.stringify((await ending(cookies, cookies, [{ id: "a", headers: { "x-shop-check": "Ab3!x" } }])).requests[0]?.headers);
    expect(await shown([])).toContain("Ab3!x");
    expect(await shown([stored("guard", '"Ab3!x"')])).not.toContain("Ab3!x");
  });

  const inSeconds = (seconds: number) => Date.now() / 1000 + seconds;

  const ends = ({ cookies }: Taken) => cookies.map(({ by, change, name, expires }): unknown => [by, change, String(name), expires === undefined ? undefined : Math.round((expires - Date.now()) / 60_000)]);

  test("names a new end that a script gives a cookie, and none that a reply gave it", async () => {
    const renewed = (seconds: number) => ending([session], [{ ...session, expires: inSeconds(seconds) }], [{ id: "a" }, withCookies("a", { sets: [`li_at=${mixed}; Path=/; Max-Age=3600`] })]);
    expect(ends(await ending([session], [{ ...session, expires: inSeconds(3600) }]))).toEqual([["unheard", "set", "li_at", 60]]);
    expect(ends(await ending([{ ...session, expires: inSeconds(3600) }], [session]))).toEqual([["unheard", "set", "li_at", undefined]]);
    expect(ends(await renewed(3600))).toEqual([["reply", "set", "li_at", 60]]);
    expect(ends(await renewed(7200))).toEqual([["reply", "set", "li_at", 60], ["unheard", "set", "li_at", 120]]);
  });

  test("has one change with the last end for a cookie that a script renews all the time, and the next value apart", async () => {
    const long = `${mixed}${"x".repeat(4_000)}`;
    const at = (end: number, value = long) => stored("sliding", value, { expires: end });
    const taken = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.stored.push(at(10_000));
        return yield* recordedOn(feed, {}, () =>
          Effect.gen(function* () {
            for (let turn = 1; turn <= 2_500; turn += 1) {
              feed.stored.splice(0, 1, at(10_000 + turn, turn > 2_490 ? "next" : long));
              yield* TestClock.adjust("250 millis");
            }
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(taken.observed?.cookies).toBe("compared");
    expect(taken.cookies.map(({ by, change, expires }): unknown => [by, change, expires])).toEqual([["unheard", "set", 12_490_000], ["unheard", "set", 12_491_000], ["unheard", "set", 12_500_000]]);
  });

  const plain = written("harbor", "lights");

  test("has no text when Chrome did not list its cookies at the start, though it does at the end", async () => {
    const taken = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Storage.getCookies undefined", Effect.fail(new Refused({ method: "Storage.getCookies", detail: "" })));
        feed.answer("a", JSON.stringify({ name: plain }));
        return yield* recordedOn(feed, {}, () =>
          Effect.andThen(
            feed.publish(exchange({ id: "a", body: JSON.stringify({ name: plain }) })),
            Effect.sync(() => void feed.replies.delete("Storage.getCookies undefined")),
          ),
        );
      }),
    );
    expect([taken.observed?.cookies, taken.requests.length, JSON.stringify(taken).includes(plain)]).toEqual(["unread", 1, false]);
  });

  test("has no random part of the domain of a cookie", async () => {
    const taken = await ending([], [stored("sid", "1", { domain: `.${mixed.toLowerCase()}.shop.example` })], [{ id: "a", url: `https://${mixed.toLowerCase()}.shop.example/items` }]);
    expect(taken.cookies.map(({ domain }) => String(domain))).toEqual([expect.stringMatching(/^\.\[[^\]]+\]\.shop\.example$/u)]);
  });

  test("names no cookie that the recorded website cannot receive, also when the page asks another site", async () => {
    const before = [stored("foreign", "1", { domain: ".elsewhere.example" }), stored("near", "1", { domain: "deep.shop.example" }), stored("api", "1", { domain: "api.shop.example" }), stored("wide", "1", { domain: ".shop.example" }), stored("host", "1")];
    const taken = await ending(before, [], [{ id: "a", url: "https://www.elsewhere.example/pixel" }, { id: "b", url: "https://api.shop.example/items" }]);
    expect(taken.cookies.map(({ name }) => String(name))).toEqual(["api", "wide", "host"]);
  });

  const listing = async (answers: (feed: Feed) => Effect.Effect<object, BrowserFailure>) =>
    await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.stored.push(session);
        feed.answer("a", JSON.stringify({ name: plain }));
        return yield* recordedOn(feed, {}, () =>
          Effect.gen(function* () {
            feed.stored.splice(0, 1, stored("sid", plain));
            feed.replies.set("Storage.getCookies undefined", answers(feed));
            yield* feed.publish(exchange({ id: "a", url: `${site}/people/${plain}`, body: JSON.stringify({ name: plain }) }));
          }),
        );
      }),
    );
  const unlisted = Effect.fail(new Refused({ method: "Storage.getCookies", detail: "" }));

  test("keeps names alone, without a guess and without a text that could hold an unknown cookie, when Chrome did not list its cookies", async () => {
    const taken = await listing(() => unlisted);
    expect([taken.receipt.closed, taken.receipt.unheard, taken.observed?.cookies, taken.cookies]).toEqual(["lost", 1, "unread", []]);
    expect(Object.keys(JSON.parse(textOf(taken.requests[0]?.received) ?? "{}"))).toEqual(["name"]);
    expect(JSON.stringify(taken)).not.toContain(plain);
  });

  test("keeps its text when Chrome lists its cookies on a later try", async () => {
    const taken = await listing((feed) => {
      let tries = 0;
      return Effect.suspend((): Effect.Effect<object, BrowserFailure> => ((tries += 1) % 3 === 0 ? Effect.succeed({ cookies: feed.stored }) : unlisted));
    });
    expect([taken.receipt.closed, taken.observed?.cookies, taken.requests[0]?.received.state]).toEqual(["ended", "compared", "complete"]);
    expect(JSON.stringify(taken)).not.toContain(plain);
  });

  test("has the time of the change, also when a reply deletes the same cookie later", async () => {
    const taken = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.stored.push(session);
        return yield* recordedOn(feed, {}, () =>
          Effect.gen(function* () {
            feed.stored.length = 0;
            yield* Effect.sleep("2500 millis");
            yield* feed.publish([...exchange({ id: "a" }), withCookies("a", { sets: [over] })]);
          }),
        );
      }),
    );
    expect(told(taken)).toEqual([[1, "reply", "deleted", "li_at", false], [undefined, "unheard", "deleted", "li_at", true]]);
    expect(Number(taken.cookies[0]?.at) - Number(taken.cookies[1]?.at)).toBeGreaterThan(1_500);
  });

  test.each([["/a/folder/of/many/letters/in", "compared"], ["/in", "compared"], [`/${"letters/".repeat(200)}in`, "unread"]] as const)("is unread when the folders of its requests need more room than there is", async (path, kept) => {
    const cookies = makeCookies(makeRoom(1_000), tab.session, () => undefined);
    cookies.look({ cookies: [] }, 0);
    for (const event of exchange({ id: "a", url: `${site}${path}` })) cookies.see(event, 100);
    cookies.look({ cookies: [] }, 250);
    expect(cookies.isCompared()).toBe(kept === "compared");
  });

  const placed = ({ cookies }: Taken) => cookies.map(({ by, change, name, path }): unknown => [by, change, String(name), String(path)]);

  test.each(["", "; Path=", "; Path=out", "; Path"])("is the script's when a reply deletes the cookie of its own folder alone, as a reply with %p does", async (path) => {
    const out = [{ id: "a", url: `${site}/api/session/out` }, withCookies("a", { sets: [`li_at=; Max-Age=0${path}`] })];
    const own = ["reply", "deleted", "li_at", "/api/session"];
    expect(placed(await ending([session], [session], out))).toEqual([own]);
    expect(placed(await ending([session], [], out))).toEqual([own, ["unheard", "deleted", "li_at", "/"]]);
    expect(placed(await ending([{ ...session, path: "/api/session" }], [], out))).toEqual([own]);
  });

  test.each(["/out", "/", ""])("is the reply's when a reply from %p names no path", async (address) => {
    expect(placed(await ending([session], [], [{ id: "a", url: `${site}${address}` }, withCookies("a", { sets: ["li_at=; Max-Age=0"] })]))).toEqual([["reply", "deleted", "li_at", "/"]]);
  });

  test("names the cookie that a script sets for the whole website beside the one of a reply's folder", async () => {
    const taken = await ending([], [stored("li_at", mixed, { path: "/api/session" }), session], [{ id: "a", url: `${site}/api/session/in` }, withCookies("a", { sets: [`li_at=${mixed}`] })]);
    expect(placed(taken)).toEqual([["reply", "set", "li_at", "/api/session"], ["unheard", "set", "li_at", "/"]]);
  });

  const inTurns = (steps: ReadonlyArray<(feed: Feed) => Effect.Effect<unknown>>, before: ReadonlyArray<StoredCookie> = [session]) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.stored.push(...before);
        return yield* recordedOn(feed, {}, () => Effect.forEach(steps, (step) => Effect.andThen(step(feed), TestClock.adjust("250 millis"))));
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
  const holds = (...cookies: ReadonlyArray<StoredCookie>) => (feed: Feed) => Effect.sync(() => void feed.stored.splice(0, feed.stored.length, ...cookies));
  const waits = () => Effect.void;

  test("is the script's when a reply deleted the cookie a moment earlier and a script set it again", async () => {
    const signsOut = (feed: Feed) => Effect.andThen(holds()(feed), feed.publish([...exchange({ id: "a" }), withCookies("a", { sets: [over] })]));
    const taken = await inTurns([signsOut, holds(session), holds()]);
    expect(told(taken)).toEqual([[1, "reply", "deleted", "li_at", false], [undefined, "unheard", "set", "li_at", true], [undefined, "unheard", "deleted", "li_at", true]]);
  });

  test("is the reply's when a script deleted the cookie a moment earlier and set it again", async () => {
    const signsOut = (feed: Feed) => Effect.andThen(holds()(feed), feed.publish([...exchange({ id: "a" }), withCookies("a", { sets: [over] })]));
    const taken = await inTurns([holds(), holds(session), signsOut]);
    expect(told(taken).slice(1)).toEqual([[undefined, "unheard", "deleted", "li_at", true], [undefined, "unheard", "set", "li_at", true]]);
    expect(taken.cookies.slice(1).map(({ at }) => at)).toEqual([250, 500]);
  });

  test("has no change beside the replies that renew a cookie, also when they are heard together", async () => {
    const until = (expires: number) => stored("li_at", mixed, { expires });
    const renews = (feed: Feed) => feed.publish(["a", "b"].flatMap((id) => [...exchange({ id }), withCookies(id, { sets: [`li_at=${mixed}; Path=/; Max-Age=3600`] })]));
    const taken = await inTurns([holds(until(3_600)), holds(until(3_601)), renews], [until(1_800)]);
    expect(told(taken)).toEqual([[1, "reply", "set", "li_at", false], [2, "reply", "set", "li_at", false]]);
  });

  test.each([[3, "compared"], [4, "unread"]] as const)("is complete only when Chrome listed its cookies every second: %i lists in a row failed", async (failing, kept) => {
    const fails = (feed: Feed) => Effect.sync(() => void feed.replies.set("Storage.getCookies undefined", unlisted));
    const answers = (feed: Feed) => Effect.sync(() => void feed.replies.delete("Storage.getCookies undefined"));
    const taken = await inTurns([holds(), fails, ...Array.from({ length: failing - 1 }, () => waits), answers, holds(stored("late", "1"))]);
    expect([taken.receipt.closed, taken.observed?.cookies, told(taken)]).toEqual(["ended", kept, [[undefined, "unheard", "deleted", "li_at", true], [undefined, "unheard", "set", "late", false]]]);
  });

  const clearing = { method: "Network.responseReceivedExtraInfo", params: { requestId: "b", headers: { "Clear-Site-Data": '"cookies"' } }, sessionId: tab.session };
  const script = [undefined, "unheard", "deleted", "li_at", true];

  test.each([
    ["deletes the cookie, asked before the list showed the change", 200, withCookies("b", { sets: [over] }), [[1, "reply", "deleted", "li_at", false]]],
    ["deletes the cookie, asked afterwards", 260, withCookies("b", { sets: [over] }), [[1, "reply", "deleted", "li_at", false], script]],
    ["clears the website, asked before the list showed the change", 200, clearing, [[1, "reply", "deleted", "li_at", true]]],
    ["clears the website, asked afterwards", 260, clearing, [script]],
  ])("is the script's when no reply could be the cause: a reply %s", async (_, at, reply, kept) => {
    expect(told(await inTurns([holds(), waits, (feed) => feed.publish([...exchange({ id: "b", at }), reply])]))).toEqual(kept);
  });

  test("is the script's when a reply sets the same value and was asked afterwards", async () => {
    const sets = withCookies("b", { sets: [`li_at=${mixed}; Path=/`] });
    const taken = async (at: number) => told(await inTurns([holds(session), waits, (feed) => feed.publish([...exchange({ id: "b", at }), sets])], []));
    expect(await taken(200)).toEqual([[1, "reply", "set", "li_at", false]]);
    expect(await taken(260)).toEqual([[1, "reply", "set", "li_at", false], [undefined, "unheard", "set", "li_at", true]]);
  });

  test("is the script's when the redirect that deletes the cookie was asked afterwards, though its chain began before", async () => {
    const chain = [...exchange({ id: "b", at: 200, until: "sent" }), withCookies("b", { sets: [] }), ...exchange({ id: "b", at: 260, redirects: { status: 302, headers: {} } }), withCookies("b", { sets: [over] })];
    expect(told(await inTurns([holds(), waits, (feed) => feed.publish(chain)]))).toEqual([[2, "reply", "deleted", "li_at", false], script]);
  });

  test("keeps nobody waiting for more than 3 s when Chrome lists no cookies, at the start and at the end", async () => {
    const turns = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Storage.getCookies undefined", Effect.never);
        const seen: Array<string> = [];
        const recording = yield* Effect.forkChild(Effect.andThen(recordedOn(feed, {}, () => Effect.sync(() => void seen.push("started"))), Effect.sync(() => void seen.push("ended"))));
        for (const time of ["2900 millis", "150 millis", "2800 millis", "400 millis"] as const) {
          yield* TestClock.adjust(time);
          seen.push(time);
        }
        yield* Fiber.interrupt(recording);
        return seen;
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(turns).toEqual(["2900 millis", "started", "150 millis", "2800 millis", "ended", "400 millis"]);
  });

  test("is the reply that cleared the website, also for a cookie of another host there", async () => {
    const before = [session, stored("api", "1", { domain: "api.shop.example" }), stored("wide", "1", { domain: ".shop.example" })];
    const taken = await ending(before, [], [{ id: "a", url: "https://api.shop.example/items" }, { id: "b", url: "https://www.shop.example/cleared" }, clearing]);
    expect(told(taken)).toEqual([[2, "reply", "deleted", "li_at", true], [2, "reply", "deleted", "api", false], [2, "reply", "deleted", "wide", false]]);
  });

  test.each([[site, "shop.example", "https://www.elsewhere.example"], ["http://10.0.0.1", "10.0.0.1", "http://192.168.0.1"], ["http://localhost", "localhost", "http://shop.localhost"]])("is no reply of another website: on %s", async (page, domain, other) => {
    const taken = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set(`Page.getFrameTree ${tab.session}`, Effect.succeed({ frameTree: { frame: { id: tab.frame, loaderId: "first", url: page } } }));
        feed.stored.push(stored("sid", "1", { domain }));
        return yield* recordedOn(feed, {}, () => Effect.andThen(holds()(feed), feed.publish([...exchange({ id: "b", url: `${other}/cleared` }), clearing])));
      }),
    );
    expect(told(taken)).toEqual([[undefined, "unheard", "deleted", "sid", false]]);
  });

  test.each([
    ["was there before, also when it is gone at the end", true, false],
    ["joined before the recorder heard the page", false, true],
  ])("is there for a frame that %s, and not for the one of another website", async (_, isThere, isLeft) => {
    const taken = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        const childFrames = [{ frame: { id: "near", url: "about:blank" }, childFrames: [{ frame: { id: "sign in", url: "https://accounts.shop.example/" } }] }];
        let looks = 0;
        const tree = () => ({ frameTree: { frame: { id: tab.frame, loaderId: "first", url: site }, childFrames: ((looks += 1) === 1 ? isThere : isLeft) ? childFrames : [] } });
        const far = worker("f", "iframe");
        const joins = `Target.setAutoAttach ${tab.session}`;
        feed.replies.set(joins, Effect.andThen(Effect.sync(() => void feed.replies.delete(joins)), Effect.as(feed.publish([{ ...far, params: { ...far.params, waitingForDebugger: false } }]), {})));
        feed.replies.set(`Page.getFrameTree ${tab.session}`, Effect.sync(tree));
        feed.replies.set("Page.getFrameTree f", Effect.succeed({ frameTree: { frame: { id: "target of f", loaderId: "first of f", url: "https://www.elsewhere.example/" } } }));
        feed.stored.push(stored("insid", "1", { domain: "accounts.shop.example" }), stored("ad", "1", { domain: "www.elsewhere.example" }));
        return yield* recordedOn(feed, {}, () => holds()(feed));
      }),
    );
    expect(told(taken)).toEqual([[undefined, "unheard", "deleted", "insid", false]]);
  });
});

describe("a header of a request in a recording", () => {
  const sentOf = (requests: ReadonlyArray<Observation>, at = 0): unknown => Reflect.get(Object(requests[at]?.headers), "sent");

  const shown = async (headers: Readonly<Record<string, string>>, sends: ReadonlyArray<readonly [string, string]> = [], setup: Parameters<typeof recorded>[0] = {}) => {
    const { requests } = await recorded(setup, [{ id: "r", headers }, withCookies("r", { sends })]);
    return sentOf(requests);
  };

  test.each(["2.0.0", "1.12", "7", "42", "493", "true", "web", "en_US", "de-DE", "desktop", "h2", "a b"])("is shown when it is as plain as %s", async (value) => {
    expect(await shown({ "x-restli-protocol-version": value })).toEqual({ "x-restli-protocol-version": value });
  });

  test.each(["4938", "493817", "493 817", "493-817", "1234.5", "ab12cd", "2.0.0-b", "desktops", "192.168.1.20"])("is masked when it reads %s", async (value) => {
    expect(await shown({ "x-shop-version": value })).toEqual({ "x-shop-version": "[redacted:header]" });
  });

  test.each(["x-csrf-token", "x-pin", "x-pin-entry", "x-2fa", "x-mfa", "x-pw", "x-codes", "x-otp", "x-session-version", "authorization"])("is masked under the name %s, also when it is plain", async (name) => {
    expect(await shown({ [name]: "42" })).toEqual({ [name]: "[redacted:header]" });
  });

  test.each([["x-otp", "482913"], ["x-pin", "4829"], ["x-2fa", "482913"], ["X-GitHub-OTP", "482913"], ["x-access-token", "ab12cd"]])("holds no one-time code and no short token: %s", async (name, value) => {
    const { requests } = await recorded({}, [{ id: "r", headers: { [name]: value } }]);
    expect(sentOf(requests)).toEqual({ [name]: "[redacted:header]" });
    expect(JSON.stringify(requests)).not.toContain(value);
  });

  test.each([["in quotes", '"Ab3!x"', "Ab3!x"], ["with percent signs", "a%2Fb", "a/b"], ["in quotes and with percent signs", '"a%2Fb"', "a/b"], ["as it is", "Ab3!x", "Ab3!x"]])("is masked when it is the short value of a cookie that stands %s", async (_, cookie, value) => {
    const masked = { "x-shop-check": "[redacted:header]" };
    expect(await shown({ "x-shop-check": value })).toEqual({ "x-shop-check": value });
    expect(await shown({ "x-shop-check": value }, [["guard", cookie]])).toEqual(masked);
    const { requests } = await recorded({}, [{ id: "r", headers: { "x-shop-check": value } }, withCookies("r", { withheld: [["guard", cookie, "NotOnPath"]] })]);
    expect(sentOf(requests)).toEqual(masked);
  });

  test("is masked when a cookie, the typed text or a known credential has the same value, also one of another request", async () => {
    const masked = { "x-shop-version": "[redacted:header]" };
    expect(await shown({ "x-shop-version": "2.0.0" }, [["version", "2.0.0"]])).toEqual(masked);
    expect(await shown({ "x-shop-version": "42" }, [], { typed: ["42"] })).toEqual(masked);
    const { requests } = await recorded({}, [{ id: "r", headers: { "x-shop-version": "2.0.0" } }, { id: "s" }, withCookies("s", { sets: ["version=2.0.0"] })]);
    expect(sentOf(requests)).toEqual(masked);
  });

  test.each([
    ["as it is", "ajax:4938170026", "ajax:4938170026", "[cookie:JSESSIONID:raw]"],
    ["with its quotes", `"ajax:4938170026"`, `"ajax:4938170026"`, "[cookie:JSESSIONID:raw]"],
    ["without its quotes", `"ajax:4938170026"`, "ajax:4938170026", "[cookie:JSESSIONID:unquote]"],
    ["decoded", "ajax%3A4938170026%3D", "ajax:4938170026=", "[cookie:JSESSIONID:decode]"],
    ["behind a scheme", "ajax:4938170026", "Bearer ajax:4938170026", "Bearer [cookie:JSESSIONID:raw]"],
  ])("names the cookie that its value is, and how it differs from it: %s", async (_, cookie, value, kept) => {
    const headers = await shown({ "csrf-token": value, accept: "*/*" }, [["theme", "dark"], ["JSESSIONID", cookie]]);
    expect(headers).toEqual({ "csrf-token": kept, accept: "*/*" });
  });

  test.each([
    ["another value", [["JSESSIONID", "ajax:4938170027"]], "ajax:4938170026"],
    ["a part of the value", [["JSESSIONID", "ajax:4938170026"]], "ajax:4938170026;x"],
    ["its value in quotes of the header alone", [["JSESSIONID", "ajax:4938170026"]], `"ajax:4938170026"`],
    ["a short value", [["theme", "dark-1"]], "dark-1"],
    ["the same value in two cookies", [["JSESSIONID", "ajax:4938170026"], ["copy", "ajax:4938170026"]], "ajax:4938170026"],
  ] as const)("names no cookie for %s", async (_, sends, value) => {
    expect(await shown({ "csrf-token": value }, sends)).toEqual({ "csrf-token": "[redacted:header]" });
  });

  test("names a cookie only for the value that a tool sends, the first of its name", async () => {
    const sends = [["sid", "ajax:7710442938"], ["sid", "ajax:4938170026"]] as const;
    expect(await shown({ "csrf-token": "ajax:7710442938" }, sends)).toEqual({ "csrf-token": "[cookie:sid:raw]" });
    expect(await shown({ "csrf-token": "ajax:4938170026" }, sends)).toEqual({ "csrf-token": "[redacted:header]" });
  });

  test("has neither value of a cookie that changes during the action", async () => {
    const [first, second] = ["ajax:4938170026", "ajax:7710442938"];
    const { requests, cookies } = await recorded({}, [
      { id: "a", headers: { "csrf-token": first } },
      withCookies("a", { sends: [["JSESSIONID", first]] }),
      withCookies("a", { sets: [`JSESSIONID="${second}"; Path=/`] }),
      { id: "b", headers: { "csrf-token": first } },
      withCookies("b", { sends: [["JSESSIONID", second]] }),
      { id: "c", headers: { "csrf-token": second } },
      withCookies("c", { sends: [["JSESSIONID", second]] }),
    ]);
    expect([0, 1, 2].map((at) => sentOf(requests, at))).toEqual([{ "csrf-token": "[cookie:JSESSIONID:raw]" }, { "csrf-token": "[redacted:header]" }, { "csrf-token": "[cookie:JSESSIONID:raw]" }]);
    for (const value of [first, second, "4938170026", "7710442938"]) expect(JSON.stringify([requests, cookies])).not.toContain(value);
  });

  test("has no secret in the name of its cookie", async () => {
    expect(JSON.stringify(await shown({ "csrf-token": "ajax:4938170026" }, [[mixed, "ajax:4938170026"], ["sid", mixed]]))).toMatch(/\[cookie:\[redacted:known[^\]]*\]:raw\]/u);
  });
});

describe("a text that an earlier action typed", () => {
  const earlier = { typed: ["Ann", "en", "meet me at the pier", "42"], types: false };

  test("is named by the number of its action in every later recording", async () => {
    const body = JSON.stringify({ to: "Ann", text: "meet me at the pier", begun: "meet me", note: `so ${"meet me at the pier"}` });
    const { requests } = await recorded(earlier, [{ id: "r", method: "POST", url: `${site}/send?text=meet+me+at+the+pier`, headers: { "content-type": "application/json" }, sent: body, body }]);
    const kept = `{"to":"[typed:1]","text":"[typed:3]","begun":"[typed:3]","note":"so [typed:3]"}`;
    expect([String(requests[0]?.address), textOf(requests[0]?.sent), textOf(requests[0]?.received)]).toEqual([`${site}/send?text=[typed:3]`, kept, kept]);
  });

  test("stays as it is below three characters, and is named in the recording of its own action", async () => {
    const body = JSON.stringify({ lang: "en", size: "42", count: 42 });
    expect(await received(body, earlier)).toBe(body);
    expect(await received(body, { ...earlier, types: true })).toBe(`{"lang":"en","size":"[typed:4]","count":"[typed:4]"}`);
  });

  test("is named when it was typed one letter at a time", async () => {
    expect(await received(`{"said":"hello","other":"help"}`, { typed: [..."hello"], types: false })).toBe(`{"said":"[typed:1]","other":"help"}`);
  });
});

describe("a credential in a recording", () => {
  const spelled = (value: string) => [value, encodeURIComponent(value), encodeURIComponent(value).replace(/%[0-9A-F]{2}/gu, (code) => code.toLowerCase()), Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url")];

  test("is masked in each place and in each spelling", async () => {
    const value = "Ab+9/known value=1";
    for (const written of spelled(value)) {
      const addressed = written.includes("%") ? written : encodeURIComponent(written);
      const { requests } = await recorded({ holds: [value] }, [
        {
          id: "r",
          method: "POST",
          url: `${site}/a/${addressed}?q=${addressed}`,
          headers: { "content-type": "application/x-www-form-urlencoded", accept: written },
          sent: `unusual=${addressed}&ordinary=kept`,
          answered: { "content-type": "application/json", vary: written },
          body: JSON.stringify({ deep: [{ note: `it is ${written}!` }], other: "kept" }),
        },
      ]);
      const stored = JSON.stringify(requests);
      for (const spelling of spelled(value)) expect(stored).not.toContain(spelling);
      expect(textOf(requests[0]?.sent)).toBe("unusual=[redacted:known]&ordinary=kept");
      expect(stored).toContain("kept");
    }
  });

  test("that a response issues is masked there too, when a later request sends it in a header", async () => {
    const { requests } = await recorded({}, [
      { id: "issue", body: `{"handle":"tok-5521","other":"plain"}` },
      { id: "use", headers: { "x-handle": "tok-5521", accept: "*/*" }, body: "{}" },
    ]);
    expect(textOf(requests[0]?.received)).toBe(`{"handle":"[redacted:known]","other":"plain"}`);
    expect(JSON.stringify(requests)).not.toContain("tok-5521");
    expect<unknown>(requests[1]?.headers).toEqual({ sent: { "x-handle": "[redacted:header]", accept: "*/*" }, received: { "content-type": "application/json" } });
  });

  const said = JSON.stringify({ token: mixed });
  const framed = { loader: "form", frame: "child", type: "Document", method: "POST", sent: "omitted" } as const;
  const upload = { ...framed, id: "form", headers: { "Content-Type": "multipart/form-data; boundary=x" } } as const;
  const neverThere = Effect.fail(new Refused({ method: "Network.getRequestPostData", detail: "No resource with given id was found" }));
  const packed = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(`\r\n${said}\r\n`)]).toString("base64");
  test.each([
    ["the page as text", tab.session, Effect.succeed({ postData: said, base64Encoded: false }), 0],
    ["the page beside the bytes of a picture", tab.session, Effect.succeed({ postData: packed, base64Encoded: true }), 0],
    ["a frame with a process of its own", "f", Effect.succeed({ postData: said, base64Encoded: false }), 0],
    ["the page, and Chrome no longer has it", tab.session, Effect.fail(new Refused({ method: "Network.getRequestPostData", detail: "No post data available for the request" })), 1],
    ["the page, and Chrome answers with something else", tab.session, Effect.succeed({}), 1],
  ] as const)("that a response issues is masked there, when Chrome hands over the body of its use only on demand: %s", async (_, session, reply, unheard) => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("issue", JSON.stringify({ t: mixed }));
        feed.replies.set(`Network.getRequestPostData ${session}`, reply);
        return yield* recordedOn(feed, {}, () => feed.publish([worker("f", "iframe"), ...exchange({ id: "issue" }), ...exchange({ id: "use", session, method: "POST", sent: "omitted" })]));
      }),
    );
    expect([receipt.unheard, textOf(requests[0]?.received)?.replace(/:[a-z]+:\d(?=\])/u, "")]).toEqual([unheard, unheard === 0 ? `{"t":"[redacted:known]"}` : `{"t":"[value]"}`]);
    expect(JSON.stringify(requests)).not.toContain(mixed);
  });

  test.each([
    ["at once", 2],
    ["after a site that takes four seconds", 80],
  ])("that a form uses in a frame is masked, though Chrome has its body only once the next document is there: %s", async (_, refusals) => {
    const asked = { method: "Network.getRequestPostData", detail: "No resource with given id was found" };
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        const left = Array.from({ length: refusals }, () => Effect.fail(new Refused(asked)));
        feed.answer("issue", JSON.stringify({ t: mixed }));
        feed.replies.set("Network.getRequestPostData s", Effect.suspend((): Effect.Effect<object, Refused> => left.pop() ?? Effect.succeed({ postData: said, base64Encoded: false })));
        const recording = yield* Effect.forkChild(
          recordedOn(feed, {}, () => Effect.andThen(feed.publish([...exchange({ id: "issue" }), ...exchange({ id: "form", ...framed, until: "sent" })]), Effect.sleep(Duration.seconds(refusals / 16)))),
        );
        yield* TestClock.adjust("12 seconds");
        return yield* Fiber.join(recording);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(receipt.unheard).toBe(0);
    expect(JSON.stringify(requests)).not.toContain(mixed);
  });

  test("that a form uses in a frame with a process of its own is masked, when only that process has its body", async () => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("issue", JSON.stringify({ t: mixed }));
        feed.replies.set("Network.getRequestPostData s", neverThere);
        feed.replies.set("Network.getRequestPostData f", Effect.succeed({ postData: said, base64Encoded: false }));
        return yield* recordedOn(feed, {}, () => feed.publish([...exchange({ id: "issue" }), ...exchange({ id: "form", ...framed, frame: "target of f", until: "sent" }), worker("f", "iframe")]));
      }),
    );
    expect(receipt.unheard).toBe(0);
    expect(JSON.stringify(requests)).not.toContain(mixed);
  });

  const message = (opcode: number, payloadData: string) => ({ method: "Network.webSocketFrameSent", params: { requestId: "socket", response: { opcode, payloadData } }, sessionId: tab.session });
  const replaced = (of: Parameters<typeof exchange>[0]) => exchange({ ...of, until: "failed" }).filter(({ method }) => method !== "Network.responseReceived");
  const next = { id: "form", loader: "form", frame: "child", type: "Document" } as const;
  const sentOn = (status: number) => ({ redirects: { status, headers: {} } });
  test.each([
    ["a form with a file whose answer is empty", {}, exchange({ ...upload, status: 204, until: "failed" }), 1],
    ["a form with a file whose answer is a download", {}, [...exchange({ ...upload, until: "failed" }), { method: "Page.downloadWillBegin", params: { frameId: "child", guid: "g", url: `${site}/api`, suggestedFilename: "a.csv" }, sessionId: tab.session }], 1],
    ["a form with a file that another navigation replaces before its answer", {}, replaced(upload), 1],
    ["a form with a file that a 303 sends on", {}, [...exchange({ ...upload, until: "sent" }), ...exchange({ ...next, ...sentOn(303) })], 1],
    ["a form with a file that a 307 sends on and that has no answer yet", {}, [...exchange({ ...upload, until: "sent" }), ...exchange({ ...upload, ...sentOn(307), until: "sent" })], 2],
    ["a large form without a file that a 303 sends on", {}, [...exchange({ id: "form", ...framed, until: "sent" }), ...exchange({ ...next, ...sentOn(303) })], 1],
    ["a large form without a file whose answer is no document", {}, exchange({ id: "form", ...framed, until: "failed" }), 1],
    ["a request of a script with a file that a 303 sends on", {}, [...exchange({ ...upload, loader: tab.loader, until: "sent" }), ...exchange({ ...next, loader: tab.loader, ...sentOn(303) })], 1],
    ["a form that still has no answer", {}, exchange({ id: "form", ...framed, until: "sent" }), 1],
    ["another request that failed", {}, exchange({ id: "post", method: "POST", sent: "omitted", until: "failed" }), 1],
    ["a message in bytes whose content Chrome leaves out", {}, [message(2, "")], 1],
    ["an empty message in words", {}, [message(1, "")], 0],
    ["a request of the page before", { navigates: true }, [...exchange({ id: "post", method: "POST", sent: "omitted" }), navigated("l2")], 0],
    ["the form that opened this page", { navigates: true }, [...exchange({ id: "l2", ...framed, loader: "l2", frame: tab.frame, until: "sent" }), navigated("l2")], 1],
    ["a request of the page that a navigation opens", { navigates: true }, [navigated("l2"), ...exchange({ id: "post", loader: "l2", method: "POST", sent: "omitted" })], 1],
  ] as const)("a body that nobody can read counts as missed only while it may hide what this page uses: %s", async (_, setup, events, unheard) => {
    const { receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Network.getRequestPostData s", Effect.delay(neverThere, Duration.millis(20)));
        const recording = yield* Effect.forkChild(recordedOn(feed, setup, () => feed.publish(events)));
        yield* TestClock.adjust("12 seconds");
        return yield* Fiber.join(recording);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect([receipt.unheard, receipt.closed]).toEqual([unheard, unheard === 0 ? "ended" : "lost"]);
  });

  test.each([
    ["a script", { id: "post", loader: "far", method: "POST", sent: "omitted" }],
    ["a form with a file whose answer is empty", { ...upload, status: 204, until: "failed" }],
  ] as const)("the end waits for no body of a frame whose process is gone, and the body counts as missed: %s", async (_, of) => {
    const taken = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Network.getRequestPostData f", Effect.never);
        const recording = yield* Effect.forkChild(
          recordedOn(feed, {}, () => feed.publish([worker("f", "iframe"), ...exchange({ ...of, session: "f", frame: "target of f" }), { method: "Target.detachedFromTarget", params: { sessionId: "f" }, sessionId: tab.session }])),
        );
        yield* Effect.replicateEffect(TestClock.adjust("1 second"), 4, { discard: true });
        return recording.pollUnsafe();
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(taken).toMatchObject({ _tag: "Success", value: { receipt: { unheard: 2 } } });
  });

  test("that a form with a file uses is no text in the recording when Chrome hands over nothing and a 303 sends the form on", async () => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("issue", JSON.stringify({ t: mixed }));
        feed.replies.set("Network.getRequestPostData s", neverThere);
        return yield* recordedOn(feed, {}, () => feed.publish([...exchange({ id: "issue" }), ...exchange({ ...upload, until: "sent" }), ...exchange({ ...next, ...sentOn(303) })]));
      }),
    );
    expect([receipt.closed, JSON.stringify(requests).includes(mixed)]).toEqual(["lost", false]);
  });

  const line = "name,city,number\n";
  const room = searchedAtMost - said.length - 1;
  const lines = (length: number) => line.repeat(Math.ceil(length / line.length)).slice(-length);
  const picture = Buffer.concat(Array.from({ length: 2000 }, () => Buffer.from([0xff, 0, 1, 2, ...Buffer.from("plain"), 3])));
  test.each([
    ["at the start of 64 KiB", Buffer.from(`${said}\n${lines(room)}`), true],
    ["in the middle of 64 KiB", Buffer.from(`${lines(room / 2)}${said}\n${lines(room / 2)}`), true],
    ["at the end of 64 KiB", Buffer.from(`${lines(room)}\n${said}`), true],
    ["behind a picture", Buffer.concat([...Array.from({ length: 40 }, () => picture), Buffer.from(`\n${said}`)]), true],
    ["in the middle of more text", Buffer.from(`${lines(room)}${said}\n${lines(room)}`), false],
  ])("is masked everywhere when a held-back body uses it %s, and the recording keeps only names when the text is too long to search", async (_, body, isWhole) => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("issue", JSON.stringify({ t: mixed, other: "plain" }));
        feed.replies.set("Network.getRequestPostData s", Effect.succeed({ postData: body.toString("base64"), base64Encoded: true }));
        return yield* recordedOn(feed, {}, () => feed.publish([...exchange({ id: "issue" }), ...exchange({ id: "use", method: "POST", sent: "omitted" })]));
      }),
    );
    const received = textOf(requests[0]?.received)?.replace(":s:1", "");
    expect([receipt.unheard, receipt.closed, received === `{"t":"[redacted:known]","other":"plain"}`, JSON.stringify(requests).includes(mixed)]).toEqual([isWhole ? 0 : 1, isWhole ? "ended" : "lost", isWhole, false]);
  });

  const orders = [
    ["request", "headers", "refusal"],
    ["request", "refusal", "headers"],
    ["headers", "request", "refusal"],
  ] as const;
  test.each(
    orders.flatMap((order) => [
      ["a form that sent nothing", order, { loader: "form", frame: "child", type: "Document" }, { "Content-Length": "0" }, 0] as const,
      ["another request that sent nothing", order, {}, { "content-length": "0" }, 0] as const,
      ["a form that sent something", order, { loader: "form", frame: "child", type: "Document" }, { "Content-Length": "31" }, 1] as const,
      ["another request that sent something", order, {}, { "content-length": "31" }, 1] as const,
    ]),
  )("a body that Chrome refuses counts as missed only when there was one: %s, order %p", async (_, order, of, headers, unheard) => {
    const { receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const [feed, refused] = [yield* makeFeed(), yield* Deferred.make<void>()];
        const refusal = Effect.fail(new Refused({ method: "Network.getRequestPostData", detail: "No post data available for the request" }));
        feed.replies.set("Network.getRequestPostData s", Effect.andThen(Deferred.await(refused), refusal));
        const events = { headers: [{ method: "Network.requestWillBeSentExtraInfo", params: { requestId: "form", headers }, sessionId: tab.session }], request: exchange({ id: "form", method: "POST", sent: "omitted", ...of }) };
        return yield* recordedOn(feed, {}, () =>
          Effect.forEach(order, (step) => Effect.andThen(step === "refusal" ? Deferred.succeed(refused, undefined) : feed.publish(events[step]), Effect.sleep(Duration.millis(20))), { discard: true }),
        );
      }),
    );
    expect(receipt.unheard).toBe(unheard);
  });

  const issued = mixed;
  const bearer = { authorization: `Bearer ${issued}` };
  const extra = (method: string, headers: Readonly<Record<string, string>>) => ({ method: `Network.${method}ExtraInfo`, params: { requestId: "x", headers }, sessionId: tab.session });
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const socket = (name: string, params: object) => ({ method: `Network.${name}`, params: { requestId: "x", ...params }, sessionId: tab.session });
  const uses: ReadonlyArray<readonly [string, Parameters<typeof recorded>[1]]> = [
    ["in a parameter with a name of a credential", [{ id: "u", url: `${site}/me?access_token=${issued}` }]],
    ["in a field of a form", [{ id: "u", method: "POST", headers: form, sent: `csrf_token=${issued}&a=1` }]],
    ["in a field of JSON", [{ id: "u", method: "POST", headers: { "content-type": "application/json" }, sent: JSON.stringify({ deep: { refresh_token: issued } }) }]],
    ["in an address inside a header", [{ id: "u", headers: { "x-from": `${site}/me?access_token=${issued}` } }]],
    ["in a header that only the network has", [extra("requestWillBeSent", { Cookie: `sid=${issued}; theme=dark` })]],
    ["in a frame of the page", [{ id: "u", frame: "child", headers: bearer }]],
    ["in a frame with a process of its own", [worker("f", "iframe"), { id: "u", session: "f", frame: "child", headers: bearer }]],
    ["in the form of a frame", [{ id: "u", frame: "child", method: "POST", headers: form, sent: `csrf_token=${issued}` }]],
    ["in a frame of a frame", [worker("f", "iframe"), worker("g", "iframe", "f"), { id: "u", session: "g", frame: "inner", headers: bearer }]],
    ["in a worker of a worker", [worker("w"), worker("v", "worker", "w"), { id: "u", session: "v", frame: undefined, headers: bearer }]],
    ["in the address of a socket", [socket("webSocketCreated", { url: `wss://shop.example/live?access_token=${issued}` })]],
    ["in a header of a socket", [socket("webSocketWillSendHandshakeRequest", { request: { headers: { Cookie: `sid=${issued}` } } })]],
    ["as the protocol of a socket", [socket("webSocketWillSendHandshakeRequest", { request: { headers: { "Sec-WebSocket-Protocol": `graphql-ws, ${issued}` } } })]],
    ["in a message to a socket", [socket("webSocketFrameSent", { response: { opcode: 1, payloadData: JSON.stringify({ type: "hello", token: issued }) } })]],
    ["in a message of bytes to a socket", [socket("webSocketFrameSent", { response: { opcode: 2, payloadData: Buffer.from(JSON.stringify({ type: "hello", token: issued })).toString("base64") } })]],
    ["as the password of a basic scheme", [{ id: "u", headers: { authorization: `Basic ${Buffer.from(`me:${issued}`).toString("base64")}` } }]],
    ["as the user of a basic scheme", [{ id: "u", headers: { authorization: `Basic ${Buffer.from(`${issued}:x`).toString("base64")}` } }]],
    ["in the address of a download", [{ method: "Page.downloadWillBegin", params: { frameId: tab.frame, guid: "g", url: `${site}/file?access_token=${issued}`, suggestedFilename: "a.txt" }, sessionId: tab.session }]],
    ["behind a scheme in JSON", [{ id: "u", method: "POST", headers: { "content-type": "application/json" }, sent: JSON.stringify({ requests: [{ url: "/me", headers: { Authorization: `Bearer ${issued}` } }] }) }]],
    ["behind a scheme in an address", [{ id: "u", url: `${site}/me?authorization=Bearer%20${issued}` }]],
    ["as a cookie in JSON", [{ id: "u", method: "POST", headers: { "content-type": "application/json" }, sent: JSON.stringify({ cookie: `sid=${issued}; theme=dark` }) }]],
    ["as a parameter of a scheme", [{ id: "u", headers: { authorization: `Media Client="web", Token="${issued}"` } }]],
    ["in a cookie that holds JSON", [{ id: "u", headers: { Cookie: `state=${encodeURIComponent(JSON.stringify({ access: issued }))}` } }]],
    ["in the headers of a redirect", [{ id: "u", until: "sent" }, { id: "u", redirects: { status: 302, headers: { location: "/", "x-session": issued } } }]],
  ];

  test.each(uses)("that a response issues is masked there, when a request uses it %s", async (_, use) => {
    const { requests } = await recorded({}, [{ id: "issue", body: JSON.stringify({ t: issued, other: "plain" }) }, ...use]);
    expect(textOf(requests[0]?.received)?.replace(":s:1", "")).toBe(`{"t":"[redacted:known]","other":"plain"}`);
    expect(JSON.stringify(requests)).not.toContain(issued);
  });

  test("that a response issues is masked there, when a tab uses it that the page or a tab of it had opened before", async () => {
    const tabs = ["inner", "earlier"];
    const [{ requests, receipt }, followed, left] = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Target.attachToTarget earlier", Effect.delay(Effect.succeed({ sessionId: "session of earlier" }), "20 millis"));
        feed.earlier.push(opened("inner", "earlier"), opened("earlier"), opened("foreign", "other"), opened("closed"), gone("closed"));
        for (const id of tabs) feed.answer(id, JSON.stringify({ t: `${issued}${id}` }));
        const listens = (id: string) => ["Network.enable", "Target.setAutoAttach", "Page.enable"].every((name) => feed.calls.some(({ method, sessionId }) => method === name && sessionId === `session of ${id}`));
        const taken = yield* recordedOn(feed, {}, () =>
          Effect.gen(function* () {
            expect(tabs.filter(listens)).toEqual(tabs);
            yield* feed.publish([...tabs.flatMap((id) => exchange({ id })), alone("of the person")]);
            yield* feed.publish(tabs.flatMap((id) => exchange({ id: `use ${id}`, session: `session of ${id}`, headers: { authorization: `Bearer ${issued}${id}` } })));
          }),
        );
        return [taken, feed.calls.filter(({ method }) => method === "Target.attachToTarget").map(({ params }) => Reflect.get(params ?? {}, "targetId")), feed.calls.filter(({ method }) => method === "Target.detachFromTarget").map(({ params }) => Reflect.get(params ?? {}, "sessionId"))] as const;
      }),
    );
    expect(requests.map(({ received: body }) => textOf(body)?.replace(/:[a-z]+:\d(?=\])/u, ""))).toEqual(tabs.map(() => `{"t":"[redacted:known]"}`));
    expect(followed.toSorted()).toEqual([tab.target, ...tabs].toSorted());
    expect(left.toSorted()).toEqual([tab.session, "watcher", ...tabs.map((id) => `session of ${id}`)].toSorted());
    expect(receipt.unheard).toBe(0);
  });

  const nothing = Effect.never;
  const refused = Effect.fail(new Refused({ method: "Target.attachToTarget", detail: "No target with given id found" }));

  const silences: ReadonlyArray<readonly [string, number, ReadonlyArray<Event>, ReadonlyArray<readonly [string, Effect.Effect<object, Refused>]>, ReadonlyArray<Event>?]> = [
    ["the page opens a tab", 1, [windowOpened, opened("two")], []],
    ["the page asks for a tab that Chrome does not list", 1, [windowOpened], []],
    ["the page opens a tab without asking", 1, [opened("two")], []],
    ["the page opens a tab that closes at once", 1, [windowOpened, opened("two"), gone("two")], []],
    ["the page opens two tabs", 2, [windowOpened, windowOpened, opened("one"), opened("two")], []],
    ["a tab that the page opens opens another", 2, [windowOpened, opened("one"), opened("two", "one")], []],
    ["a frame opens a tab", 1, [worker("f", "iframe"), { ...windowOpened, sessionId: "f" }], []],
    ["a click with Ctrl asks for a tab", 1, [requested("newTab"), alone("two")], []],
    ["a click with Shift asks for a window", 1, [alone("two"), requested("newWindow")], []],
    ["the page does not answer at the end, and it opened a tab", 2, [windowOpened, opened("one")], [["Runtime.evaluate s", nothing]]],
    ["a tab that was open before refuses", 1, [], [["Target.attachToTarget two", refused]], [opened("two")]],
    ["a tab that was open before never answers", 1, [], [["Target.attachToTarget two", nothing]], [opened("two")]],
    ["the network of a tab that was open before is not heard", 1, [], [["Network.enable session of two", refused]], [opened("two")]],
    ["the frames of a tab that was open before are not heard", 1, [], [["Target.setAutoAttach session of two", refused]], [opened("two")]],
    ["a tab that was open before opens another", 1, [{ ...windowOpened, sessionId: "session of two" }, opened("three", "two")], [], [opened("two")]],
    ["a tab that was open before goes to another document", 1, [{ ...navigated("two2", "two"), sessionId: "session of two" }], [], [opened("two")]],
    ["a tab that was open before closes", 1, [{ method: "Target.detachedFromTarget", params: { sessionId: "session of two" } }], [], [opened("two")]],
    ["a worker refuses the last question and is still there", 1, [worker("w")], [["Runtime.evaluate w", refused]]],
    ["a worker ends by itself", 0, [worker("w"), { method: "Target.detachedFromTarget", params: { sessionId: "w" } }], []],
    ["a worker ends before anybody heard it", 1, [worker("w"), { method: "Target.detachedFromTarget", params: { sessionId: "w" } }], [["Network.enable w", nothing]]],
    ["a frame that ran when Chrome reported it stays", 1, [{ ...worker("f", "iframe"), params: { sessionId: "f", targetInfo: { type: "iframe", targetId: "f" } } }], []],
    ["a worker crashes and ends", 1, [worker("w"), { method: "Inspector.targetCrashed", params: {}, sessionId: "w" }, { method: "Target.detachedFromTarget", params: { sessionId: "w" } }], []],
    ["a worker that was never heard ends", 1, [worker("w"), { method: "Target.detachedFromTarget", params: { sessionId: "w" } }], [["Network.enable w", refused]]],
    ["a worker that ran when Chrome reported it ends", 1, [{ ...worker("w"), params: { sessionId: "w", targetInfo: { type: "worker" } } }, { method: "Target.detachedFromTarget", params: { sessionId: "w" } }], []],
    ["a frame goes before it is heard", 1, [worker("f", "iframe")], [["Network.enable f", refused]]],
    ["a worker never answers", 1, [worker("w")], [["Network.enable w", nothing]]],
    ["the workers of a worker are not heard", 1, [worker("w")], [["Target.setAutoAttach w", refused]]],
    ["the pages of a tab that was open before are not reported", 1, [], [["Page.enable session of two", refused]], [opened("two")]],
    ["a shared worker starts", 1, [shared("one")], []],
    ["a shared worker that ran before refuses", 1, [], [["Target.attachToTarget one", refused]], [shared("one")]],
    ["the network of a shared worker that ran before is not heard", 1, [], [["Network.enable session of one", refused]], [shared("one")]],
    ["a shared worker ended before the action", 0, [], [["Target.attachToTarget one", refused]], [shared("one"), gone("one")]],
    ["a tab of the person opens", 0, [alone("two")], []],
    ["a tab of the person opens for a download of the page", 0, [requested("download"), alone("two")], []],
    ["another page opens a tab", 0, [{ ...windowOpened, sessionId: "of another page" }, requested("newTab", site, "of another page"), opened("two", "other")], []],
    ["a worklet, which has no network, refuses", 0, [worker("a", "worklet")], [["Target.setAutoAttach a", refused]]],
    ["a tab closed before the action", 0, [], [["Target.attachToTarget two", refused]], [opened("two"), gone("two")]],
    ["the page opens nothing and does not answer", 1, [], [["Runtime.evaluate s", nothing]]],
    ["the page crashes and answers no more", 1, [{ method: "Inspector.targetCrashed", params: {}, sessionId: tab.session }], [["Runtime.evaluate s", nothing]]],
  ];

  test.each(silences)("may be in a tab, a frame or a worker, and one that is not heard leaves names alone in the recording: %s", async (_, unheard, events, replies, earlier = []) => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("r", `{"a":1}`);
        feed.earlier.push(...earlier);
        for (const [name, reply] of replies) feed.replies.set(name, reply);
        const recording = yield* Effect.forkChild(recordedOn(feed, {}, () => feed.publish([...exchange({ id: "r" }), ...events])));
        yield* TestClock.adjust("12 seconds");
        return yield* Fiber.join(recording);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect([receipt.unheard, receipt.closed]).toEqual([unheard, unheard === 0 ? "ended" : "lost"]);
    expect(requests.map(({ received: body }) => textOf(body))).toEqual([unheard === 0 ? `{"a":1}` : outlined]);
  });

  test.each([
    ["answers the last question", Effect.succeed({}), 0],
    ["never answers the last question", nothing, 1],
  ])("leaves names alone when a worker refuses to join others at the end and %s", async (_, last, unheard) => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("r", `{"a":1}`);
        feed.replies.set("Target.setAutoAttach w", Effect.sync(() => (feed.replies.set("Target.setAutoAttach w", refused), {})));
        feed.replies.set("Runtime.evaluate w", last);
        const recording = yield* Effect.forkChild(recordedOn(feed, {}, () => feed.publish([...exchange({ id: "r" }), worker("w")])));
        yield* TestClock.adjust("12 seconds");
        return yield* Fiber.join(recording);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect([receipt.unheard, receipt.closed, requests.map(({ received: body }) => textOf(body))]).toEqual([unheard, unheard === 0 ? "ended" : "lost", [unheard === 0 ? `{"a":1}` : outlined]]);
  });

  test("may be in a shared worker, which is masked and never stands in the recording", async () => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.earlier.push(shared("one"));
        feed.answer("issue", JSON.stringify({ t: issued }));
        return yield* recordedOn(feed, {}, () => feed.publish([...exchange({ id: "issue" }), ...exchange({ id: "u", session: "session of one", frame: undefined, headers: bearer })]));
      }),
    );
    expect([receipt.unheard, receipt.hops, requests.map(({ received: body }) => textOf(body)?.replace(":s:1", ""))]).toEqual([0, 1, [`{"t":"[redacted:known]"}`]]);
  });

  test("waits for no session a second time that was silent once", async () => {
    const took = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Runtime.evaluate s", nothing);
        feed.replies.set(`Target.setAutoAttach ${tab.session}`, Effect.suspend(() => (feed.calls.some(({ method }) => method === "Runtime.evaluate") ? nothing : Effect.succeed({}))));
        const recording = yield* Effect.forkChild(recordedOn(feed, {}, () => Effect.void));
        yield* TestClock.adjust("2100 millis");
        return recording.pollUnsafe() !== undefined;
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(took).toBe(true);
  });

  const lateNews: ReadonlyArray<readonly [string, Event, string, ReadonlyArray<Event>, number, string, number?]> = [
    ["with a tab", opened("late"), "Browser.getVersion undefined", [], 1, `{"t":"[value]"}`],
    ["with a shared worker", shared("one"), "Browser.getVersion undefined", [], 1, `{"t":"[value]"}`],
    ["with a worker that has a worker", worker("w"), "Target.setAutoAttach w", [worker("v", "worker", "w")], 1, `{"t":"[value]"}`],
    ["with a worker, and the page gets a frame after its answer", worker("w"), "Target.setAutoAttach w", [worker("f", "iframe")], 0, `{"t":"[value]"}`],
    ["with a worker, and with a frame that ran before", worker("w"), "Target.setAutoAttach w", [{ ...worker("f", "iframe"), params: { sessionId: "f", targetInfo: { type: "iframe", targetId: "f" } } }], 1, `{"t":"[value]"}`],
  ];

  test.each(lateNews)("is masked or left out when Chrome reports something new during the last answer of the page, %s", async (_, first, call, meanwhile, unheard, text, wait = 0) => {
    const { requests, receipt } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.answer("issue", JSON.stringify({ t: issued }));
        feed.replies.set("Runtime.evaluate s", Effect.as(feed.publish([first]), {}));
        feed.replies.set(call, Effect.andThen(wait === 0 ? Effect.void : Effect.sleep(wait), Effect.as(feed.publish(meanwhile), {})));
        return yield* recordedOn(feed, {}, () => feed.publish(exchange({ id: "issue" })));
      }),
    );
    expect([receipt.unheard, textOf(requests[0]?.received)?.replace(/:[a-z]+:\d(?=\])/u, "")]).toEqual([unheard, text]);
    expect(JSON.stringify(requests)).not.toContain(issued);
  });

  test("is looked for in each frame and worker, however deep", async () => {
    const asked = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        yield* recordedOn(feed, {}, () => feed.publish([worker("f", "iframe"), worker("g", "iframe", "f"), worker("w"), worker("v", "worker", "w"), worker("z", "worker", "unknown")]));
        return ["Network.enable", "Target.setAutoAttach", "Page.enable"].map((name) => feed.calls.filter(({ method, params }) => method === name && Reflect.get(params ?? {}, "waitForDebuggerOnStart") !== false).map(({ sessionId }) => sessionId).toSorted());
      }),
    );
    expect(asked).toEqual([["f", "g", tab.session, "v", "w"], ["f", "g", tab.session, "v", "w"], ["f", "g", tab.session]]);
  });

  test.each([
    ["it is heard", []],
    ["it refuses", ["Network.enable w", "Target.setAutoAttach w"]],
  ])("is looked for before a worker starts, and the worker goes on when %s", async (_, refusing) => {
    const calls = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        for (const name of refusing) feed.replies.set(name, refused);
        yield* recordedOn(feed, {}, () => feed.publish([worker("w")]));
        return feed.calls;
      }),
    );
    expect(calls.filter(({ sessionId }) => sessionId === "w").slice(0, 3).map(({ method }) => method)).toEqual(["Network.enable", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger"]);
  });

  test.each([
    ["a worker whose network is never heard", "worker", "Network.enable x"],
    ["a worker whose own workers are never heard", "worker", "Target.setAutoAttach x"],
    ["a frame whose pages are never heard", "iframe", "Page.enable x"],
    ["a worklet", "worklet", "Network.enable x"],
    ["a service worker", "service_worker", "Network.enable x"],
  ])("is no reason to keep %s from its start", async (_, type, call) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        const isLetGo = () => feed.calls.some(({ method, sessionId }) => method === "Runtime.runIfWaitingForDebugger" && sessionId === "x");
        feed.replies.set(call, nothing);
        expect(yield* recordingOn(feed, {}, () => Effect.andThen(feed.publish([worker("x", type)]), Effect.as(Effect.sleep(50), isLetGo)).pipe(Effect.map((isNow) => isNow())))).toBe(true);
      }),
    );
  });

  test("is no reason to keep a worker from its start while the page gives no last answer", async () => {
    const isLetGo = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Runtime.evaluate s", nothing);
        return yield* recordingOn(feed, {}, (recorder) =>
          Effect.gen(function* () {
            yield* Effect.forkChild(recorder.end({ startedAt: 0, listeners: [] }));
            yield* Effect.sleep(200);
            yield* feed.publish([worker("w")]);
            yield* Effect.sleep(300);
            return feed.calls.some(({ method, sessionId }) => method === "Runtime.runIfWaitingForDebugger" && sessionId === "w");
          }),
        );
      }),
    );
    expect(isLetGo).toBe(true);
  });

  test("is no reason to keep a worker from its start when Chrome reports it after the last answer", async () => {
    const calls = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Target.setAutoAttach w", Effect.as(feed.publish([worker("v", "worker", "w")]), {}));
        feed.replies.set("Runtime.evaluate s", Effect.as(feed.publish([worker("w")]), {}));
        feed.replies.set("Network.enable w", Effect.as(feed.publish([worker("a", "worklet")]), {}));
        yield* recordedOn(feed, {}, () => Effect.void);
        return feed.calls;
      }),
    );
    expect(new Set(calls.filter(({ method }) => method === "Runtime.runIfWaitingForDebugger").map(({ sessionId }) => sessionId))).toEqual(new Set(["w", "v", "a"]));
  });

  test("does not hold up the end while the page starts one worker after the other, and each worker goes on", async () => {
    const { started, isLetGo } = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        let started = 0;
        const isStopping = () => feed.calls.some(({ method, params }) => method === "Target.setAutoAttach" && Reflect.get(params ?? {}, "waitForDebuggerOnStart") === false);
        const next = Effect.suspend((): Effect.Effect<void> => {
          if (isStopping()) return Effect.void;
          const id = `w${(started += 1)}`;
          feed.replies.set(`Runtime.runIfWaitingForDebugger ${id}`, Effect.as(Effect.sleep(20).pipe(Effect.andThen(next), Effect.andThen(Effect.sleep(100))), {}));
          return feed.publish([worker(id)]);
        });
        yield* recordedOn(feed, {}, () => next);
        const letGo = new Set(feed.calls.filter(({ method }) => method === "Runtime.runIfWaitingForDebugger").map(({ sessionId }) => sessionId));
        return { started, isLetGo: Array.from({ length: started }, (_, index) => letGo.has(`w${index + 1}`)).every(Boolean) };
      }),
    );
    expect(isLetGo).toBe(true);
    expect(started).toBeGreaterThan(1);
    expect(started).toBeLessThan(50);
  });

  test.each([
    ["ends", (recorder: Recorder<never>) => recorder.end({ startedAt: 0, listeners: [] })],
    ["is given up", () => Effect.void],
  ])("stops the pause in each session, and then lets each one go on before it leaves, when the recording %s", async (_, last) => {
    const calls = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        const isStopping = (id: string) => feed.calls.some(({ method, params, sessionId }) => method === "Target.setAutoAttach" && sessionId === id && Reflect.get(params ?? {}, "waitForDebuggerOnStart") === false);
        feed.replies.set(
          "Runtime.evaluate w",
          Effect.suspend(() => (isStopping("w") ? Effect.as(feed.publish([worker("v", "worker", "w")]), {}) : Effect.succeed({}))),
        );
        yield* recordingOn(feed, {}, (recorder) =>
          Effect.gen(function* () {
            yield* feed.publish([worker("w")]);
            while (!feed.calls.some(({ method }) => method === "Runtime.runIfWaitingForDebugger")) yield* Effect.sleep(1);
            yield* last(recorder);
          }),
        );
        return feed.calls;
      }),
    );
    const steps = calls.flatMap(({ method, params, sessionId }) => {
      if (method === "Runtime.runIfWaitingForDebugger") return [`${sessionId} goes on`];
      if (method !== "Target.setAutoAttach") return [];
      return [`${sessionId} ${Reflect.get(params ?? {}, "autoAttach") === false ? "is left" : Reflect.get(params ?? {}, "waitForDebuggerOnStart") === true ? "pauses" : "pauses no more"}`];
    });
    const left = steps.indexOf("s is left");
    expect(steps.slice(0, 5).toSorted()).toEqual(["s pauses", "s pauses no more", "w goes on", "w pauses", "w pauses no more"]);
    expect(new Set(steps.slice(5, left))).toEqual(new Set(["v goes on"]));
    expect(steps.slice(left)).toEqual(["s is left"]);
  });

  const words: ReadonlyArray<readonly [string, string]> = [
    ["x-apollo-operation-name", "GetProducts"],
    ["x-app", "dashboard"],
    ["x-api-version", "2024-10-01"],
    ["x-client", "web-client/1.24.3 v2"],
    ["Cookie", "last=products; consent=accepted; zone=Europe%2FBerlin"],
  ];

  test.each(words)("is no word, date or version of a header: %s: %s", async (name, value) => {
    const body = JSON.stringify({ seen: decodeURIComponent(value).split(/[;=]\s*/u), query: `query ${value} { id }` });
    const { requests } = await recorded({}, [{ id: "r", url: `${site}/${value}`, headers: { [name]: value }, body }, { id: "s", body: "{}", answered: { "content-type": "application/json", "set-cookie": "view=recommendations; Path=/", "x-template": "product-recommendations" } }, { id: "t", url: `${site}/product-recommendations` }]);
    expect([String(requests[0]?.address), textOf(requests[0]?.received), String(requests[2]?.address)]).toEqual([`${site}/${value}`, body, `${site}/product-recommendations`]);
  });

  test.each([
    ["x-handle", "tok-5521"],
    ["x-handle", "kqjwhexzplmoknij"],
    ["x-handle", "QzRtYuIoPlKj"],
    ["x-handle", "AB12-CD34-EF56"],
    ["x-handle", "1234-5678-9012-3456"],
    ["x-handle", "12345678"],
    ["x-session", "dashboard"],
    ["x-auth", "Bearer dashboard"],
    ["x-pin", "2468-1357"],
    ["x-passphrase", "correct_horse battery_staple"],
    ["Cookie", "sid=dashboard"],
    ["Cookie", "seen=Zx81kQ7m"],
  ])("is each other value of a header, and each value under a name of a credential: %s: %s", async (name, value) => {
    const { requests } = await recorded({}, [{ id: "r", headers: { [name]: value }, body: JSON.stringify({ echo: value.replace(/^(?:\w+=|Bearer )/u, "") }) }]);
    expect(textOf(requests[0]?.received)).toBe(`{"echo":"[redacted:known]"}`);
  });

  test("with signs of its own is masked where another request sends it with other escapes", async () => {
    const password = "P@ss/w0rd!x";
    const { requests } = await recorded({}, [{ id: "r", answered: { "content-type": "text/html" }, body: `<script>a = {"password":"P@ss\\/w0rd!x",b:1}</script><script>b = {}</script>` }, { id: "s", method: "POST", headers: { "content-type": "application/json" }, sent: JSON.stringify({ t: password }) }]);
    expect(textOf(requests[1]?.sent)).toBe(`{"t":"[redacted:known:s:1]"}`);
  });

  test.each([
    ["a script", `<script>window.state = {"csrfToken":"${slashed.replaceAll("/", "\\/")}"};</script><script>x = {}</script>`],
    ["a field", `<input name="csrf_token" value="${slashed.replaceAll("+", "&#x2B;").replaceAll("/", "&#x2F;")}">`],
  ])("that a page has with escapes in %s is masked where a request sends it without", async (_, body) => {
    const { requests } = await recorded({}, [{ id: "r", answered: { "content-type": "text/html" }, body }, { id: "s", method: "POST", url: `${site}/me?t=${encodeURIComponent(slashed)}`, headers: { "content-type": "application/json" }, sent: JSON.stringify({ t: slashed }) }]);
    expect([String(requests[1]?.address), textOf(requests[1]?.sent)]).toEqual([`${site}/me?t=[redacted:known:s:1]`, `{"t":"[redacted:known:s:1]"}`]);
  });

  test("stays out of the receipt and of each request when a deletion comes while the recording ends", async () => {
    const stored = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const feed = yield* makeFeed();
          const deleted = yield* Deferred.make<void>();
          const requests: Array<Observation> = [];
          const recorder = yield* record<never>({
            generation: feed.generation,
            target: tab.target,
            navigates: false,
            typed: [],
            required: [],
            custodians: Effect.succeed([]),
            marks: makeMarks("s"),
            sink: { request: (request) => Effect.sync(() => void requests.push(request)), cookie: () => Effect.void, message: () => Effect.void, observed: () => Effect.void, stopped: Deferred.await(deleted) },
          });
          feed.answer("issue", JSON.stringify({ t: issued, rows: Array.from({ length: 2000 }, (_, index) => ({ name: `row ${index}` })) }));
          yield* feed.publish([...exchange({ id: "issue" }), ...exchange({ id: "u", url: `${site}/v/${issued}/x`, headers: bearer, until: "sent" })]);
          yield* Effect.sleep(20);
          const receipt = yield* recorder.end({
            startedAt: 0,
            get listeners() {
              Effect.runSync(Deferred.succeed(deleted, undefined));
              return [];
            },
          });
          return [requests, receipt] as const;
        }),
      ),
    );
    expect(stored[0].map(({ address }) => address)).toEqual([null, null]);
    expect(JSON.stringify(stored)).not.toContain(issued);
  });

  test("takes no room for the pictures that the next document has in itself", async () => {
    const pictures = Array.from({ length: 12 }, (_, index) => ({ id: `${index}`, loader: "l2", url: `data:image/png;base64,${"A".repeat(mebibyte)}`, until: "sent" }) as const);
    const { requests } = await recorded({ navigates: true }, [navigated("l2"), { id: "r", loader: "l2", body: `{"a":1}` }, ...pictures]);
    expect(requests.map(({ address, received: body }) => [String(address), textOf(body)])).toEqual([[`${site}/api`, `{"a":1}`]]);
  });

  test("is looked for in a time that grows with the size alone", async () => {
    const values = Array.from({ length: 16_000 }, (_, index) => ({ token: `samestart-${"k".repeat(20)}${index}` }));
    const before = process.cpuUsage();
    const { requests } = await recorded({}, [{ id: "r", body: JSON.stringify(values) }, { id: "s", method: "POST", url: `${site}/p?${"a".repeat(65_536)}.`, headers: form, sent: `${"a".repeat(131_072)}.` }]);
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1000).toBeLessThan(10_000);
    expect(states(requests)).toEqual([["absent", "complete"], ["complete", "unavailable"]]);
  });

  test("that a response names is masked where a request sends it under another name", async () => {
    const { requests } = await recorded({}, [{ id: "issue", body: JSON.stringify({ access_token: issued }) }, { id: "use", url: `${site}/me?t=${issued}` }]);
    expect(String(requests[1]?.address)).toBe(`${site}/me?t=[redacted:known:s:1]`);
  });

  test("is no address of the site in a header, and the site keeps its addresses", async () => {
    const { requests } = await recorded({}, [{ id: "r", url: `${site}/shops/a1b2c3d4e5/orders?page=2`, headers: { "hx-current-url": `${site}/`, "next-url": "/shops/a1b2c3d4e5" }, answered: { "content-type": "application/json", "x-matched-path": "/shops/a1b2c3d4e5/orders" }, body: `{"next":"/shops/a1b2c3d4e5/orders"}` }]);
    expect([String(requests[0]?.address), textOf(requests[0]?.received)]).toEqual([`${site}/shops/[value:s:1]/orders?page=2`, `{"next":"/shops/[value:s:1]/orders"}`]);
  });

  test("of a cookie from 8 characters on is masked, also when only a request has it", async () => {
    const { requests } = await recorded({}, [{ id: "r", headers: { Cookie: "sid=ab12cd34ef56; theme=dark" }, body: `{"sid":"ab12cd34ef56","theme":"dark"}` }]);
    expect(textOf(requests[0]?.received)).toBe(`{"sid":"[redacted:known]","theme":"dark"}`);
  });

  test("leaves method and status alone when there are too many to compare", async () => {
    const large = Array.from({ length: 9 }, (_, index) => ({ id: `${index}`, frame: "child", headers: { "x-handle": `${index}${"k".repeat(mebibyte)}` } }));
    const { requests } = await recorded({}, [{ id: "r", body: `{"a":1}` }, ...large]);
    expect(requests.map(({ address, received: { state } }) => [address, state])).toEqual([[null, "unavailable"]]);
  });

  test("leaves method and status alone when a cookie has more levels of encoding than are read", async () => {
    const deep = Array.from({ length: 8 }).reduce<string>((text) => encodeURIComponent(text), "a b");
    const { requests } = await recorded({}, [{ id: "r", headers: { Cookie: `state=${deep}` }, body: `{"a":1}` }]);
    expect(requests.map(({ address, received: { state } }) => [address, state])).toEqual([[null, "unavailable"]]);
  });

  test("leaves method and status alone from the request on where the comparison stops", async () => {
    let calls = 0;
    const failing = { id: "accounts", find: (text: string) => (text.includes("stop") || calls > 0 ? Effect.andThen(Effect.sync(() => (calls += 1)), Effect.fail(new CustodianUnavailable({ custodian: "accounts" }))) : Effect.succeed([])) };
    const { requests } = await recorded({ custodians: Effect.succeed([failing]) }, [{ id: "a", body: `{"a":1}` }, { id: "b", body: `{"a":"stop"}` }, { id: "c", body: `{"a":1}` }]);
    expect(requests.map(({ address, status, received: { state } }) => [address === null, status, state])).toEqual([[false, 200, "complete"], [true, 200, "unavailable"], [true, 200, "unavailable"]]);
  });

  test("is looked for also in a request that has no room left, and too much of it leaves method and status alone", async () => {
    const issue = { id: "issue", body: JSON.stringify({ t: issued }) };
    const crowded = Array.from({ length: 7 }, (_, index) => ({ id: `${index}`, url: `${site}/${"x".repeat(mebibyte)}`, until: "sent" }) as const);
    const filled = await recorded({}, [issue, ...crowded, { id: "u", url: `${site}/me?access_token=${issued}&fill=${"x".repeat(mebibyte)}` }]);
    expect([filled.requests.length, textOf(filled.requests[0]?.received)]).toEqual([8, `{"t":"[redacted:known:s:1]"}`]);
    const bodies = Array.from({ length: 16 }, (_, index) => ({ id: `${index}`, method: "POST", sent: "x".repeat(2 * mebibyte), until: "sent" }) as const);
    const sent = await recorded({}, [issue, ...bodies, { id: "u", method: "POST", headers: form, sent: `csrf_token=${issued}&fill=${"x".repeat(2 * mebibyte)}` }]);
    expect([sent.requests.at(-1)?.sent.state, textOf(sent.requests[0]?.received)]).toEqual(["overLimit", `{"t":"[redacted:known:s:1]"}`]);
  });

  test("leaves method and status alone where the comparison breaks in an address", async () => {
    const breaking = { id: "accounts", find: (text: string) => (text.includes("break") ? Effect.die(new Error("broken")) : Effect.succeed([])) };
    const { requests } = await recorded({ custodians: Effect.succeed([breaking]) }, [{ id: "a", url: `${site}/break` }, { id: "b", body: `{"a":1}` }]);
    expect(requests.map(({ address, received: { state } }) => [address === null, state])).toEqual([[true, "unavailable"], [false, "complete"]]);
  });

  test("takes one body out when its comparison breaks, and the next one stays", async () => {
    const breaking = { id: "accounts", find: (text: string) => (text.includes("break") ? Effect.die(new Error("broken")) : Effect.succeed([])) };
    const { requests } = await recorded({ custodians: Effect.succeed([breaking]) }, [{ id: "a", body: `{"a":"break"}` }, { id: "b", body: `{"a":1}` }]);
    expect(states(requests)).toEqual([["absent", "invalid"], ["absent", "complete"]]);
  });

  test("of a cookie is masked where the page repeats it", async () => {
    const { requests } = await recorded({}, [
      { id: "r", answered: { "content-type": "application/json" }, body: `{"echo":"c00kie-value-1"}` },
      { method: "Network.responseReceivedExtraInfo", params: { requestId: "r", headers: { "set-cookie": "sid=c00kie-value-1; Path=/" } }, sessionId: tab.session },
    ]);
    expect(textOf(requests[0]?.received)).toBe(`{"echo":"[redacted:known]"}`);
  });

  test("in a header of an answer goes unless the header is known to hold none, and is masked where the page repeats it", async () => {
    const known = { "content-type": "application/json", "retry-after": "5" };
    const others = { "x-site-handle": "h4ndle-of-the-visit", "x-auth": "Bearer t0ken-22", "x-session-name": "dashboard", "x-frame-options": "sameorigin", "x-home": site, "access-control-allow-origin": site };
    const { requests } = await recorded({}, [{ id: "r", answered: { ...known, ...others }, body: JSON.stringify({ echo: ["h4ndle-of-the-visit", "t0ken-22", "dashboard"], home: site, frame: "sameorigin" }) }]);
    expect<unknown>(requests[0]?.headers).toEqual({ sent: {}, received: { ...known, ...Object.fromEntries(Object.keys(others).map((name) => [name, "[redacted:header]"])) } });
    expect(textOf(requests[0]?.received)).toBe(JSON.stringify({ echo: ["[redacted:known]", "[redacted:known]", "[redacted:known]"], home: site, frame: "sameorigin" }));
  });

  test("that is a number is masked as a number, and the number beside it keeps its digits", async () => {
    expect(await received(`{"echo":90071992547409931,"id":12345678901234567890}`, { holds: ["90071992547409931"] })).toBe(`{"echo":"[redacted:known]","id":12345678901234567890}`);
  });

  test("leaves a short header value of the site and each header of the browser out of the comparison", async () => {
    const body = `{"build":"a1b2c3d","cell":"a1b2c3d","count":1,"list":[1,"1"],"home":"${site}/start","from":"Mozilla/5.0 (X11; Linux x86_64)"}`;
    const { requests } = await recorded({}, [{ id: "r", headers: { "x-version": "1", "x-build": "a1b2c3d", referer: `${site}/start`, "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)" }, answered: { "content-type": "application/json", "x-cell": "a1b2c3d" }, body }]);
    expect(textOf(requests[0]?.received)).toBe(body);
  });

  test("is not cut in two at the bound", async () => {
    const value = "k".repeat(40);
    const text = await received(`${"x".repeat(mebibyte - 20)}${value}`, { holds: [value] }, "text/plain");
    expect(text?.includes("kk")).toBe(false);
  });

  test("leaves method and status alone when the comparison is not possible", async () => {
    const { requests, receipt } = await recorded({ required: ["accounts", "missing"] }, [{ id: "r", method: "POST", url: `${site}/private/name`, headers: { accept: "a/b" }, sent: "[{},{}]", body: `{"a":1}` }]);
    expect(requests as ReadonlyArray<unknown>).toEqual([{ reference: 1, at: 1, until: 1, kind: "Fetch", evidence: "batch", method: "POST", address: null, status: 200, headers: null, sent: { state: "unavailable" }, received: { state: "unavailable" } }]);
    expect(JSON.stringify(receipt)).not.toContain("private");
  });
});

test("two bodies of one length with one redacted form leave the same capture, without a length or a digest", async () => {
  const [one, two] = await Promise.all(
    ["alpha-credential", "omega-credential"].map((value) => recorded({ holds: [value] }, [{ id: "r", answered: { "content-type": "application/json", etag: `"${value.length}-${value.slice(0, 2)}"`, "content-length": "32" }, body: JSON.stringify({ value }) }])),
  );
  expect(one).toEqual(two as NonNullable<typeof two>);
  expect(JSON.stringify(one)).not.toContain("32");
});

describe("text that the person types", () => {
  const digits = [..."482913"];
  const multipart = `${digits.map((digit, at) => `--x\r\nContent-Disposition: form-data; name="d${at}"\r\n\r\n${digit}\r\n`).join("")}--x--\r\n`;
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const json = { "content-type": "application/json" };

  const sends = async (sent: string, headers: Readonly<Record<string, string>>, typed: ReadonlyArray<string>, url = `${site}/check`) => {
    const { requests } = await recorded({ typed, types: false }, [{ id: "r", method: "POST", url, headers, sent, body: "{}" }]);
    return [String(requests[0]?.address), textOf(requests[0]?.sent)] as const;
  };

  test.each([
    ["a list", JSON.stringify({ otp: digits, kind: "sms" }), json],
    ["a list of numbers", JSON.stringify({ otp: digits.map(Number) }), json],
    ["fields of an object", JSON.stringify(Object.fromEntries(digits.map((digit, at) => [`d${at}`, digit]))), json],
    ["a list of objects", JSON.stringify(digits.map((digit, at) => ({ place: `p${at}`, digit }))), json],
    ["a list in a text of a body", JSON.stringify({ body: JSON.stringify({ otp: digits }) }), json],
    ["a form", digits.map((digit, at) => `d${at}=${digit}`).join("&"), form],
    ["a form with brackets", digits.map((digit, at) => `otp%5B${at}%5D=${digit}`).join("&"), form],
    ["a list in a form", `digits=${encodeURIComponent(JSON.stringify(digits))}`, form],
    ["a form with files", multipart, { "content-type": "multipart/form-data; boundary=x" }],
  ])("with one character per field is masked where %s carries it", async (_, sent, headers) => {
    const shown = [await sends(sent, headers, digits), await sends(sent, headers, digits.slice(0, 5)), await sends(sent, headers, ["2", "other", ...digits])].map(([, text]) => text);
    expect(shown.map((text) => (text?.match(/\[typed(?::\d)?\]/gu) ?? []).length)).toEqual([6, 5, 6]);
    expect((await sends(sent, headers, digits.slice(0, 3)))[1]).not.toContain("[typed");
    expect((await sends(sent, headers, digits.toReversed()))[1]).not.toContain("[typed");
    expect((await sends(sent, headers, [...digits.slice(0, 3), "other", ...digits.slice(3)]))[1]).not.toContain("[typed");
  });

  test("with one character per field is masked where a body carries a part of the row", async () => {
    expect((await sends(JSON.stringify({ begun: digits.slice(0, 5), rest: digits.slice(1) }), json, digits))[1]?.match(/\[typed(?::\d)?\]/gu)).toHaveLength(10);
  });

  test("with one character per field is masked in an address, and other fields of one character stay", async () => {
    const [address, text] = await sends(JSON.stringify({ rating: ["4", "8", "1", "3"], page: 2 }), json, digits, `${site}/check?${digits.map((digit, at) => `d${at}=${digit}`).join("&")}&page=2`);
    expect(address.match(/\[typed:\d\]/gu)).toHaveLength(6);
    expect(address).toEndWith("&page=2");
    expect(text).toBe(JSON.stringify({ rating: ["4", "8", "1", "3"], page: 2 }));
  });

  const typed = "hello wor";
  const beginnings = Array.from({ length: typed.length }, (_, index) => typed.slice(0, index + 1));

  test("while a field asks after each key is in none of the four places", async () => {
    const { requests } = await recorded(
      { typed: [typed] },
      beginnings.flatMap((text, index) => [
        { id: `q${index}`, url: `${site}/find?lang=en&q=${encodeURIComponent(text)}`, body: JSON.stringify({ asked: text, hits: ["other"] }) },
        { id: `p${index}`, url: `${site}/find/${encodeURIComponent(text)}/all`, body: "{}" },
        { id: `j${index}`, method: "POST", headers: { "content-type": "application/json" }, sent: JSON.stringify({ variables: JSON.stringify({ text }) }), body: "{}" },
        { id: `f${index}`, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent: `lang=en&q=${text.replaceAll(" ", "+")}`, body: "{}" },
      ]),
    );
    const stored = JSON.stringify(requests);
    for (const text of beginnings.filter(({ length }) => length >= 3)) for (const written of [text, encodeURIComponent(text), text.replaceAll(" ", "+")]) expect(stored).not.toContain(written);
    const last = requests.slice(-4);
    expect(last.map(({ address, sent }) => [String(address), textOf(sent)])).toEqual([
      [`${site}/find?lang=en&q=[typed:1]`, undefined],
      [`${site}/find/[typed:1]/all`, undefined],
      [`${site}/api`, `{"variables":"{\\"text\\":\\"[typed:1]\\"}"}`],
      [`${site}/api`, "lang=en&q=[typed:1]"],
    ]);
    expect(textOf(last[0]?.received)).toBe(`{"asked":"[typed:1]","hits":["other"]}`);
  });

  test("is in no address of a header and in no part after the #", async () => {
    const answered = {
      location: `${site}/find?q=hello+wor#q=hello%20wor`,
      link: `<${site}/find?q=hello+wor&page=2>; rel="next", <${site}/hello%20wor>; rel="prev"`,
      refresh: `5; url=${site}/find?q=hello+wor`,
    };
    const { requests } = await recorded({ typed: [typed] }, [{ id: "r", answered }, { id: "s", answered: { link: "/find?q=hello+wor", refresh: "5" } }, { id: "t", answered: { location: "find?q=hello+wor#!/find/hello%20wor?q=hello+wor" } }]);
    expect<unknown>(requests.map(({ headers }) => headers)).toEqual([
      { sent: {}, received: { location: `${site}/find?q=[typed:1]#q=[typed:1]`, link: `<${site}/find?q=[typed:1]&page=2>; rel="next", <${site}/[typed:1]>; rel="prev"`, refresh: `5; url=${site}/find?q=[typed:1]` } },
      { sent: {}, received: { link: "/find?q=[typed:1]", refresh: "5" } },
      { sent: {}, received: { location: "find?q=[typed:1]#!/find/[typed:1]?q=[typed:1]" } },
    ]);
  });

  test("is looked for in addresses inside addresses only so deep, and an address that goes deeper goes", async () => {
    const nested = (levels: number) => Array.from({ length: levels }).reduce<string>((address) => `${site}/find?next=${encodeURIComponent(address)}`, `${site}/find?q=hello+wor`);
    const { requests } = await recorded({ typed: [typed] }, [{ id: "r", url: nested(1), answered: { "content-type": "application/json", location: nested(7) }, body: JSON.stringify({ to: nested(1), deep: nested(7), deeper: `hello&${"amp;".repeat(7)}#32;wor`, flat: "/#".repeat(20_000) }) }]);
    const kept = `${site}/find?next=${encodeURIComponent(`${site}/find?q=`)}[typed:1]`;
    expect(String(requests[0]?.address)).toBe(kept);
    expect(JSON.parse(textOf(requests[0]?.received) ?? "")).toEqual({ to: kept, deep: "[redacted:shape]", deeper: "[typed]", flat: "/#".repeat(20_000) });
    expect<unknown>(requests[0]?.headers).toEqual({ sent: {}, received: { "content-type": "application/json", location: "[redacted:shape]" } });
  });

  const events = "text/event-stream";
  const lines = "application/x-ndjson";
  const page = "text/html; charset=utf-8";
  const written: ReadonlyArray<readonly [string, string, string, string]> = [
    ["an event stream", events, `event: hit\ndata: {"asked":"hello wor","n":1}\n\ndata: hello wor\n\n`, `event: hit\ndata: {"asked":"[typed:1]","n":1}\n\ndata: [typed:1]\n\n`],
    ["lines of JSON", lines, `{"asked":"hello"}\n{"n":1,"asked":"hello wor"}\n`, `{"asked":"[typed:1]"}\n{"n":1,"asked":"[typed:1]"}\n`],
    ["JSON behind a guard", "application/json", `)]}'\n{"asked":"hello wor"}`, `)]}'\n{"asked":"[typed:1]"}`],
    ["a form that is sent as text", "text/plain;charset=UTF-8", "lang=en&q=hello%20wor", "lang=en&q=[typed:1]"],
    ["an attribute, a link and the text of a page", page, `<input value="hello wor"><a href="/find?q=hello+wor&amp;page=2">next</a><b> hello wor </b><i>so hello wor</i><u>hello world</u>`, `<input value="[typed:1]"><a href="/find?q=[typed:1]&amp;page=2">next</a><b> [typed:1] </b><i>so hello wor</i><u>hello world</u>`],
    ["a script of a page", page, `<script>window.state = {"asked":"hello wor","inner":"{\\"asked\\":\\"hello wor\\"}"}</script>`, `<script>window.state = {"asked":"[typed:1]","inner":"{\\"asked\\":\\"[typed:1]\\"}"}</script>`],
  ];

  test.each([
    ["Next.js", "self.__next_f.push([1,", "])"],
    ["React Router", "window.__reactRouterContext.streamController.enqueue(", ")"],
  ])("is not in two scripts of %s that split it, and neither is a value or a password", async (_, opening, closing) => {
    const next = (...parts: ReadonlyArray<string>) => parts.map((part) => `<script>${opening}${JSON.stringify(part)}${closing}</script>`).join("<b>x</b>");
    const whole = `1:{"id":"${mixed}","password":"hunter2","asked":"${typed}"}`;
    const [first, second, third] = [whole.indexOf(mixed) + 7, whole.indexOf("hunter2") - 1, whole.indexOf(typed) + 4];
    expect(await received(next(whole.slice(0, first), whole.slice(first, second), whole.slice(second, third), whole.slice(third)), { typed: [typed] }, page)).toBe(next(`1:{"id":"[value:s:2]","password":"[redacted:known:s:1]","asked":"[typed:1]"}`, "", "", ""));
  });

  test.each(written)("is not in %s", async (_, type, body, kept) => {
    expect(await received(body, { typed: [typed] }, type)).toBe(kept);
  });

  const unread: ReadonlyArray<readonly [string, string, string]> = [
    ["an event stream with a broken event", events, `data: {"asked":"hello wor"}\n\ndata: {"asked":\n\n`],
    ["an event stream with a line without a field", events, `data: 1\n\nhello wor\n\n`],
    ["lines of JSON with a broken line", lines, `{"asked":"hello wor"}\n{"asked":\n`],
    ["a sequence of JSON with a broken text", "application/json-seq", `\u001e{"asked":"hello wor"}\n\u001e{"asked":\n`],
    ["text that begins like JSON", "text/plain", `{"asked":"hello wor"`],
    ["a form with a line break", "application/x-www-form-urlencoded", "a=1\nq=hello wor"],
    ["a text with more levels of encoding than are read", "text/plain", `next hello&${"amp;".repeat(7)}#32;wor`],
  ];

  test.each(unread)("takes the whole body out when it is not read to its end: %s", async (_, type, body) => {
    const { requests } = await recorded({ typed: [typed] }, [{ id: "r", method: "POST", headers: { "content-type": type }, sent: body, answered: { "content-type": type }, body }]);
    expect(states(requests)).toEqual([["invalid", "invalid"]]);
  });

  test("goes with its line breaks, in the way a form sends them and in the way the page has them", async () => {
    const lined = "Dear Ann,\nthe code is 4711";
    const { requests } = await recorded({ typed: [lined] }, [
      { id: "r", method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent: "to=ann&note=Dear+Ann%2C%0D%0Athe+code+is+4711%2C+love", body: JSON.stringify({ note: "Dear Ann,\r\nthe code is 4711", start: "Dear Ann,\r\nthe" }) },
    ]);
    expect([textOf(requests[0]?.sent), textOf(requests[0]?.received)]).toEqual(["to=ann&note=[typed:1]%2C+love", `{"note":"[typed:1]","start":"[typed:1]"}`]);
  });

  test.each([
    ["c++ help", "c++%20help"],
    ["50% off", "50%%20off"],
    ["salt & pepper", "salt%20&%20pepper"],
    ["AC/DC live", "AC/DC%20live"],
  ])("goes when the site does not encode it: %s", async (text, query) => {
    const { requests } = await recorded({ typed: [text] }, [{ id: "r", url: `${site}/find?lang=en&q=${query}&page=2` }, { id: "s", url: `${site}/find/${query}` }]);
    expect(requests.map(({ address }) => String(address))).toEqual([`${site}/find?lang=en&q=[typed:1]&page=2`, `${site}/find/[typed:1]`]);
  });

  test("goes as a whole value also with one or two characters, and a part of it that short stays", async () => {
    const { requests } = await recorded({ typed: ["xyz", "ab"] }, [{ id: "r", method: "POST", url: `${site}/find/ab?q=ab&r=xy`, headers: { "content-type": "application/x-www-form-urlencoded" }, sent: "q=ab&r=a", body: `{"asked":"ab","part":"xy"}` }]);
    expect([String(requests[0]?.address), textOf(requests[0]?.sent), textOf(requests[0]?.received)]).toEqual([`${site}/find/[typed:2]?q=[typed:2]&r=xy`, "q=[typed:2]&r=a", `{"asked":"[typed:2]","part":"xy"}`]);
  });

  test("goes as a number, also as its beginning and in JSON inside a text", async () => {
    const body = { whole: 4711, begun: 471, other: 4712, inner: JSON.stringify({ whole: 4711, other: 11 }), short: 42 };
    expect(JSON.parse((await received(JSON.stringify(body), { typed: ["4711", "42"] })) ?? "")).toEqual({ whole: "[typed:1]", begun: "[typed:1]", other: 4712, inner: `{"whole":"[typed:1]","other":11}`, short: "[typed:2]" });
  });

  test("is looked for beside a backslash and a capital letter", async () => {
    const { requests } = await recorded({ typed: [typed] }, [{ id: "r", url: `${site}/find?in=C:\\Files\\New\\Users&q=hello%20wor`, body: `{"in":"C:\\\\Files\\\\Users","q":"hello wor"}` }]);
    expect([String(requests[0]?.address), textOf(requests[0]?.received)]).toEqual([`${site}/find?in=C:\\Files\\New\\Users&q=[typed:1]`, `{"in":"C:\\\\Files\\\\Users","q":"[typed:1]"}`]);
  });

  test.each([
    ["the one that a page puts between two spaces", "text/plain", "Dear Ann.\u00a0 See you at nine"],
    ["one where the page shows two as one", "text/plain", "Dear Ann. See you at nine"],
    ["its entity", "text/html", "<p>Dear Ann.&nbsp; See you at nine</p>"],
    ["its spelling in an address", "application/x-www-form-urlencoded", "note=Dear+Ann.%C2%A0+See+you+at+nine"],
    ["its escape in JSON", "application/json", `{"note":"Dear Ann.\\u00a0 See you at nine"}`],
  ])("counts each kind of space as a space: %s", async (_, type, body) => {
    const { requests } = await recorded({ typed: ["Dear Ann.  See you at nine"] }, [{ id: "r", method: "POST", headers: { "content-type": type }, sent: body }]);
    expect(textOf(requests[0]?.sent)).toContain("[typed:1]");
    expect(textOf(requests[0]?.sent)).not.toMatch(/Ann|nine/u);
  });

  test("with two spaces typed one after the other is found where the page shows one", async () => {
    expect(await received(`{"note":"Dear Ann. See you at nine","begun":"Dear Ann. See"}`, { typed: [..."Dear Ann.  See you at nine"] })).toBe(`{"note":"[typed:1]","begun":"[typed:1]"}`);
  });

  test("is looked for after a body of backslashes in a time that grows with the size alone", async () => {
    expect((await recorded({ typed: ["hello"] }, [{ id: "r", body: `x${"\\".repeat(200_000)}`, answered: { "content-type": "text/plain" } }])).requests[0]?.received.state).toBe("invalid");
  });

  test("of many lines is looked for in a time that grows with the size alone", async () => {
    const lines = Array.from({ length: 20_000 }, (_, index) => `line ${index} of a long letter`);
    const body = JSON.stringify(Array.from({ length: 8000 }, (_, index) => ({ id: index, note: `line of ${index}`, asked: lines[index] })));
    expect(await received(body, { typed: [lines.join("\n")] })).toBe(JSON.stringify(Array.from({ length: 8000 }, (_, index) => ({ id: index, note: `line of ${index}`, asked: "[typed:1]" }))));
  });

  test("goes out of a longer text from 16 characters on", async () => {
    const long = "a rather long line";
    expect(await received(JSON.stringify({ a: `You asked: ${long}.`, b: "You asked: short" }), { typed: [long, "short"] })).toBe(`{"a":"You asked: [typed:1].","b":"You asked: short"}`);
  });

  const three = "see you at nine\nbring the red folder\nand tell nobody";

  test.each([
    ["elements", "text/html", `<div>${three.replaceAll("\n", "</div><div>")}</div>`, "<div>[typed:1]</div><div>[typed:1]</div><div>[typed:1]</div>"],
    ["line breaks of a page", "text/html", `<p>${three.replaceAll("\n", "<br>")}</p>`, "<p>[typed:1]<br>[typed:1]<br>[typed:1]</p>"],
    ["blocks of JSON", "application/json", JSON.stringify(three.split("\n").map((text) => ({ text }))), `[{"text":"[typed:1]"},{"text":"[typed:1]"},{"text":"[typed:1]"}]`],
    ["events", "text/event-stream", `data: ${three.replaceAll("\n", "\ndata: ")}\n\n`, "data: [typed:1]\ndata: [typed:1]\ndata: [typed:1]\n\n"],
  ])("goes line by line in %s", async (_, type, body, kept) => {
    expect(await received(body, { typed: [three] }, type)).toBe(kept);
  });

  test("goes also when the site joins what the person types in turns", async () => {
    const code = await received(`{"spelled":"482913","part":"8291","other":"482914","last":"13"}`, { typed: [..."482913"] });
    const line = await recorded({ typed: ["one", "meet me ", "at the pier"] }, [{ id: "r", url: `${site}/find?q=meet+me+at+the+pier&page=2`, body: `{"said":"meet me at the pier","begun":"meet me at"}` }]);
    const name = await received(`{"name":"Ann Lee","other":"Ann Lind"}`, { typed: ["Ann", "Lee"] });
    expect([code, String(line.requests[0]?.address), textOf(line.requests[0]?.received), name]).toEqual([`{"spelled":"[typed:1]","part":"[typed:2]","other":"482914","last":"[typed:5]"}`, `${site}/find?q=[typed:2]&page=2`, `{"said":"[typed:2]","begun":"[typed:2]"}`, `{"name":"[typed:1]","other":"Ann Lind"}`]);
  });

  test("goes when the site puts a space between the turns", async () => {
    expect(await received(`{"said":"meet me at the pier"}`, { typed: ["one", "meet me", "at the pier"] })).toBe(`{"said":"[typed:2]"}`);
  });

  test("keeps the short end of several turns out of the recording of the last one alone", async () => {
    const body = `{"spelled":"482913","last":"13"}`;
    expect(await received(body, { typed: [..."482913"] })).toBe(`{"spelled":"[typed:1]","last":"[typed:5]"}`);
    expect(await received(body, { typed: [..."482913"], types: false })).toBe(`{"spelled":"[typed:1]","last":"13"}`);
  });

  test("goes as a beginning when the next part of a path begins like it too", async () => {
    const { requests } = await recorded({ typed: ["rock/pop hits"] }, [{ id: "r", url: `${site}/find/rock/pod` }]);
    expect(String(requests[0]?.address)).toBe(`${site}/find/[typed:1]/pod`);
  });

  test("goes as a name in JSON, and a name that can be a field of the site stays", async () => {
    const question = "what is wrong with my knee";
    expect(await received(JSON.stringify({ hits: { [question]: 3, "what is": 2, title: 1 } }), { typed: [question, "title"] })).toBe(`{"hits":{"[typed:1]":3,"[typed:1]:1":2,"title":1}}`);
  });

  test("that holds a credential is found after the credential is masked", async () => {
    expect(await received(JSON.stringify({ a: "my key is k-55512345 ok" }), { typed: ["my key is k-55512345 ok"], holds: ["k-55512345"] })).toBe(`{"a":"[typed:1]"}`);
  });
});

describe("a protected message", () => {
  const cases: ReadonlyArray<readonly [string, unknown, unknown]> = [
    ["with a marker that says no stays", { items: [{ text: "one", viewOnce: false, ephemeralDuration: 0, expiresAt: null, contentState: "normal" }] }, undefined],
    ["in a list goes alone", { items: [{ text: "one" }, { text: "two", viewOnce: true }] }, { items: [{ text: "one" }, "[protected]"] }],
    ["with an expiry beside its text goes", { items: [{ id: 1, text: "two", expires_at: 1_790_000_000 }] }, { items: ["[protected]"] }],
    ["is no picture link with an expiry", { picture: { url: "https://cdn.example/a.png", expiresAt: 1_790_000_000 }, session: { id: 4, expires: "2027-01-01" } }, undefined],
    ["with the state view_once goes", { message: { id: 1, contentState: "view_once", media: { url: "u" } } }, { message: "[protected]" }],
    ["with its marker in an object of its own goes with its text", { thread: { text: "two", details: { flags: { is_ephemeral: true } } }, other: 1 }, { thread: "[protected]", other: 1 }],
    ["with its marker on a picture in a list goes with its text", { items: [{ text: "two", attachments: [{ viewOnce: true, url: "u" }] }, { text: "one" }] }, { items: ["[protected]", { text: "one" }] }],
    ["with its text in a list goes and leaves the text around the list", { text: "one", items: [{ text: "two", viewOnce: true }] }, { text: "one", items: ["[protected]"] }],
    ["with its text in an object beside its marker goes", { content: { body: "two" }, meta: { viewOnce: true } }, "[protected]"],
    ["with its text in a list beside its marker goes", { id: 1, body: [{ value: "two" }], flags: { viewOnce: true } }, "[protected]"],
    ["with its text in a list with a marked object goes", { content: [{ text: "one" }, { text: "two", viewOnce: true }], meta: { viewOnce: true } }, "[protected]"],
    ["in a text of JSON with the name of a text takes that text", { id: 1, message: JSON.stringify({ meta: { viewOnce: true }, note: "two" }) }, "[protected]"],
    ["in an object with the name of a text goes alone", { id: 1, message: { id: 2, viewOnce: true, text: "two" } }, { id: 1, message: "[protected]" }],
    ["inside a text of JSON goes", { data: JSON.stringify([{ text: "two", viewOnce: true }, { text: "one" }]) }, { data: JSON.stringify(["[protected]", { text: "one" }]) }],
  ];

  test.each(cases)("%s", async (_, body, kept) => {
    expect(JSON.parse((await received(JSON.stringify(body))) ?? "")).toEqual(kept ?? body);
  });

  test.each([
    ["an attribute", `<ul><li data-view-once="true">two</li></ul>`, "[protected]"],
    ["a script", `<script>window.state = {"items":[{"text":"two","expiresAt":1790000000}]}</script>`, "[protected]"],
    ["a script with a short true", `<script>$R[1]={text:"two",viewOnce:!0}</script>`, "[protected]"],
    ["a script with a short false", `<script>$R[1]={text:"one",viewOnce:!1}</script>`, undefined],
    ["an attribute with JSON", `<div data-props="{&quot;viewOnce&quot;:true}">two</div>`, "[protected]"],
    ["an element", `<message><text>two</text><viewOnce>true</viewOnce></message>`, "[protected]"],
    ["a script with escapes", String.raw`<script>var d = '\x7b\x22text\x22:\x22two\x22,\x22viewOnce\x22:true\x7d'; var e = "\u0022viewOnce\u0022:false"</script>`, "[protected]"],
    ["a script with escapes that says no", String.raw`<script>var e = "\u0022viewOnce\u0022:false"</script>`, undefined],
    ["two scripts that split it", `<script>self.__next_f.push([1,"1:{\\"text\\":\\"two\\",\\"view"])</script><script>self.__next_f.push([1,"Once\\":true}\\n"])</script>`, "[protected]"],
    ["an element that says no", `<message><text>two</text><viewOnce>false</viewOnce></message>`, undefined],
    ["no marker", `<style>.a { content: "x" }</style><script>{"text":"one","viewOnce":false,"link":{"expiresAt":17}}</script>`, undefined],
  ])("in HTML takes the whole body: %s", async (_, page, kept) => {
    expect(await received(page, {}, "text/html; charset=utf-8")).toBe(kept ?? page);
  });

  test.each([
    ["location", "/send?text=two&expiresAt=1790000000"],
    ["location", "/app#/send?contentState=view_once&text=two"],
    ["link", `<${site}/send?text=two&expiresAt=1790000000>; rel="next"`],
    ["refresh", "5; url=/send?view_once=1&text=two"],
    ["refresh", `5; url="/send?text=two&contentState=view_once"`],
    ["refresh", "5; url='/send?text=two&contentState=view_once'"],
    ["location", "/send?text=no way&expiresAt=1790000000"],
    ["location", "/send?text=it's two? or > 1&expiresAt=1790000000"],
    ["location", `/send?data=${encodeURI(JSON.stringify({ text: "two?", expiresAt: 1_790_000_000 }))}`],
  ])("in an address of a header takes the header: %s %s", async (name, value) => {
    const { requests } = await recorded({}, [{ id: "r", answered: { [name]: value } }, { id: "s", answered: { [name]: value.replaceAll(/expiresAt|contentState|view_once/gu, "other") } }]);
    expect<unknown>(requests.map(({ headers }) => headers)).toEqual([{ sent: {}, received: { [name]: "[protected]" } }, { sent: {}, received: { [name]: value.replaceAll(/expiresAt|contentState|view_once/gu, "other") } }]);
  });

  test("in an event is found behind a brace in its text", async () => {
    const event = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
    const text = `secret "hi" :} ${"and more ".repeat(9)}}`;
    expect(await received(event({ text, expiresAt: 1_790_000_000 }), {}, "text/event-stream")).toBe("[protected]");
    expect(await received(event({ text }), {}, "text/event-stream")).toBe(event({ text }));
  });

  test("is looked for in a time that grows with the size alone", async () => {
    const body = `x${"{".repeat(200_000)}`;
    expect(await received(body, {}, "text/plain")).toBe(body);
  });

  test("is looked for in the scripts of a page in a time that grows with the size alone", async () => {
    const body = "<script>[".repeat(60_000);
    expect(await received(body, {}, "text/html")).toBe(body);
  });

  test("in a form or an address takes all its fields, and in JSON sent as a form only itself", async () => {
    const { requests } = await recorded({}, [
      { id: "r", method: "POST", url: `${site}/send?view_once=1&text=two`, headers: { "content-type": "application/x-www-form-urlencoded" }, sent: "to=ann&text=two&view_once=true", body: "{}" },
      { id: "s", method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent: "to=ann&text=one&view_once=false", body: "{}" },
      { id: "t", method: "POST", url: `${site}/api#/send?viewOnce=1&text=two`, headers: { "content-type": "application/x-www-form-urlencoded" }, sent: "message[text]=two&message[viewOnce]=true", body: "{}" },
      { id: "u", method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent: `{"items":[{"text":"two","viewOnce":true},{"text":"one"}]}`, body: "{}" },
    ]);
    expect(requests.map(({ address, sent }) => [String(address), textOf(sent)])).toEqual([
      [`${site}/send?[protected]`, "[protected]"],
      [`${site}/api`, "to=ann&text=one&view_once=false"],
      [`${site}/api#[protected]`, "[protected]"],
      [`${site}/api`, `{"items":["[protected]",{"text":"one"}]}`],
    ]);
  });

  test("leaves no trace of its length", async () => {
    const [short, long] = await Promise.all(["two", "two and a lot more"].map((text) => recorded({}, [{ id: "r", body: JSON.stringify({ message: { text, viewOnce: true } }) }])));
    expect(short).toEqual(long as NonNullable<typeof long>);
  });
});

describe("the reply to an action", () => {
  const listener = { type: "click", script: "7", line: 5, column: 2 };
  const stack = { callFrames: [{ scriptId: "9", lineNumber: 1, columnNumber: 1 }], parent: { callFrames: [{ scriptId: "7", lineNumber: 5, columnNumber: 9 }] } };

  test("offers each request with its number, its evidence and its path, and each element of a batch by its position", async () => {
    const same = { operationName: "SetCounter" };
    const { receipt } = await recorded({ action: { listeners: [listener] } }, [
      { id: "a", url: `${site}/items/42/2026-12-27/0a1b2c3d4e?b=1&a=2`, stack },
      { id: "b", method: "POST", headers: { "content-type": "application/json" }, sent: JSON.stringify([same, same]), stack },
      { id: "c", method: "POST", sent: "omitted" },
      { id: "d", at: 9000, stack },
      { id: "e", stack: { callFrames: stack.parent.callFrames.map((place) => ({ ...place, lineNumber: place.lineNumber + 90 })) } },
    ]);
    expect(receipt.candidates as ReadonlyArray<unknown>).toEqual([
      { reference: 1, evidence: "listener", method: "GET", path: "/items/:n/:n/:id?a&b" },
      { reference: 2, evidence: "batch", method: "POST", path: "/api", positions: 2 },
      { reference: 3, evidence: "body-unavailable", method: "POST", path: "/api" },
      { reference: 4, evidence: "unlinked", method: "GET", path: "/api" },
      { reference: 5, evidence: "unlinked", method: "GET", path: "/api" },
    ]);
  });

  test("counts sent and received socket messages apart from the requests", async () => {
    const frame = (method: string, sessionId: string = tab.session) => ({ method: `Network.${method}`, params: { requestId: "ws" }, sessionId });
    const { receipt, observed } = await recorded({}, [frame("webSocketFrameSent"), frame("webSocketFrameSent"), frame("webSocketFrameReceived"), frame("webSocketFrameSent", "other")]);
    expect([receipt.hops, receipt.candidates, receipt.sockets, observed?.sockets]).toEqual([1, [], { sent: 2, received: 1 }, { sent: 2, received: 1 }]);
  });

  const opened = { id: "start", type: "Document", url: `${site}/next?a=1&a=2`, loader: "l2", answered: { "content-type": "text/html" }, body: "<p>" } as const;
  const navigation = { loader: "l2", address: `${site}/next?a=1&a=2#part` };

  test("proposes no operation by itself, and with the rule on only the one first document of a navigation", async () => {
    const on = { navigates: true, automatic: true, action: { navigation } };
    const proposed = async (setup: Parameters<typeof recorded>[0], steps: Parameters<typeof recorded>[1]) => (await recorded(setup, steps)).receipt.proposed;
    expect(await proposed({ navigates: true, action: { navigation } }, [opened])).toBeUndefined();
    expect(await proposed(on, [{ id: "before" }, opened])).toBe(2);
    expect(await proposed(on, [{ ...opened, until: "sent" }, { ...opened, url: `${site}/last`, redirects: { status: 302, headers: { location: "/last" } } }])).toBe(1);
    expect(
      await Promise.all([
        proposed(on, [opened, { ...opened, id: "again" }]),
        proposed(on, [{ ...opened, url: `${site}/next?a=2&a=1` }]),
        proposed(on, [{ ...opened, method: "POST", sent: "omitted" }]),
        proposed(on, [{ ...opened, until: "failed" }]),
        proposed(on, [{ ...opened, loader: "l3" }]),
        proposed(on, [{ ...opened, at: 9000 }]),
        proposed({ navigates: true, automatic: true }, [opened]),
      ]),
    ).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });
});
