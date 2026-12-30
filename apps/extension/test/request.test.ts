import { describe, expect, test } from "bun:test";
import { maxBodyBytes, type RequestOutcome, departureOf, newGeneration } from "@ownmcp.dev/protocol/companion";
import { Effect, type Scope } from "effect";
import { extensionId, flush, latest, pass, popupUrl, ready, site, type World, withWorld } from "./stand-in.ts";

const other = "https://other.test";

const served = (use: (made: World, desktop: ReturnType<typeof latest>) => Effect.Effect<void, unknown, Scope.Scope>, prepare: (made: World) => void = () => undefined) =>
  withWorld(
    (made) => Effect.flatMap(ready(made), (desktop) => use(made, desktop)),
    (made) => {
      made.patterns.add(`${site}/*`);
      prepare(made);
    },
  );

const documentOf = (outcome: RequestOutcome | undefined) => (outcome !== undefined && "document" in outcome ? outcome.document : undefined);

const first = (made: World, desktop: ReturnType<typeof latest>) =>
  Effect.gen(function* () {
    const tab = made.addTab(`${site}/`);
    desktop.request(1);
    yield* flush;
    const document = documentOf(desktop.outcome(1));
    if (document === undefined) throw new Error("The first request got no reply.");
    return { tab, document };
  });

describe("the origin of a request", () => {
  test.each([
    ["an origin that nobody released", other],
    ["another port of a released origin", `${site}:8443`],
    ["the origin without encryption", "http://site.test"],
    ["the origin with a slash", `${site}/`],
    ["the pattern of a wide grant", "https://*"],
  ])("denies %s without an injection and without a question", (_, origin) =>
    served(
      (made, desktop) =>
        Effect.gen(function* () {
          made.addTab(`${origin.replace("*", "any.test")}/`);
          desktop.request(1, { origin });
          yield* flush;
          expect(desktop.outcome(1)).toEqual({ kind: "originDenied" });
          expect(made.world).toMatchObject({ injections: 0, prompts: 0 });
          expect(made.created).toEqual([]);
        }),
    ),
  );

  test("denies a site under a wide grant alone", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.patterns.add("https://*/*");
        made.addTab(`${other}/`);
        desktop.request(1, { origin: other });
        yield* flush;
        expect(desktop.outcome(1)).toEqual({ kind: "originDenied" });
        expect(made.world).toMatchObject({ injections: 0, prompts: 0 });
      }),
    ));

  test("reads the access again right before the hand-over", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.addTab(`${site}/`);
        made.world.onInjected = () => void made.patterns.clear();
        desktop.request(1);
        yield* flush;
        expect(desktop.outcome(1)).toEqual({ kind: "originDenied" });
        expect(made.world.injections).toBe(1);
        expect(made.sentToSite()).toBe(0);
      }),
    ));

  test("closes the port of the document when the access goes away during the wait", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.answer = () => undefined;
        made.addTab(`${site}/`);
        desktop.request(1);
        yield* flush;
        expect(made.documents[0]?.isOpen()).toBe(true);
        made.revoke(site);
        yield* flush;
        expect(desktop.outcome(1)).toEqual({ kind: "failed" });
        expect(made.documents[0]?.isOpen()).toBe(false);
        expect(made.sentToSite()).toBe(1);
      }),
    ));
});

