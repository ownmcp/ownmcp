import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AuthorInput, AuthorReceipt } from "@ownmcp/contracts/authoring";
import { makeDispatcher, settingsOf } from "@ownmcp/core/dispatcher";
import { ExecutorLease, fixedLease } from "@ownmcp/core/executor";
import { DateTime, Deferred, Effect, Fiber, Layer, Logger, Option, References, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import { layerZones } from "../../core/schedule.ts";
import { always, fixture, limitsOf, send, session, site as answers, writeBinding } from "../../core/test/dispatch.ts";
import { makeOrigin } from "../../core/test/origin.ts";
import { Refused } from "../errors.ts";
import type { Event } from "../supervisor.ts";
import { type Desk, type Keys, makeKeys, noRoom, owner, type Post, refusing, seated, secret, told, without } from "../test/author.ts";
import { exchange, makeFeed, navigated, tab } from "../test/feed.ts";
import type { Tab } from "./runner.ts";

let base = "";

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), "ownmcp-author-"));
});

afterAll(() => rm(base, { recursive: true, force: true }));

let places = 0;

const place = () => {
  places += 1;
  const directory = path.join(base, String(places));
  mkdirSync(directory);
  return directory;
};

const acting = new Set(["Page.navigate", "DOM.focus", "DOM.scrollIntoViewIfNeeded", "Input.dispatchMouseEvent", "Input.insertText", "Input.dispatchKeyEvent", "Emulation.setFocusEmulationEnabled"]);

const square = (top: number) => ({ quads: [[10, top, 30, top, 30, top + 20, 10, top + 20]] });

const event = (method: string, params: object): Event => ({ method, params, sessionId: tab.session });

const makePage = Effect.gen(function* () {
  const feed = yield* makeFeed();
  const page = { origin: fixture, loader: tab.loader as string, frame: tab.frame as string, matches: 1, top: 10, directory: "one", current: Option.some("one"), editable: true, isVisible: true };
  const during: { before: (method: string, index: number) => Effect.Effect<void, Refused>; onSend: Effect.Effect<void> } = { before: () => Effect.void, onSend: Effect.void };
  const calls: Array<string> = [];
  const answersTo = (method: string, params: object): Effect.Effect<unknown> | undefined => {
    switch (method) {
      case "Page.getFrameTree":
        return Effect.succeed({ frameTree: { frame: { id: page.frame, loaderId: page.loader, securityOrigin: page.origin } } });
      case "Page.createIsolatedWorld":
        return Effect.succeed({ executionContextId: 3 });
      case "Runtime.evaluate":
        return Effect.succeed({ result: { value: String(Reflect.get(params, "expression")).includes("visibilityState") ? page.isVisible : true } });
      case "DOM.getDocument":
        return Effect.succeed({ root: { nodeId: 1 } });
      case "DOM.querySelectorAll":
        return Effect.succeed({ nodeIds: Array.from({ length: page.matches }, (_, index) => index + 5) });
      case "DOM.describeNode":
        return Effect.succeed({ node: { backendNodeId: 7 } });
      case "Accessibility.getPartialAXTree":
        return Effect.succeed({ nodes: [{ ignored: false, role: { value: "textbox" }, properties: page.editable ? [{ name: "editable", value: { value: "plaintext" } }] : [] }] });
      case "DOM.getContentQuads":
        return Effect.succeed(square(page.top));
      case "Page.getLayoutMetrics":
        return Effect.succeed({ cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 } });
      case "Accessibility.getFullAXTree":
        return Effect.succeed({ nodes: [] });
      case "DOM.scrollIntoViewIfNeeded":
        return Effect.sync(() => void (page.top = 10));
      case "Page.navigate":
        return Effect.as(Effect.andThen(Effect.sync(() => void (page.loader = "l2")), feed.publish([navigated("l2")])), { frameId: page.frame, loaderId: "l2" });
      default:
        return undefined;
    }
  };
  const generation: Tab["generation"] = {
    directory: page.directory,
    ended: feed.generation.ended,
    events: feed.generation.events,
    call: (method, params, sessionId, within) =>
      Effect.gen(function* () {
        const index = calls.push(method) - 1;
        yield* during.before(method, index);
        const answered = answersTo(method, params ?? {});
        const reply = yield* answered ?? feed.generation.call(method, params, sessionId, within);
        if (acting.has(method)) yield* during.onSend;
        return reply;
      }),
  };
  const place: Tab = { generation, current: Effect.sync(() => Option.map(page.current, (directory) => ({ directory }))), target: tab.target, origin: fixture };
  return { page, during, calls, tab: place, sent: () => calls.filter((method) => acting.has(method)).length, publish: feed.publish };
});

type Page = Effect.Success<typeof makePage>;

type Scene = Post & { readonly browser: Page; readonly act: ReturnType<Post["runner"]> };

const at = <A, E>(desk: Partial<Desk>, use: (scene: Scene) => Effect.Effect<A, E>) =>
  Effect.flatMap(makePage, (browser) => seated(browser.tab, { root: place(), ...desk }, (post) => use({ ...post, browser, act: post.runner() })));

const run = <A, E>(program: Effect.Effect<A, E>) => Effect.runPromise(program);

const click = (after: string, selector = "#save") => ({ action: "click", after, target: { selector } }) as const;