describe("the document of a request", () => {
  test("is the one that the request names, and its port is closed after the answer", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        const { tab, document } = yield* first(made, desktop);
        made.addTab(`${site}/later`);
        desktop.request(2, { document });
        yield* flush;
        expect(documentOf(desktop.outcome(2))).toBe(document);
        expect(made.documents.map((opened) => opened.tab)).toEqual([tab, tab]);
        expect(made.documents.map((opened) => opened.isOpen())).toEqual([false, false]);
      }),
    ));

  test("is gone after a reload, with no request to the new one", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        const { tab, document } = yield* first(made, desktop);
        made.navigate(tab, `${site}/`);
        desktop.request(2, { document });
        yield* flush;
        expect(desktop.outcome(2)).toEqual({ kind: "documentGone" });
        expect(made.sentToSite()).toBe(1);
      }),
    ));

  test.each([["released", true], ["not released", false]])("is denied after its tab went to another origin that is %s", (_, isReleased) =>
    served((made, desktop) =>
      Effect.gen(function* () {
        const { tab, document } = yield* first(made, desktop);
        if (isReleased) made.patterns.add(`${other}/*`);
        made.navigate(tab, `${other}/`);
        desktop.request(2, { document });
        yield* flush;
        expect(desktop.outcome(2)).toEqual({ kind: "originDenied" });
        expect(made.sentToSite()).toBe(1);
      }),
    ),
  );

  test("is gone when its tab closed, and when no answer of this port named it", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        const { tab, document } = yield* first(made, desktop);
        made.closeTab(tab);
        desktop.request(2, { document });
        desktop.request(3, { document: newGeneration() });
        yield* flush;
        expect([desktop.outcome(2), desktop.outcome(3)]).toEqual([{ kind: "documentGone" }, { kind: "documentGone" }]);
      }),
    ));

  test("is the last used one of the usable tabs", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.addTab(`${site}/older`, { lastAccessed: 10 });
        const newest = made.addTab(`${site}/newer`, { lastAccessed: 20 });
        made.addTab(`${site}/frozen`, { lastAccessed: 30, frozen: true });
        made.addTab(`${site}/discarded`, { lastAccessed: 40, discarded: true });
        made.addTab(`${site}/loading`, { lastAccessed: 50, status: "loading" });
        made.addTab(`${other}/`, { lastAccessed: 60 });
        desktop.request(1);
        yield* flush;
        expect(made.documents.map(({ tab }) => tab)).toEqual([newest]);
      }),
    ));

  test.each([
    ["the extension", { id: "b".repeat(32) }],
    ["the tab", { tab: { id: 99 } }],
    ["the frame", { frameId: 1 }],
    ["the document", { documentId: newGeneration() }],
    ["the lifecycle", { documentLifecycle: "cached" }],
    ["the origin", { origin: other }],
  ])("is left for the next tab when %s of its port does not fit", (_, changed) =>
    served((made, desktop) =>
      Effect.gen(function* () {
        const usual = made.world.senderOf;
        const good = made.addTab(`${site}/good`, { lastAccessed: 1 });
        const bad = made.addTab(`${site}/bad`, { lastAccessed: 2 });
        made.world.senderOf = (page) => ({ ...usual(page), ...(page.id === bad ? changed : {}) });
        desktop.request(1);
        yield* flush;
        expect(desktop.outcome(1)).toMatchObject({ kind: "reply", document: made.pages.get(good)?.document });
        expect(made.documents.find(({ tab }) => tab === bad)?.asked).toEqual([]);
        expect(made.documents.find(({ tab }) => tab === bad)?.isOpen()).toBe(false);
      }),
    ),
  );

  test("is the one of the extension's own tab when no open tab accepts the port", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        const usual = made.world.senderOf;
        const sandboxed = made.addTab(`${site}/sandboxed`);
        made.world.senderOf = (page) => ({ ...usual(page), ...(page.id === sandboxed ? { origin: "null" } : {}) });
        desktop.request(1);
        yield* flush;
        expect(made.created).toHaveLength(1);
        expect(desktop.outcome(1)).toMatchObject({ kind: "reply", document: made.pages.get(made.created[0] ?? 0)?.document });
        expect(made.sentToSite()).toBe(1);
      }),
    ));

  test("is the one of the extension's own tab when the open tab takes no request within 2 s", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        const stuck = made.addTab(`${site}/question`);
        const answered = Promise.withResolvers<void>();
        made.world.onInjected = () => (made.created.length === 0 ? answered.promise : undefined);
        desktop.request(1);
        yield* pass("1999 millis");
        expect(made.created).toEqual([]);
        yield* pass("1 millis");
        expect(desktop.outcome(1)).toMatchObject({ kind: "reply", document: made.pages.get(made.created[0] ?? 0)?.document });
        answered.resolve();
        yield* flush;
        expect(made.documents.find(({ tab }) => tab === stuck)).toMatchObject({ asked: [] });
        expect(made.documents.find(({ tab }) => tab === stuck)?.isOpen()).toBe(false);
        expect(made.pages.has(stuck)).toBe(true);
        expect(made.sentToSite()).toBe(1);
      }),
    ));

  test("is gone when another page of its origin answers for it from the same tab", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        const { tab, document } = yield* first(made, desktop);
        made.load(tab, `${site}/other-page`);
        made.world.cached.add(document);
        desktop.request(2, { document });
        yield* flush;
        expect(made.world.injections).toBe(2);
        expect(desktop.outcome(2)).toEqual({ kind: "documentGone" });
        expect(made.sentToSite()).toBe(1);
      }),
    ));

  test("is missing when Chrome refuses every injection, and gone when the request names it", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        const { document } = yield* first(made, desktop);
        made.world.injectionError = new Error("Cannot access contents of the page.");
        desktop.request(2);
        desktop.request(3, { document });
        yield* flush;
        expect([desktop.outcome(2), desktop.outcome(3)]).toEqual([{ kind: "noDocument" }, { kind: "documentGone" }]);
        expect(made.sentToSite()).toBe(1);
      }),
    ));

  test("is reached by a port with the token of the request alone", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.answer = () => undefined;
        const tab = made.addTab(`${site}/`);
        const early: Array<ReturnType<typeof made.connect>> = [];
        made.world.onInjected = () => {
          const page = made.pages.get(tab);
          if (page !== undefined) early.push(made.connect(crypto.randomUUID(), made.world.senderOf(page)));
        };
        desktop.request(1);
        yield* flush;
        const page = made.pages.get(tab);
        const sender = page === undefined ? undefined : made.world.senderOf(page);
        const strangers = [...early, made.connect("popup", sender), made.connect(crypto.randomUUID(), sender), made.connect(made.documents[0]?.port.name ?? "", sender), made.connect("popup", { id: "b".repeat(32), url: popupUrl })];
        yield* flush;
        expect(made.documents[0]?.asked).toHaveLength(1);
        expect(strangers).toHaveLength(5);
        expect(strangers.map((stranger) => ({ isOpen: stranger.isOpen(), sent: stranger.sent }))).toEqual(strangers.map(() => ({ isOpen: false, sent: [] })));
        expect(made.connect("popup", { id: extensionId, url: popupUrl }).isOpen()).toBe(true);
      }),
    ));
});