const changing = {
  navigate: (after: string) => ({ action: "navigate", after, address: `${fixture}/next` }),
  click,
  type: (after: string) => ({ action: "type", after, target: { selector: "#note" }, text: "hello" }),
  press: (after: string) => ({ action: "press", after, key: "Enter" }),
} as const satisfies { readonly [name: string]: (after: string) => AuthorInput };

const snapshot = { action: "snapshot" } as const;

const idOf = (answer: Effect.Success<ReturnType<typeof told>>) => ("id" in Object(answer) ? String(Reflect.get(Object(answer), "id")) : "");

const brief = (answer: object) => {
  const { refused, dispatch, outcome, capture, cause } = answer as { readonly refused?: { readonly _tag: string; readonly cause?: string }; readonly dispatch: string; readonly outcome?: string; readonly cause?: { readonly _tag: string }; readonly capture?: { readonly disposition: string } };
  if (refused !== undefined) return [refused._tag, ...(refused.cause === undefined ? [] : [refused.cause]), dispatch];
  return [outcome, dispatch, capture?.disposition, ...(cause === undefined ? [] : [cause._tag])];
};

describe("the six inputs of an author", () => {
  test("take a predecessor in each changing action and in no observation, a wait of at most 30 s and one form of a target", () => {
    const isInput = Schema.is(AuthorInput);
    const accepted = [changing.navigate("a"), changing.click("a"), changing.type("a"), changing.press("a"), snapshot, { action: "wait", upTo: 30_000 }, { action: "click", after: "a", target: { role: "button", name: "Save" } }];
    const refused = [
      { action: "snapshot", after: "a" },
      { action: "wait", after: "a", upTo: 1 },
      { action: "wait", upTo: 30_001 },
      { action: "wait" },
      { action: "click", target: { selector: "#save" } },
      { action: "press", after: "a", key: "F13" },
      { action: "click", after: "a", target: { selector: "#save", role: "button", name: "Save" } },
      { action: "drag", after: "a" },
    ];
    expect([accepted.map((input) => isInput(input)), refused.map((input) => isInput(input))]).toEqual([accepted.map(() => true), refused.map(() => false)]);
  });
});

describe.concurrent("a changing action", () => {
  const names = Object.keys(changing) as ReadonlyArray<keyof typeof changing>;

  test.each(names.flatMap((name) => [[name, "visible"], [name, "hidden"]] as const))("%s in a %s tab reads as not started when a command before its send fails, and never so once a command that can act has left", async (name, state) => {
    const ran = (failing: number | undefined) =>
      run(
        at({}, ({ act, session: own, browser }) =>
          Effect.gen(function* () {
            browser.page.top = 2000;
            browser.page.isVisible = state === "visible";
            browser.during.before = (method, index) => (index === failing ? Effect.fail(new Refused({ method, detail: "no" })) : Effect.void);
            const first = yield* told(act(changing[name](own)));
            const [sent, commands] = [browser.sent(), [...browser.calls]];
            const failed = failing === undefined ? undefined : browser.calls[failing];
            browser.during.before = () => Effect.void;
            browser.page.isVisible = true;
            const again = yield* told(act(changing[name](own)));
            const id = idOf(again);
            const next = yield* told(act(changing.press(id)));
            return { first: brief(first), sent, failed, commands, sentAgain: browser.sent() - sent, dispatch: first.dispatch, next: next.dispatch, isSame: idOf(first) === id };
          }),
        ),
      );
    const whole = await ran(undefined);
    const seen = await Promise.all(whole.commands.map((_, index) => ran(index)));
    expect(seen.map(({ failed }) => failed)).toEqual(whole.commands);
    for (const { dispatch, sent, failed = "", next, sentAgain, first, isSame } of seen) {
      const isActing = acting.has(failed);
      expect([failed, dispatch === "not-started", next]).toEqual([failed, sent === 0, "sent"]);
      if (isActing && failed !== "Emulation.setFocusEmulationEnabled") expect([failed, first]).toEqual([failed, ["OutcomeUnknown", "unknown", "complete"]]);
      if (sent > 0) expect([failed, isSame, sentAgain - 2]).toEqual([failed, true, 0]);
    }
    expect(seen.filter(({ failed = "" }) => acting.has(failed)).length).toBe({ navigate: 1, click: 3, type: 2, press: 2 }[name] + (state === "visible" || name === "navigate" ? 0 : 2));
  }, 120_000);

  test("opens its recording before its first command that can act, and has one recording and one receipt per action", async () => {
    const seen = await run(
      at({}, ({ act, session: own, browser, opens, captures }) =>
        Effect.gen(function* () {
          const heldAtSend: Array<number> = [];
          browser.during.onSend = Effect.sync(() => void heldAtSend.push(opens()));
          const looked = yield* act(snapshot);
          const first = yield* act(changing.click(own));
          const second = yield* act(changing.click(first.id));
          const waited = yield* act({ action: "wait", upTo: 1, target: { selector: "#save" } });
          const receipts = [looked, first, second, waited];
          return { heldAtSend, receipts, kept: (yield* captures.list(owner)).map(({ id, ended }) => [id, ended !== null]) };
        }),
      ),
    );
    expect(seen.heldAtSend).toEqual([2, 2, 3, 3]);
    expect(seen.receipts.map(brief)).toEqual([["observed", "sent", "complete"], ["delivered", "sent", "complete"], ["delivered", "sent", "complete"], ["found", "sent", "complete"]]);
    expect(seen.kept).toEqual(seen.receipts.map(({ capture }) => [capture.id, true]));
    expect(new Set(seen.receipts.map(({ id }) => id)).size).toBe(4);
    expect(seen.receipts.every((receipt) => Schema.is(AuthorReceipt)(receipt))).toBe(true);
  });

  test("outside the qualified set sends no command and leaves the chain alone, with a used predecessor and with a fresh one", async () => {
    const seen = await run(
      at({}, ({ act, runner, session: own, browser }) =>
        Effect.gen(function* () {
          const first = yield* act(changing.click(own));
          const before = browser.calls.length;
          const none = runner({ offered: new Set() });
          const refused = yield* Effect.forEach([own, first.id], (after) => Effect.forEach(Object.values(changing), (input) => told(none(input(after)))));
          const commands = browser.calls.length - before;
          const next = yield* told(act(changing.press(first.id)));
          return { refused: refused.flat().map(brief), commands, next: brief(next) };
        }),
      ),
    );
    expect(seen).toEqual({ refused: Array.from({ length: 8 }, () => ["ActionWithheld", "not-started"]), commands: 0, next: ["delivered", "sent", "complete"] });
  });

  test.each([
    ["the keyring is locked", "locked", (keys) => void (keys.state.service = "ItemLocked"), {}],
    ["no credential service answers", "locked", (keys) => void (keys.state.service = "ServiceAbsent"), {}],
    ["the key of the store is gone", "keyMissing", (keys) => keys.keys.clear(), {}],
    ["the store is 1 MiB under its ceiling", "storeFull", () => undefined, { ceiling: 1024 * 1024 }],
    ["the disk is full", "diskFull", () => undefined, { available: 1024 * 1024 }],
  ] as ReadonlyArray<readonly [string, string, (keys: Keys) => void, Partial<Desk>]>)("sends nothing, changes no file and leaves its predecessor free while %s", async (_, cause, breaks, limits) => {
    const root = place();
    const keys = makeKeys();
    const own = await run(at({ root, keys }, ({ act, session: opened }) => Effect.as(act(snapshot), opened)));
    const kept = new Map(keys.keys);
    breaks(keys);
    const creates = keys.state.creates;
    const files = async (): Promise<Readonly<Record<string, string>>> => {
      const names = await Array.fromAsync(new Bun.Glob("**").scan({ cwd: path.join(root, "capture"), dot: true }));
      return Object.fromEntries(await Promise.all(names.toSorted().map(async (name) => [name, new Bun.CryptoHasher("sha256").update(await Bun.file(path.join(root, "capture", name)).bytes()).digest("hex")] as const)));
    };
    const before = await files();
    const refused = await run(
      Effect.flatMap(makePage, (browser) =>
        seated(browser.tab, { root, keys, ...limits }, ({ runner }) => Effect.map(Effect.forEach([changing.click(own), snapshot], (input) => told(runner()(input))), (answered) => ({ answered, calls: browser.calls })), own),
      ),
    );
    expect(refused.answered.map(brief)).toEqual([["CaptureUnavailable", cause, "not-started"], ["CaptureUnavailable", cause, "not-started"]]);
    expect(refused.answered.map(({ next }) => next.read)).toEqual(cause === "storeFull" || cause === "diskFull" ? ["storage show", "storage show"] : [undefined, undefined]);
    expect(new Set(refused.calls)).toEqual(new Set(["Target.attachToTarget", "Page.getFrameTree", "Target.detachFromTarget"]));
    expect([await files(), keys.state.creates]).toEqual([before, creates]);
    keys.state.service = "open";
    for (const [name, key] of kept) keys.keys.set(name, key);
    const after = await run(Effect.flatMap(makePage, (browser) => seated(browser.tab, { root, keys }, ({ runner }) => told(runner()(changing.click(own))), own)));
    expect(brief(after)).toEqual(["delivered", "sent", "complete"]);
  });

  test("sends nothing when the journal has no room for its marker, is locked or gives no acknowledgement, and its predecessor stays usable", async () => {
    const cases = [
      ["INSERT INTO claim", "before", () => noRoom()],
      ["INSERT INTO claim", "before", () => refusing(8, "attempt to write a readonly database")],
      ["COMMIT", "after", () => refusing(10, "disk I/O error")],
    ] as const;
    const seen = await run(
      Effect.forEach(cases, ([statement, when, error]) => {
        let isArmed = false;
        const intercept = (text: string) => {
          if (!isArmed || !text.trim().startsWith(statement)) return undefined;
          isArmed = false;
          return { when, error: error() };
        };
        return at({ intercept }, ({ act, session: own, browser }) =>
          Effect.gen(function* () {
            browser.during.before = (method) =>
              Effect.sync(() => {
                if (method === "Network.enable" && browser.calls.filter((name) => name === method).length === 2) isArmed = true;
              });
            const first = yield* told(act(changing.click(own)));
            const sent = browser.sent();
            const next = yield* told(act(changing.press("id" in first ? first.id : own)));
            return [brief(first), sent, brief(next)];
          }),
        );
      }),
    );
    const works = ["delivered", "sent", "complete"];
    expect(seen).toEqual([
      [["StorageFull", "diskFull", "not-started"], 0, works],
      [["StoreRefused", "unreadable", "not-started"], 0, works],
      [["notSent", "not-started", "complete"], 0, works],
    ]);
  });

  test("keeps its result when its recording is lost after the send, and its repeat gets the same receipt with the store offline, after later actions and after a restart", async () => {
    const root = place();
    const keys = makeKeys();
    let fault: Error | undefined;
    const lost = await run(
      at({ root, keys, captureFault: (text) => (text.startsWith("INSERT INTO entry") ? fault : undefined) }, ({ act, session: own, browser, opens }) =>
        Effect.gen(function* () {
          browser.during.onSend = Effect.sync(() => void (fault = noRoom()));
          const first = yield* act(changing.click(own));
          const fresh = yield* told(act(changing.press(first.id)));
          browser.during.onSend = Effect.void;
          fault = undefined;
          const next = yield* act(changing.press(first.id));
          keys.state.service = "ItemLocked";
          const before = [browser.calls.length, opens()];
          const again = yield* told(act(changing.click(own)));
          return { own, first, fresh: brief(fresh), next: brief(next), again, touched: [browser.calls.length - (before[0] ?? 0), opens() - (before[1] ?? 0)] };
        }),
      ),
    );
    expect([brief(lost.first), lost.fresh, lost.next, lost.touched]).toEqual([["delivered", "sent", "lost"], ["CaptureUnavailable", "diskFull", "not-started"], ["delivered", "sent", "complete"], [0, 0]]);
    expect([idOf(lost.again), brief(lost.again)]).toEqual([lost.first.id, brief(lost.first)]);
    const restarted = await run(Effect.flatMap(makePage, (browser) => seated(browser.tab, { root, keys }, ({ runner }) => Effect.map(runner()(changing.click(lost.own)), (receipt) => ({ receipt, calls: browser.calls })), lost.own)));
    expect([restarted.receipt.id, brief(restarted.receipt), restarted.calls]).toEqual([lost.first.id, brief(lost.first), []]);
  });

  test("says pending when the store cannot tell whether the recording is whole, and when the journal cannot keep its end", async () => {
    const entries = await run(
      Effect.gen(function* () {
        let fault: Error | undefined;
        return yield* at({ captureFault: (text) => (text.startsWith("INSERT INTO entry") ? fault : undefined) }, ({ act, session: own, browser }) =>
          Effect.gen(function* () {
            browser.during.onSend = Effect.sync(() => void (fault = refusing(10, "disk I/O error")));
            return [yield* act(changing.click(own)), yield* act(changing.click(own))].map(brief);
          }),
        );
      }),
    );
    const journal = await run(
      at({ intercept: (text) => (text.startsWith("UPDATE author_action SET disposition") ? { when: "before", error: refusing(10, "disk I/O error") } : undefined) }, ({ act, session: own }) =>
        Effect.gen(function* () {
          return [yield* act(changing.click(own)), yield* act(changing.click(own))].map(brief);
        }),
      ),
    );
    const pending = ["delivered", "sent", "pending"];
    expect([entries, journal]).toEqual([[pending, pending], [pending, pending]]);
  });

  test("goes out once for two calls at once with one predecessor, and a look meanwhile frees no position", async () => {
    const seen = await run(
      at({}, ({ act, session: own, browser }) =>
        Effect.gen(function* () {
          const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
          browser.during.onSend = Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released));
          const winning = yield* Effect.forkChild(act(changing.click(own)));
          yield* Deferred.await(reached);
          const [same, other, looked] = [yield* told(act(changing.click(own))), yield* told(act(changing.click(own, "#remove"))), yield* told(act(snapshot))];
          const later = yield* told(act(changing.press(idOf(same))));
          yield* Deferred.succeed(released, undefined);
          const winner = yield* Fiber.join(winning);
          return { winner, same, other, looked: brief(looked), later, sent: browser.sent() };
        }),
      ),
    );
    expect(seen).toMatchObject({
      same: { id: seen.winner.id, dispatch: "unknown", outcome: "running", next: { kind: "look_then_open_session" } },
      other: { refused: { _tag: "PredecessorTaken", winner: seen.winner.id }, dispatch: "not-started" },
      looked: ["observed", "sent", "complete"],
      later: { refused: { _tag: "PredecessorRunning" }, dispatch: "not-started", next: { kind: "look_then_open_session" } },
      winner: { outcome: "delivered", dispatch: "sent" },
      sent: 2,
    });
  });

  test("goes out once when a second call passes the lookup before the first one has its marker", async () => {
    const seen = await run(
      at({}, ({ act, session: own, browser }) =>
        Effect.gen(function* () {
          const both = yield* Deferred.make<void>();
          let waiting = 0;
          browser.during.before = (method) =>
            Effect.suspend(() => {
              if (method !== "DOM.getContentQuads" || waiting > 1) return Effect.void;
              waiting += 1;
              return waiting === 2 ? Effect.asVoid(Deferred.succeed(both, undefined)) : Deferred.await(both);
            });
          const [first, second] = yield* Effect.all([told(act(changing.click(own))), told(act(changing.click(own, "#remove")))], { concurrency: 2 });
          return { answers: [first, second].map(brief), sent: browser.sent() };
        }),
      ),
    );
    expect(seen.answers.toSorted()).toEqual([["PredecessorTaken", "not-started"], ["delivered", "sent", "complete"]]);
    expect(seen.sent).toBe(2);
  });

  test("whose outcome the journal lost stays unknown, asks for a look and a new session, and after a restart no call sends it again", async () => {
    const root = place();
    const keys = makeKeys();
    let isArmed = false;
    const intercept = (text: string) => (isArmed && text.trim().startsWith("UPDATE claim") ? ({ when: "before", error: refusing(10, "disk I/O error") } as const) : undefined);
    const cut = await run(
      at({ root, keys, intercept }, ({ act, session: own, browser }) =>
        Effect.gen(function* () {
          browser.during.onSend = Effect.sync(() => void (isArmed = true));
          const first = yield* told(act(changing.click(own)));
          const again = yield* told(act(changing.click(own)));
          return { own, first, again, next: yield* told(act(changing.press(idOf(again)))), sent: browser.sent() };
        }),
      ),
    );
    expect(cut).toMatchObject({
      first: { refused: { _tag: "OutcomeUnknown" }, dispatch: "unknown", next: { kind: "look_then_open_session" } },
      again: { dispatch: "unknown", outcome: "running", capture: { disposition: "complete" } },
      next: { refused: { _tag: "PredecessorRunning" }, dispatch: "not-started" },
      sent: 2,
    });
    const later = await run(
      Effect.flatMap(makePage, (browser) =>
        seated(
          browser.tab,
          { root, keys },
          ({ runner, journal }) =>
            Effect.gen(function* () {
              const again = yield* runner()(changing.click(cut.own));
              const calls = [...browser.calls];
              const attempt = yield* journal.receiptOf(cut.own, again.id);
              return { id: again.id, again: brief(again), attempt: attempt?.attempt, calls, next: brief(yield* told(runner()(changing.press(again.id)))) };
            }),
          cut.own,
        ),
      ),
    );
    expect(later).toEqual({ id: idOf(cut.again), again: ["OutcomeUnknown", "unknown", "complete"], attempt: { state: "maybe_committed", retry: "check_first" }, calls: [], next: ["delivered", "sent", "complete"] });
  });

  test("whose caller goes away during the send keeps its recording, reads unknown and is not sent again", async () => {
    const seen = await run(
      at({}, ({ act, session: own, browser }) =>
        Effect.gen(function* () {
          const reached = yield* Deferred.make<void>();
          browser.during.onSend = Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
          const cut = yield* Effect.forkChild(act(changing.click(own)));
          yield* Deferred.await(reached);
          yield* Fiber.interrupt(cut);
          browser.during.onSend = Effect.void;
          return { again: brief(yield* act(changing.click(own))), sent: browser.sent() };
        }),
      ),
    );
    expect(seen).toEqual({ again: ["OutcomeUnknown", "unknown", "complete"], sent: 1 });
  });

  test("asks for no further step of an unknown predecessor, a foreign session or an ended one, and sends nothing", async () => {
    const seen = await run(
      at({}, ({ act, runner, chain, session: own, browser }) =>
        Effect.gen(function* () {
          const unknown = yield* told(act(changing.click("nothing")));
          const foreign = yield* told(runner({ session: "elsewhere" })(changing.click("elsewhere")));
          yield* chain.end("page_click", own);
          return { answers: [unknown, foreign, yield* told(act(changing.click(own)))].map(brief), calls: browser.calls };
        }),
      ),
    );
    expect(seen).toEqual({ answers: [["PredecessorUnknown", "not-started"], ["SessionEnded", "not-started"], ["SessionEnded", "not-started"]], calls: [] });
  });
});