describe("the port of the document", () => {
  test("ends the request as gone when it closes before the hand-over, and as failed after it", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.addTab(`${site}/`);
        made.world.onRead = () => made.documents.at(-1)?.drop();
        desktop.request(1);
        yield* flush;
        expect(desktop.outcome(1)).toEqual({ kind: "documentGone" });
        expect(made.sentToSite()).toBe(0);

        made.world.onRead = () => undefined;
        made.world.answer = (_, opened) => {
          queueMicrotask(opened.drop);
          return undefined;
        };
        desktop.request(2);
        yield* flush;
        expect(desktop.outcome(2)).toEqual({ kind: "failed" });
      }),
    ));

  test.each([
    ["no object", 7],
    ["an outcome that this build does not know", { kind: "tomorrow" }],
    ["a reply without a status", { kind: "reply", headers: {}, body: "" }],
    ["a body that is no Base64", { kind: "reply", status: 200, headers: {}, body: "?" }],
    ["a claim that there was no document", { kind: "noDocument" }],
    ["a claim that the document was gone", { kind: "documentGone" }],
  ])("ends the request as failed after %s", (_, answer) =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.answer = () => answer as never;
        made.addTab(`${site}/`);
        desktop.request(1);
        yield* flush;
        const outcome = desktop.outcome(1);
        expect(outcome).toEqual({ kind: "failed" });
        expect(outcome && departureOf(outcome)).toBe("mayHaveLeft");
      }),
    ),
  );

  test("names the document that Chrome reports and never the one of the answer", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.answer = () => ({ kind: "ready", document: "forged" });
        const tab = made.addTab(`${site}/`);
        desktop.request(1, { send: false });
        yield* flush;
        expect(desktop.outcome(1)).toEqual({ kind: "ready", document: made.pages.get(tab)?.document ?? "" });
      }),
    ));
});