type Change = (scene: Pick<Scene, "browser" | "live">) => void;

const losses: ReadonlyArray<readonly [string, string, Change]> = [
  ["another document of the same origin", "SessionChanged", ({ browser }) => void (browser.page.loader = "l9")],
  ["a page of another origin", "OriginDenied", ({ browser }) => void (browser.page.origin = "https://other.example")],
  ["another port of the same host", "OriginDenied", ({ browser }) => void (browser.page.origin = `${fixture}:444`)],
  ["a page without an origin", "SessionUnavailable", ({ browser }) => void (browser.page.origin = "://")],
  ["a browser that ended", "SessionUnavailable", ({ browser }) => void (browser.page.current = Option.none())],
  ["another run of the browser", "SessionChanged", ({ browser }) => void (browser.page.current = Option.some("two"))],
  ["a sign-out", "SignedOut", ({ live }) => void (live.standing = "signedOut")],
  ["another account", "SessionChanged", ({ live }) => void (live.standing = "otherAccount")],
  ["a sign-in that cannot be proven", "SessionUnavailable", ({ live }) => void (live.standing = "unavailable")],
];

describe.concurrent("the binding of an action", () => {
  test.each(losses)("refuses each action on %s as %s before its marker, and the position stays free", async (_, cause, change) => {
    const seen = await run(
      at({}, ({ act, session: own, browser, live, chain }) =>
        Effect.gen(function* () {
          const held = { ...browser.page };
          const isChecked = change;
          browser.during.before = (method) => Effect.sync(() => void (method === "Network.enable" ? isChecked({ browser, live }) : undefined));
          const answers = yield* Effect.forEach(Object.values(changing), (input) => {
            Object.assign(browser.page, held);
            live.standing = "signedIn";
            return told(act(input(own)));
          });
          const free = yield* Effect.map(chain.lookup({ session: own, after: own, tool: "page_click", command: {} }), ({ _tag }) => _tag);
          browser.during.before = () => Effect.void;
          change({ browser, live });
          const looked = cause === "SessionChanged" && live.standing === "signedIn" && Option.contains(browser.page.current, "one") ? [cause, "not-started"] : brief(yield* told(act(snapshot)));
          return { answers: answers.map(brief), sent: browser.sent(), free, looked };
        }),
      ),
    );
    expect(seen).toEqual({ answers: Array.from({ length: 4 }, () => [cause, "not-started"]), sent: 0, free: "Free", looked: [cause, "not-started"] });
  });

  test.each(losses)("sends nothing on %s between the marker and the send, says %s, and the journal knows that nothing was sent", async (_, cause, change) => {
    const seen = await run(
      Effect.forEach(Object.values(changing).flatMap((input) => [{ input, isVisible: true }, { input, isVisible: false }]), ({ input, isVisible }) => {
        let changes = () => {};
        const intercept = (text: string) => {
          if (text.trim().startsWith("INSERT INTO author_action")) changes();
          return undefined;
        };
        return at({ intercept }, ({ act, session: own, browser, live, journal }) =>
          Effect.gen(function* () {
            const held = { ...browser.page };
            browser.page.isVisible = isVisible;
            changes = () => change({ browser, live });
            const first = yield* act(input(own));
            const sent = browser.sent();
            changes = () => {};
            Object.assign(browser.page, held);
            live.standing = "signedIn";
            const attempt = (yield* journal.receiptOf(own, first.id))?.attempt;
            return { first: brief(first), sent, attempt, again: brief(yield* act(input(own))), next: brief(yield* act(changing.press(first.id))) };
          }),
        );
      }),
    );
    expect(seen).toEqual(
      Array.from({ length: 8 }, () => ({ first: ["notSent", "not-started", "complete", cause], sent: 0, attempt: { state: "rejected", retry: "as_is" }, again: ["notSent", "not-started", "complete"], next: ["delivered", "sent", "complete"] })),
    );
  });

  test("stops the text when the document changes after the field got its focus, and what left stays unknown", async () => {
    const seen = await run(
      at({}, ({ act, session: own, browser }) =>
        Effect.gen(function* () {
          browser.during.onSend = Effect.sync(() => void (browser.page.loader = "l9"));
          return { first: brief(yield* act(changing.type(own))), sent: browser.calls.filter((method) => acting.has(method)) };
        }),
      ),
    );
    expect(seen).toEqual({ first: ["OutcomeUnknown", "unknown", "complete"], sent: ["DOM.focus"] });
  });

  test("keeps a navigation to another origin and one without an origin away from the browser", async () => {
    const seen = await run(
      at({}, ({ act, session: own, browser }) =>
        Effect.map(
          Effect.forEach(["https://other.example/", `${fixture}:444/`, "http://fixture.test/", "javascript:alert(1)", "about:blank", "next"], (address) => told(act({ action: "navigate", after: own, address }))),
          (answers) => ({ answers: answers.map(brief), calls: browser.calls }),
        ),
      ),
    );
    expect(seen).toEqual({ answers: Array.from({ length: 6 }, () => ["OriginDenied", "not-started"]), calls: [] });
  });

  test("refuses an action without its right before anything else, and stops one whose right goes before the marker", async () => {
    const seen = await run(
      at({}, ({ act, session: own, browser, live }) =>
        Effect.gen(function* () {
          const held = live.rights;
          live.rights = without("page_click");
          const none = brief(yield* told(act(changing.click(own))));
          const commands = browser.calls.length;
          live.rights = held;
          browser.during.before = (method) => Effect.sync(() => void (method === "Network.enable" ? (live.rights = without("page_click")) : undefined));
          const withdrawn = brief(yield* told(act(changing.click(own))));
          browser.during.before = () => Effect.void;
          live.rights = held;
          return { none, commands, withdrawn, sent: browser.sent(), next: brief(yield* act(changing.click(own))) };
        }),
      ),
    );
    expect(seen).toEqual({ none: ["GrantDenied", "not-started"], commands: 0, withdrawn: ["GrantDenied", "not-started"], sent: 0, next: ["delivered", "sent", "complete"] });
  });

  test("hands no result of a look to a caller whose right went during it", async () => {
    let isAllowed = true;
    const seen = await run(
      at({}, ({ runner, browser }) => {
        browser.during.before = (method) => Effect.sync(() => void (method === "Accessibility.getFullAXTree" ? (isAllowed = false) : undefined));
        return told(runner({ allows: () => Effect.sync(() => isAllowed) })({ action: "snapshot" }));
      }),
    );
    expect(brief(seen)).toEqual(["GrantDenied", "sent"]);
  });

  test("names how many elements fit a target, and sends nothing for none, for two, for one that is hidden and for a field that takes no text", async () => {
    const seen = await run(
      at({}, ({ act, session: own, browser }) =>
        Effect.gen(function* () {
          const answers = [];
          for (const matches of [0, 2]) {
            browser.page.matches = matches;
            answers.push(yield* told(act(changing.click(own))));
          }
          browser.page.matches = 1;
          browser.page.editable = false;
          answers.push(yield* told(act(changing.type(own))));
          return { found: answers.map((answer) => ("refused" in answer ? answer.refused : answer)), sent: browser.sent() };
        }),
      ),
    );
    expect(seen).toEqual({ found: [0, 2, 0].map((found) => ({ _tag: "TargetMissing", found })), sent: 0 });
  });

  test("stops an action whose recording is deleted between its opening and its send", async () => {
    const seen = await run(
      Effect.gen(function* () {
        let deletes: Effect.Effect<unknown, unknown> = Effect.void;
        return yield* at({}, ({ act, session: own, browser, captures }) =>
          Effect.gen(function* () {
            deletes = captures.erase(owner);
            browser.during.before = (method) => (method === "Network.enable" && browser.calls.filter((name) => name === method).length === 2 ? Effect.asVoid(Effect.orDie(deletes)) : Effect.void);
            const first = yield* told(act(changing.click(own)));
            return { first: brief(first), sent: browser.sent() };
          }),
        );
      }),
    );
    expect(seen).toEqual({ first: ["notSent", "not-started", "lost", "CaptureUnavailable"], sent: 0 });
  });
});

const answeredWith = (status: number, headers: object, url = `${fixture}/api`): Event => event("Network.responseReceived", { requestId: "r", response: { status, headers, url } });

describe.concurrent("a website that asks for a wait", () => {
  test.each([
    ["429 with a time", 429, { "Retry-After": "120" }, "provider", 120_000],
    ["429 without a time", 429, {}, "core", 60_000],
    ["999 with a time", 999, { "retry-after": "90" }, "provider", 90_000],
    ["999 without a time", 999, {}, "core", 3_600_000],
  ] as const)("in answer to an action with %s stops an ordinary write of the account for that time", async (_, status, headers, origin, wait) => {
    const seen = await run(
      at({}, ({ act, session: own, browser, journal }) =>
        Effect.gen(function* () {
          browser.during.onSend = browser.publish([answeredWith(status, headers)]);
          const begun = Date.now();
          const first = yield* act(changing.press(own));
          const site = makeOrigin(answers());
          const write = yield* Effect.scoped(
            Effect.flatMap(
              makeDispatcher<typeof send>(journal, settingsOf(limitsOf(), always), { message_send: writeBinding }, session).pipe(Effect.provideService(ExecutorLease, fixedLease(site.executor)), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones))),
              (dispatcher) => Effect.map(Effect.result(dispatcher.dispatch({ tool: "message_send", input: { text: "hello" } })), (result) => (Result.isFailure(result) ? result.failure : { _tag: "Sent" as const })),
            ),
          );
          return { first, write, sent: site.sent().length, waits: write._tag === "Cooldown" ? write.until.epochMilliseconds - begun : 0 };
        }),
      ),
    );
    expect([brief(seen.first), seen.first.next.kind]).toEqual([["OutcomeUnknown", "unknown", "complete"], "wait_until"]);
    expect([seen.write, seen.sent]).toEqual([expect.objectContaining({ _tag: "Cooldown", untilOrigin: origin }), 0]);
    expect(seen.waits).toBeGreaterThanOrEqual(wait);
    expect(seen.waits).toBeLessThan(wait + 30_000);
  });

  test("is told with its end when a later command of the same action fails", async () => {
    const seen = await run(
      at({}, ({ act, session: own, browser, journal }) =>
        Effect.gen(function* () {
          browser.during.onSend = browser.publish([answeredWith(429, { "retry-after": "120" })]);
          browser.during.before = (method) => (method === "Input.dispatchMouseEvent" && browser.sent() === 2 ? Effect.fail(new Refused({ method, detail: "no" })) : Effect.void);
          const first = yield* act(changing.click(own));
          return { first: brief(first), next: first.next, cools: yield* Effect.result(journal.cooled(session.account, fixture)) };
        }),
      ),
    );
    expect([seen.first, seen.next.kind]).toEqual([["OutcomeUnknown", "unknown", "complete"], "wait_until"]);
    expect(seen.cools).toMatchObject({ _tag: "Failure", failure: { _tag: "CoolingDown", until: seen.next.until?.epochMilliseconds } });
  });

  const waiting = { until: DateTime.makeUnsafe(4_000_000_000_000), untilOrigin: "provider" } as const;

  const cools = ({ journal }: Pick<Post, "journal">) => Effect.orDie(journal.coolDown(session.account, fixture, { until: waiting.until.epochMilliseconds, untilOrigin: waiting.untilOrigin }));

  test.each([
    ["began before the call", "before"],
    ["begins between the lookup and the marker", "between"],
  ] as const)("refuses each changing action with its end when it %s, sends nothing, keeps the position free and lets the page be looked at", async (_, begins) => {
    const seen = await run(
      at({}, ({ act, session: own, browser, journal, chain, thaws }) =>
        Effect.gen(function* () {
          if (begins === "before") yield* cools({ journal });
          else browser.during.before = (method) => (method === "Network.enable" ? cools({ journal }) : Effect.void);
          const refused = yield* Effect.forEach(Object.values(changing), (input) => told(act(input(own))));
          const sent = browser.sent();
          const looks = [yield* act(snapshot), yield* act({ action: "wait", upTo: 1, target: { selector: "#save" } })].map(brief);
          browser.during.before = () => Effect.void;
          yield* thaws;
          const free = yield* Effect.map(chain.lookup({ session: own, after: own, tool: "page_click", command: {} }), ({ _tag }) => _tag);
          return { refused, sent, free, looks, after: brief(yield* told(act(changing.click(own)))) };
        }),
      ),
    );
    expect(seen).toEqual({
      refused: Array.from({ length: 4 }, () => ({ refused: { _tag: "CoolingDown", ...waiting }, dispatch: "not-started", next: { kind: "wait_until", until: waiting.until } })),
      sent: 0,
      free: "Free",
      looks: [["observed", "sent", "complete"], ["found", "sent", "complete"]],
      after: ["delivered", "sent", "complete"],
    });
  });

  test("on another origin stops nothing", async () => {
    const seen = await run(
      at({}, ({ act, session: own, browser }) =>
        Effect.gen(function* () {
          browser.during.onSend = browser.publish([answeredWith(429, {}, "https://ads.example/pixel")]);
          return brief(yield* act(changing.press(own)));
        }),
      ),
    );
    expect(seen).toEqual(["delivered", "sent", "complete"]);
  });
});