describe("the deadline of a request", () => {
  test.each([["the time limit", { timeLimit: 2_000 }], ["notAfter", { notAfter: 2_000 }]] as const)("ends an injection that hangs as expired after %s, and serves another site meanwhile", (_, extra) =>
    served(
      (made, desktop) =>
        Effect.gen(function* () {
          made.addTab(`${site}/`);
          const thaw = Promise.withResolvers<void>();
          made.world.onInjected = () => thaw.promise;
          desktop.request(1, extra);
          yield* flush;
          made.world.onInjected = () => undefined;
          made.addTab(`${other}/`);
          desktop.request(2, { origin: other });
          yield* pass("1999 millis");
          expect(desktop.outcome(1)).toBeUndefined();
          expect(desktop.outcome(2)).toMatchObject({ kind: "reply" });
          yield* pass("1 millis");
          expect(desktop.outcome(1)).toEqual({ kind: "expired" });
          thaw.resolve();
          yield* flush;
          expect(made.sentToSite()).toBe(1);
          expect(made.documents.map((opened) => opened.isOpen())).toEqual([false, false]);
        }),
      (made) => made.patterns.add(`${other}/*`),
    ),
  );

  test("ends a request without an answer as timed out and closes its port", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.answer = () => undefined;
        made.addTab(`${site}/`);
        desktop.request(1, { timeLimit: 2_000, notAfter: 60_000 });
        yield* pass("1999 millis");
        expect(desktop.outcome(1)).toBeUndefined();
        yield* pass("1 millis");
        expect(desktop.outcome(1)).toEqual({ kind: "timeout" });
        expect(made.documents[0]?.isOpen()).toBe(false);
        expect(made.documents[0]?.asked[0]?.deadline).toBe(2_000);
      }),
    ));

  test("comes with a ceiling of at most what one answer can carry", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.addTab(`${site}/`);
        desktop.request(1, { ceiling: maxBodyBytes + 1 });
        yield* flush;
        expect(made.documents[0]?.asked[0]?.ceiling).toBe(maxBodyBytes);
      }),
    ));

  test("refuses a request that arrives too late without an injection", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.addTab(`${site}/`);
        yield* pass("5 seconds");
        desktop.request(1, { notAfter: 5_000 });
        yield* flush;
        expect(desktop.outcome(1)).toEqual({ kind: "expired" });
        expect(made.world.injections).toBe(0);
      }),
    ));
});

describe("many requests", () => {
  const manyAsked = (desktop: ReturnType<typeof latest>, count: number, extra: Parameters<typeof desktop.request>[1] = {}) => {
    for (let id = 1; id <= count; id += 1) desktop.request(id, extra);
  };

  test("run 8 at once, and the ninth starts when one of them ends", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.answer = () => undefined;
        made.addTab(`${site}/`);
        manyAsked(desktop, 9);
        yield* flush;
        expect(made.sentToSite()).toBe(8);
        made.documents[3]?.receive({ kind: "redirected" });
        yield* flush;
        expect(made.sentToSite()).toBe(9);
      }),
    ));

  test("keep the port up to 72, and the 73rd ends it with no waiting one sent later", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.answer = () => undefined;
        made.addTab(`${site}/`);
        manyAsked(desktop, 72);
        yield* flush;
        expect(desktop.native.isOpen()).toBe(true);
        desktop.request(73);
        yield* flush;
        expect(desktop.native.isOpen()).toBe(false);
        expect(made.documents.map((opened) => opened.isOpen())).toEqual(Array(8).fill(false));
        yield* pass("1 second");
        yield* ready(made);
        yield* pass("1 minute");
        expect(made.sentToSite()).toBe(8);
      }),
    ));

  test("count their waiting time against their limit and free their place", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.answer = () => undefined;
        made.addTab(`${site}/`);
        manyAsked(desktop, 8);
        desktop.request(9, { timeLimit: 1_000 });
        yield* pass("1 second");
        expect(desktop.outcome(9)).toEqual({ kind: "expired" });
        expect(made.sentToSite()).toBe(8);
      }),
    ));

  test("stop with their ports closed when the engine goes away, and no waiting one is sent", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.answer = () => undefined;
        made.addTab(`${site}/`);
        manyAsked(desktop, 12);
        yield* flush;
        desktop.status("unavailable");
        yield* flush;
        expect(made.documents.map((opened) => opened.isOpen())).toEqual(Array(8).fill(false));
        desktop.status("ready");
        yield* pass("1 minute");
        expect(made.sentToSite()).toBe(8);
        expect(desktop.tagged("request")).toEqual([]);
      }),
    ));
});