describe.concurrent("the text of a page", () => {
  test("a credential, an address and a typed text stay out of receipts, failures and logs, where the same place shows an ordinary word", async () => {
    const lines: Array<string> = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => spyOn(console, name).mockImplementation((...words: ReadonlyArray<unknown>) => void lines.push(Bun.inspect(words))));
    const logger = Logger.make(({ message, cause }) => void lines.push(Bun.inspect([message, cause])));
    const typed = ["typed", "marker", "4711"].join("-");
    const address = `${fixture}/next?q=${["address", "marker"].join("-")}`;
    const seen = await run(
      at({}, ({ act, session: own, browser, entries }) =>
        Effect.gen(function* () {
          yield* Effect.logInfo("control line");
          const nodes = [
            { nodeId: "1", ignored: false, role: { value: "RootWebArea" }, name: { value: "Shop" }, childIds: ["2", "3"] },
            { nodeId: "2", ignored: false, role: { value: "button" }, name: { value: `Key ${secret}` }, childIds: [] },
            { nodeId: "3", ignored: false, role: { value: "textbox" }, name: { value: "Note" }, childIds: ["4"], properties: [{ name: "editable", value: { value: "plaintext" } }] },
            { nodeId: "4", ignored: false, role: { value: "StaticText" }, name: { value: typed }, childIds: [] },
          ];
          const generation = { ...browser.tab.generation, call: ((method, params, sessionId, within) => (method === "Accessibility.getFullAXTree" ? Effect.succeed({ nodes }) : browser.tab.generation.call(method, params, sessionId, within))) satisfies Tab["generation"]["call"] };
          const looked = yield* seatedLook(browser, generation);
          browser.during.onSend = Effect.suspend(() => (browser.calls.at(-1) === "Input.insertText" ? browser.publish(exchange({ id: "asked", url: `${fixture}/suggest?q=${typed}` })) : Effect.void));
          const written = yield* act({ action: "type", after: own, target: { selector: "#note" }, text: typed });
          const moved = yield* act({ action: "navigate", after: written.id, address });
          browser.during.before = (method) => (method === "DOM.focus" ? Effect.fail(new Refused({ method, detail: typed })) : Effect.void);
          const failed = yield* told(act({ action: "type", after: moved.id, target: { selector: "#note" }, text: typed }));
          const missing = yield* told(act({ action: "click", after: "nothing", target: { role: "button", name: secret } }));
          const kept = yield* Effect.forEach([written.capture.id, moved.capture.id], entries);
          return { looked, answers: [looked, written, moved, failed, missing], kept };
        }),
      ).pipe(Effect.provide(Logger.layer([logger])), Effect.provideService(References.MinimumLogLevel, "Trace")),
    );
    console.error("console line");
    for (const spy of spies) spy.mockRestore();
    const [said, logged, stored] = [JSON.stringify(seen.answers), lines.join("\n"), JSON.stringify(seen.kept)];
    expect([seen.looked.structure?.elements.map(({ role }) => role), said.includes("Shop"), logged.includes("control line"), logged.includes("console line"), stored.includes("textbox"), stored.includes("/suggest?q=[typed]")]).toEqual([["RootWebArea", "button", "textbox"], true, true, true, true, true]);
    for (const marker of [secret, typed]) expect([said.includes(marker), logged.includes(marker), stored.includes(marker)]).toEqual([false, false, false]);
    expect([said.includes("address-marker"), logged.includes("address-marker")]).toEqual([false, false]);
  });
});

const seatedLook = (browser: Page, generation: Tab["generation"]) => seated({ ...browser.tab, generation }, { root: place() }, ({ runner }) => runner()(snapshot));