describe("the tab that the extension opens", () => {
  test("is one for two requests at once, inactive, and closes after 5 minutes without a request", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        desktop.request(1);
        desktop.request(2);
        yield* flush;
        expect([desktop.outcome(1), desktop.outcome(2)]).toMatchObject([{ kind: "reply" }, { kind: "reply" }]);
        expect(made.created).toHaveLength(1);
        yield* pass("4 minutes");
        desktop.request(3);
        yield* pass("4 minutes");
        expect(desktop.outcome(3)).toMatchObject({ kind: "reply" });
        expect(made.pages.size).toBe(1);
        yield* pass("1 minute");
        expect(made.pages.size).toBe(0);
        desktop.request(4);
        yield* flush;
        expect(made.created).toHaveLength(2);
      }),
    ));

  test("stays while a request runs in it", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.answer = () => undefined;
        desktop.request(1, { timeLimit: 600_000 });
        yield* pass("9 minutes");
        expect(made.pages.size).toBe(1);
        made.documents[0]?.receive({ kind: "redirected" });
        yield* pass("5 minutes");
        expect(desktop.outcome(1)).toEqual({ kind: "redirected" });
        expect(made.pages.size).toBe(0);
      }),
    ));

  test("belongs to the person once they activated it", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        desktop.request(1);
        yield* flush;
        made.activate(made.created[0] ?? 0);
        yield* pass("10 minutes");
        expect(made.pages.size).toBe(1);
      }),
    ));

  test("closes at once when it ends on another origin, and none opens there for 5 minutes", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.onCreated = (tab) => made.load(tab, `${other}/landing`);
        desktop.request(1);
        yield* flush;
        expect(desktop.outcome(1)).toEqual({ kind: "noDocument" });
        expect(made.pages.size).toBe(0);
        yield* pass("4 minutes");
        desktop.request(2);
        yield* flush;
        expect(desktop.outcome(2)).toEqual({ kind: "noDocument" });
        expect(made.created).toHaveLength(1);
        yield* pass("1 minute");
        desktop.request(3);
        yield* flush;
        expect(made.created).toHaveLength(2);
      }),
    ));

  test("stays on another origin when the person activated it on the way", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.onCreated = (tab) => {
          made.activate(tab);
          made.load(tab, `${other}/landing`);
        };
        desktop.request(1);
        yield* flush;
        expect(desktop.outcome(1)).toEqual({ kind: "noDocument" });
        expect(made.pages.size).toBe(1);
      }),
    ));

  test("closes before the extension reloads for an update", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        desktop.request(1);
        yield* flush;
        made.updateArrives();
        yield* pass("5 seconds");
        expect(made.pages.size).toBe(0);
        expect(made.world.reloads).toBe(1);
      }),
    ));

  test("serves a request that comes while it closes for an update, from another one", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        desktop.request(1);
        yield* flush;
        made.updateArrives();
        const gate = Promise.withResolvers<void>();
        made.world.onRemove = () => gate.promise;
        yield* pass("5 seconds");
        made.world.answer = () => undefined;
        desktop.request(2, { timeLimit: 600_000 });
        yield* flush;
        gate.resolve();
        yield* pass("1 minute");
        expect(made.documents.map(({ tab }) => tab)).toEqual(made.created);
        expect(made.created).toHaveLength(2);
        expect(made.world.reloads).toBe(0);
        made.documents[1]?.receive({ kind: "redirected" });
        yield* pass("5 seconds");
        expect(desktop.outcome(2)).toEqual({ kind: "redirected" });
        expect(made.world.reloads).toBe(1);
      }),
    ));

  const own = (made: World) => made.created[0] ?? 0;

  test.each([
    ["was closed by the person", (made: World) => made.closeTab(own(made))],
    ["was discarded", (made: World) => void made.discard(own(made))],
    ["is frozen", (made: World) => made.change(own(made), { frozen: true })],
  ])("is replaced when it %s", (_, happens) =>
    served((made, desktop) =>
      Effect.gen(function* () {
        desktop.request(1);
        yield* flush;
        happens(made);
        desktop.request(2);
        yield* flush;
        expect(desktop.outcome(2)).toMatchObject({ kind: "reply" });
        expect([...made.pages.keys()]).toEqual(made.created.slice(1));
        expect(made.created).toHaveLength(2);
      }),
    ),
  );

  test("closes after 5 minutes also when Chrome discarded it under another id", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        desktop.request(1);
        yield* flush;
        made.discard(own(made));
        yield* pass("5 minutes");
        expect(made.pages.size).toBe(0);
      }),
    ));

  test("closes when Chrome refuses it, and the next request gets another one", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.injectionError = new Error("Frame with ID 0 is showing error page");
        desktop.request(1);
        yield* flush;
        expect(desktop.outcome(1)).toEqual({ kind: "noDocument" });
        expect(made.pages.size).toBe(0);
        made.world.injectionError = undefined;
        desktop.request(2);
        yield* flush;
        expect(desktop.outcome(2)).toMatchObject({ kind: "reply" });
      }),
    ));

  test("closes when it is still loading after 30 s", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.onCreated = () => undefined;
        desktop.request(1, { timeLimit: 60_000 });
        yield* pass("29 seconds");
        expect(desktop.outcome(1)).toBeUndefined();
        yield* pass("1 second");
        expect(desktop.outcome(1)).toEqual({ kind: "noDocument" });
        expect(made.pages.size).toBe(0);
      }),
    ));

  test("closes when it takes no request within 10 s", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.onInjected = () => new Promise(() => undefined);
        desktop.request(1);
        yield* pass("9 seconds");
        expect(desktop.outcome(1)).toBeUndefined();
        yield* pass("1 second");
        expect(desktop.outcome(1)).toEqual({ kind: "noDocument" });
        expect(made.pages.size).toBe(0);
      }),
    ));

  test("opens again at once after the access was taken back while it loaded, and given again", () =>
    served((made, desktop) =>
      Effect.gen(function* () {
        made.world.onCreated = () => undefined;
        desktop.request(1);
        yield* flush;
        made.revoke(site);
        made.load(own(made));
        yield* flush;
        expect(desktop.outcome(1)).toEqual({ kind: "originDenied" });
        made.world.onCreated = (tab) => made.load(tab);
        made.grant(site);
        desktop.request(2);
        yield* flush;
        expect(desktop.outcome(2)).toMatchObject({ kind: "reply" });
      }),
    ));

  describe("while Chrome refuses to close it", () => {
    const refuse = (made: World) => {
      made.world.onRemove = () => {
        throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
      };
    };
    const allow = (made: World) => void (made.world.onRemove = () => undefined);
    const refused = (made: World, desktop: ReturnType<typeof latest>) =>
      Effect.gen(function* () {
        desktop.request(1);
        yield* flush;
        refuse(made);
        yield* pass("5 minutes");
        yield* pass("10 seconds");
        expect([...made.pages.keys()]).toEqual(made.created);
      });

    test("serves no request, and closes once Chrome allows it", () =>
      served((made, desktop) =>
        Effect.gen(function* () {
          yield* refused(made, desktop);
          desktop.request(2);
          yield* flush;
          expect(made.documents.map(({ tab }) => tab)).toEqual(made.created);
          expect(made.created).toHaveLength(2);
          allow(made);
          yield* pass("1 second");
          expect([...made.pages.keys()]).toEqual(made.created.slice(1));
          expect(made.kept()).toHaveLength(1);
        }),
      ));

    test.each([
      ["is there now", (made: World) => made.activate(own(made))],
      ["was there and left it", (made: World) => [own(made), made.addTab(`${other}/`)].forEach(made.activate)],
      ["was there, and Chrome tells it late", (made: World) => void made.pages.set(own(made), { ...(made.pages.get(own(made)) ?? { id: own(made), document: "", active: false, discarded: false, frozen: false }), lastAccessed: 999 })],
    ])("stays open and serves when the person %s between two tries", (_, happens) =>
      served((made, desktop) =>
        Effect.gen(function* () {
          yield* refused(made, desktop);
          happens(made);
          allow(made);
          yield* pass("1 minute");
          expect(made.pages.has(own(made))).toBe(true);
          expect(made.kept()).toEqual([]);
          desktop.request(2);
          yield* flush;
          expect(made.documents.map(({ tab }) => tab)).toEqual([own(made), own(made)]);
        }),
      ),
    );

    test("stays open while a request runs in the document that it names, and closes after it", () =>
      served((made, desktop) =>
        Effect.gen(function* () {
          yield* refused(made, desktop);
          made.world.answer = () => undefined;
          desktop.request(2, { method: "POST", document: documentOf(desktop.outcome(1)) ?? "" });
          yield* flush;
          expect(made.sentToSite()).toBe(2);
          allow(made);
          yield* pass("5 seconds");
          expect(desktop.outcome(2)).toBeUndefined();
          expect([...made.pages.keys()]).toEqual(made.created);
          made.documents[1]?.receive({ kind: "reply", status: 200, headers: {}, body: "" });
          yield* flush;
          expect(desktop.outcome(2)).toMatchObject({ kind: "reply" });
          expect(made.pages.size).toBe(0);
        }),
      ));

    test("holds no request back that it cannot serve", () =>
      served((made, desktop) =>
        Effect.gen(function* () {
          desktop.request(1);
          yield* flush;
          refuse(made);
          made.world.onInjected = () => {
            if (made.created.length === 1) throw new Error("Frame with ID 0 is showing error page");
          };
          desktop.request(2);
          yield* flush;
          expect(desktop.outcome(2)).toMatchObject({ kind: "reply" });
          expect([...made.pages.keys()]).toEqual(made.created);
          expect(made.created).toHaveLength(2);
        }),
      ));

    test("holds no update back, and closes after it", () =>
      served((made, desktop) =>
        Effect.gen(function* () {
          yield* refused(made, desktop);
          made.updateArrives();
          yield* pass("5 seconds");
          expect(made.world.reloads).toBe(1);
          yield* made.restartWorker(() => allow(made));
          expect(made.pages.size).toBe(0);
        }),
      ));
  });

  describe("after the worker ended", () => {
    const opened = (made: World, desktop: ReturnType<typeof latest>) =>
      Effect.andThen(
        Effect.sync(() => desktop.request(1)),
        Effect.andThen(flush, Effect.sync(() => expect([...made.pages.keys()]).toEqual(made.created))),
      );

    test.each([
      ["", () => undefined],
      [" also when Chrome discarded it meanwhile", (made: World) => void made.discard(own(made))],
    ])("closes with the start of the next one%s", (_, meanwhile) =>
      served((made, desktop) =>
        Effect.gen(function* () {
          yield* opened(made, desktop);
          yield* made.restartWorker(() => meanwhile(made));
          expect(made.pages.size).toBe(0);
          expect(made.kept()).toEqual([]);
        }),
      ),
    );

    test("belongs to the person when they activated it meanwhile, also after they left it", () =>
      served((made, desktop) =>
        Effect.gen(function* () {
          const elsewhere = made.addTab(`${other}/`);
          desktop.request(1);
          yield* flush;
          yield* made.restartWorker(() => [own(made), elsewhere].forEach(made.activate));
          yield* pass("10 minutes");
          expect(made.pages.has(own(made))).toBe(true);
          expect(made.kept()).toEqual([]);
        }),
      ));

    test("serves no request of the next one while it closes", () =>
      served((made, desktop) =>
        Effect.gen(function* () {
          yield* opened(made, desktop);
          made.world.onRemove = () => new Promise(() => undefined);
          yield* made.restartWorker();
          const next = yield* ready(made);
          next.request(2);
          yield* flush;
          expect(next.outcome(2)).toMatchObject({ kind: "reply" });
          expect(made.documents.map(({ tab }) => tab)).toEqual(made.created);
          expect(made.created).toHaveLength(2);
        }),
      ));

    test.each([
      ["fails", () => Promise.reject(new Error("The database is broken."))],
      ["hangs", () => new Promise<void>(() => undefined)],
    ])("keeps nobody from the desktop app when its memory %s", (_, onRecall) =>
      served((made) =>
        Effect.gen(function* () {
          made.world.onRecall = onRecall;
          yield* made.restartWorker();
          yield* pass("2 seconds");
          expect(made.natives).toHaveLength(2);
        }),
      ),
    );
  });

  describe("once replaced", () => {
    const replaced = (made: World, desktop: ReturnType<typeof latest>) =>
      Effect.gen(function* () {
        made.world.answer = () => undefined;
        desktop.request(1);
        yield* flush;
        made.world.onInjected = () => (made.created.length === 1 ? new Promise(() => undefined) : undefined);
        desktop.request(2);
        yield* pass("2 seconds");
        expect(made.sentToSite()).toBe(2);
        expect([...made.pages.keys()]).toEqual(made.created);
        expect(made.created).toHaveLength(2);
      });

    test("stays until its last request ends", () =>
      served((made, desktop) =>
        Effect.gen(function* () {
          yield* replaced(made, desktop);
          made.closeTab(made.created[1] ?? 0);
          desktop.request(3);
          yield* flush;
          expect(made.documents.map(({ tab }) => tab)).toEqual(made.created);
          expect(made.created).toHaveLength(3);
          made.documents[0]?.receive({ kind: "redirected" });
          yield* flush;
          expect(desktop.outcome(1)).toEqual({ kind: "redirected" });
          expect([...made.pages.keys()]).toEqual(made.created.slice(2));
        }),
      ));

    test("serves again after the person activated it", () =>
      served((made, desktop) =>
        Effect.gen(function* () {
          yield* replaced(made, desktop);
          made.activate(own(made));
          desktop.request(3);
          yield* flush;
          expect(made.documents.at(-1)?.tab).toBe(own(made));
        }),
      ));

    test("belongs to the person once they activated it", () =>
      served((made, desktop) =>
        Effect.gen(function* () {
          yield* replaced(made, desktop);
          made.activate(own(made));
          made.documents[0]?.receive({ kind: "redirected" });
          yield* pass("4 minutes");
          expect([...made.pages.keys()]).toEqual(made.created);
        }),
      ));
  });
});
