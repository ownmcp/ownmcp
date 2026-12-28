import { describe, expect, test } from "bun:test";
import type { AuthorInput } from "@ownmcp/contracts/authoring";
import { makeDispatcher, settingsOf } from "@ownmcp/core/dispatcher";
import { ExecutorLease, fixedLease } from "@ownmcp/core/executor";
import { FixtureSite } from "@ownmcp/fixture-site";
import { Deferred, Effect, Fiber, Layer, Option, Result } from "effect";
import { Digest } from "effect/crypto";
import { layerZones } from "../../core/schedule.ts";
import { always, limitsOf, send, session, site as answers, writeBinding } from "../../core/test/dispatch.ts";
import { makeOrigin } from "../../core/test/origin.ts";
import type { Tab } from "../authoring/runner.ts";
import type { Generation } from "../supervisor.ts";
import { type Desk, makeKeys, noRoom, type Post, refusing, seated, secret, told } from "./author.ts";
import { data, opened, printSamplesAtTheEnd, run, started, waitFor } from "./chrome.ts";

printSamplesAtTheEnd();

type Page = Effect.Success<ReturnType<typeof opened>>;

const shownAt = (browser: Generation, origin: string, address: string) =>
  Effect.gen(function* () {
    const page = yield* opened(browser, origin);
    yield* page.evaluate(`location.href = ${JSON.stringify(address)}`);
    yield* page.until(`location.href === ${JSON.stringify(new URL(address, origin).href)} && document.readyState === "complete"`);
    yield* page.evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    return page;
  });

const tabOf = (browser: Generation, page: Page, origin: string): Tab => ({ generation: browser, current: Effect.succeed(Option.some(browser)), target: page.targetId, origin });

const at = (address = "/controls") =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const root = yield* data;
    const browser = yield* started(yield* data);
    const page = yield* shownAt(browser, site.origin, address);
    const tab = tabOf(browser, page, site.origin);
    const desk = <A, E, R>(use: (post: Post & { readonly act: ReturnType<Post["runner"]> }) => Effect.Effect<A, E, R>, options: Partial<Desk> = {}, own?: string, on: Tab = tab) => seated(on, { root, ...options }, (post) => use({ ...post, act: post.runner() }), own);
    const effects = Effect.map(site.count("saved"), ({ effects: count }) => count);
    return { site, root, browser, page, tab, desk, effects };
  });

const click = (after: string, selector = "#save") => ({ action: "click", after, target: { selector } }) as const satisfies AuthorInput;

const pathsIn = (entries: ReadonlyArray<{ readonly kind: string; readonly detail: unknown }>, origin: string) =>
  entries.flatMap(({ kind, detail }) => (kind === "request" ? [String(Reflect.get(Object(detail), "address")).replace(origin, "")] : []));

const brief = (answer: object) => {
  const { refused, dispatch, outcome, capture } = answer as { readonly refused?: { readonly _tag: string }; readonly dispatch: string; readonly outcome?: string; readonly capture?: { readonly disposition: string } };
  return refused === undefined ? [outcome, dispatch, capture?.disposition] : [refused._tag, dispatch];
};

const works = ["delivered", "sent", "complete"];

describe("an author action in Chrome", () => {
  test("runs each of the six with a recording of its own that holds what the action asked for, and the page takes the input as a person's", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        return yield* desk(({ act, session: own, entries }) =>
          Effect.gen(function* () {
            const clicked = yield* act({ action: "click", after: own, target: { role: "button", name: "Save" } });
            const again = yield* act(click(clicked.id));
            const far = yield* act(click(again.id, "#far"));
            const typed = yield* act({ action: "type", after: far.id, target: { role: "textbox", name: "Note" }, text: "grüße 你好" });
            const value = yield* page.evaluate(`document.querySelector("#note").value`);
            const pressed = yield* act({ action: "press", after: typed.id, key: "Backspace" });
            const shorter = yield* page.evaluate(`document.querySelector("#note").value`);
            const looked = yield* act({ action: "snapshot" });
            const moved = yield* act({ action: "navigate", after: pressed.id, address: `${site.origin}/next` });
            const waited = yield* act({ action: "wait", upTo: 2000 });
            const receipts = [clicked, again, far, typed, pressed, looked, moved, waited];
            const kept = yield* Effect.forEach(receipts, ({ capture }) => entries(capture.id));
            return {
              receipts,
              value,
              shorter,
              kept: kept.map((list) => [list[0]?.kind, pathsIn(list, site.origin), list.at(-1)?.kind]),
              counts: yield* Effect.forEach(["saved", "noted", "pressed"] as const, (counter) => Effect.map(site.count(counter), ({ effects }) => effects)),
              address: yield* page.evaluate("location.pathname"),
            };
          }),
        );
      }),
    );
    expect(seen.receipts.map(brief)).toEqual([works, works, works, works, works, ["observed", "sent", "complete"], ["navigated", "sent", "complete"], ["observed", "sent", "complete"]]);
    expect(seen.receipts.map(({ change }) => change)).toEqual(["none", "none", "none", "none", "none", "none", "newDocument", "none"]);
    expect(seen.receipts.map(({ settled }) => settled)).toEqual(Array.from({ length: 8 }, () => true));
    expect(new Set(seen.receipts.flatMap(({ id, capture }) => [id, capture.id])).size).toBe(16);
    expect(seen.kept).toEqual([
      ["click", ["/controls/saved"], "observed"],
      ["click", ["/controls/saved"], "observed"],
      ["click", ["/controls/saved"], "observed"],
      ["type", ["/controls/noted"], "observed"],
      ["press", expect.arrayContaining(["/controls/pressed", "/controls/noted"]), "observed"],
      ["snapshot", [], "observed"],
      ["navigate", expect.arrayContaining(["/next"]), "observed"],
      ["wait", [], "observed"],
    ]);
    expect([seen.value, seen.shorter, seen.counts, seen.address]).toEqual(["grüße 你好", "grüße 你", [3, 2, 1], "/next"]);
    expect(seen.receipts[0]?.capture.holds).toMatchObject({ hops: 1, candidates: [{ reference: 1, method: "POST", path: "/controls/saved" }] });
    expect(seen.receipts[5]?.structure?.elements).toEqual(expect.arrayContaining([expect.objectContaining({ role: "button", name: "Save" }), expect.objectContaining({ role: "textbox", name: "Note" }), expect.objectContaining({ role: "link", name: "Next" })]));
    expect(seen.receipts[6]?.page).toBe(seen.receipts[7]?.page ?? "none");
    expect(seen.receipts[6]?.page).not.toBe(seen.receipts[5]?.page);
  });

  test("reaches a tab behind another one, and the page is hidden again before the recording ends", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, desk, effects } = yield* at();
        const behind = yield* opened(browser, site.origin);
        yield* behind.evaluate(`location.href = "/controls"`);
        yield* behind.until(`location.pathname === "/controls" && document.readyState === "complete"`);
        const before = yield* behind.evaluate("document.visibilityState");
        yield* behind.evaluate(`addEventListener("visibilitychange", () => void (document.visibilityState === "hidden" && fetch("/open/status")), true)`);
        return yield* desk(({ runner, session: own, entries }) =>
          Effect.gen(function* () {
            const act = runner({ tab: tabOf(browser, behind, site.origin) });
            const clicked = yield* act(click(own));
            const far = yield* act(click(clicked.id, "#far"));
            const typed = yield* act({ action: "type", after: far.id, target: { selector: "#note" }, text: "abc" });
            const pressed = yield* act({ action: "press", after: typed.id, key: "Backspace" });
            const kept = yield* Effect.forEach([clicked, far, typed, pressed], ({ capture }) => entries(capture.id));
            return {
              before,
              told: [clicked, far, typed, pressed].map(brief),
              left: kept.map((list) => pathsIn(list, site.origin).includes("/open/status")),
              counts: [yield* effects, (yield* site.count("pressed")).effects],
              value: yield* behind.evaluate(`document.querySelector("#note").value`),
            };
          }),
        );
      }),
    );
    expect(seen).toEqual({ before: "hidden", told: [works, works, works, works], left: [true, true, true, true], counts: [2, 1], value: "ab" });
  });

  test("records a form that a click submits, and names the new page", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, desk, effects } = yield* at();
        return yield* desk(({ act, session: own, entries }) =>
          Effect.gen(function* () {
            const sent = yield* act(click(own, "#submit"));
            return { sent, paths: pathsIn(yield* entries(sent.capture.id), site.origin), count: yield* effects };
          }),
        );
      }),
    );
    expect([brief(seen.sent), seen.sent.change, seen.count]).toEqual([works, "newDocument", 1]);
    expect(seen.paths).toEqual(expect.arrayContaining(["/controls/sent"]));
  });

  test("names a move inside the document, a download, an address that fails and one that answers with a wait", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, desk } = yield* at();
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const answers = [];
            let after = own;
            for (const address of ["/controls#part", "/download", "/controls", "/controls/limited?status=429&after=60"]) {
              const answer = yield* act({ action: "navigate", after, address: `${site.origin}${address}` });
              after = answer.id;
              answers.push([answer.outcome, answer.change, answer.next.kind]);
            }
            return answers;
          }),
        );
      }),
    );
    expect(seen).toEqual([
      ["navigated", "sameDocument", "continue"],
      ["download", "none", "look_first"],
      ["navigated", "newDocument", "continue"],
      ["OutcomeUnknown", undefined, "wait_until"],
    ]);
  });

  test("clicks once when the recording is lost after the click and the reply is dropped, also with the store offline, after later actions and after a restart", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { desk, effects, tab, browser } = yield* at();
        const keys = makeKeys();
        let fault: Error | undefined;
        const failing: Tab = {
          ...tab,
          generation: { ...browser, call: (method, params, sessionId, within) => Effect.tap(browser.call(method, params, sessionId, within), () => Effect.sync(() => void (method === "Input.dispatchMouseEvent" ? (fault = noRoom()) : undefined))) },
        };
        const before = yield* desk(
          ({ act, runner, session: own }) =>
            Effect.gen(function* () {
              const first = yield* act(click(own));
              const refused = yield* told(act({ action: "press", after: first.id, key: "Escape" }));
              const again = yield* act(click(own));
              fault = undefined;
              const next = yield* runner({ tab })({ action: "press", after: first.id, key: "Escape" });
              keys.state.service = "ItemLocked";
              const offline = yield* act(click(own));
              return { own, ids: [first.id, again.id, offline.id], told: [first, refused, again, next, offline].map(brief) };
            }),
          { keys, captureFault: (text) => (text.startsWith("INSERT INTO entry") ? fault : undefined) },
          undefined,
          failing,
        );
        const restarted = yield* desk(({ act }) => act(click(before.own)), { keys }, before.own);
        return { ...before, ids: new Set([...before.ids, restarted.id]).size, restarted: brief(restarted), count: yield* effects };
      }),
    );
    const lost = ["delivered", "sent", "lost"];
    expect([seen.told, seen.restarted, seen.ids, seen.count]).toEqual([[lost, ["CaptureUnavailable", "not-started"], lost, works, lost], lost, 1, 1]);
  });

  test("clicks once for two calls at once with one predecessor, equal and different, while the first is held", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { desk, effects, tab, browser } = yield* at();
        const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const held: Tab = {
          ...tab,
          generation: {
            ...browser,
            call: (method, params, sessionId, within) =>
              Effect.tap(browser.call(method, params, sessionId, within), () => (method === "Input.dispatchMouseEvent" && Reflect.get(params ?? {}, "type") === "mouseReleased" ? Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released)) : Effect.void)),
          },
        };
        return yield* desk(
          ({ act, session: own }) =>
            Effect.gen(function* () {
              const winning = yield* Effect.forkChild(act(click(own)));
              yield* Deferred.await(reached);
              const [same, other] = yield* Effect.all([told(act(click(own))), told(act(click(own, "#remove")))], { concurrency: 2 });
              yield* Deferred.succeed(released, undefined);
              const winner = yield* Fiber.join(winning);
              return { winner, same, other, count: yield* effects };
            }),
          {},
          undefined,
          held,
        );
      }),
    );
    expect(seen).toMatchObject({ winner: { outcome: "delivered" }, same: { id: seen.winner.id, outcome: "running" }, other: { refused: { _tag: "PredecessorTaken", winner: seen.winner.id }, dispatch: "not-started" }, count: 1 });
  });

  test("clicks once when the engine ends between the click and its outcome, and no later call clicks again", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { desk, effects, site } = yield* at();
        const keys = makeKeys();
        let isArmed = false;
        const own = yield* desk(
          ({ act, session: opened }) =>
            Effect.gen(function* () {
              isArmed = true;
              const first = yield* told(act(click(opened)));
              expect(brief(first)).toEqual(["OutcomeUnknown", "unknown"]);
              return opened;
            }),
          { keys, intercept: (text) => (isArmed && text.trim().startsWith("UPDATE claim") ? { when: "before", error: refusing(10, "disk I/O error") } : undefined) },
        );
        return yield* desk(
          ({ act, journal }) =>
            Effect.gen(function* () {
              const again = yield* act(click(own));
              const other = yield* told(act(click(own, "#remove")));
              return { again: brief(again), attempt: (yield* journal.receiptOf(own, again.id))?.attempt.state, other: brief(other), counts: [yield* effects, (yield* site.count("controls")).requests] };
            }),
          { keys },
          own,
        );
      }),
    );
    expect(seen).toEqual({ again: ["OutcomeUnknown", "unknown", "complete"], attempt: "maybe_committed", other: ["PredecessorTaken", "not-started"], counts: [1, 1] });
  });

  test("asks the site for nothing while the store refuses, and clicks once with the same predecessor afterwards", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { desk, effects, site } = yield* at();
        const keys = makeKeys();
        const own = yield* desk(({ act, session: opened }) => Effect.as(act({ action: "snapshot" }), opened), { keys });
        const kept = new Map(keys.keys);
        const before = yield* site.count("page");
        const cases: ReadonlyArray<readonly [Effect.Effect<void>, Partial<Desk>]> = [
          [Effect.sync(() => void (keys.state.service = "ItemLocked")), {}],
          [Effect.sync(() => void (keys.state.service = "ServiceAbsent")), {}],
          [Effect.sync(() => keys.keys.clear()), {}],
          [Effect.void, { ceiling: 1024 * 1024 }],
          [Effect.void, { available: 1024 * 1024 }],
        ];
        const inputs: ReadonlyArray<AuthorInput> = [click(own), { action: "navigate", after: own, address: `${site.origin}/next` }, { action: "type", after: own, target: { selector: "#note" }, text: "x" }, { action: "press", after: own, key: "Enter" }, { action: "snapshot" }, { action: "wait", upTo: 1000 }];
        const refused = yield* Effect.forEach(cases, ([breaks, options]) =>
          Effect.gen(function* () {
            keys.state.service = "open";
            for (const [name, key] of kept) keys.keys.set(name, key);
            yield* breaks;
            return yield* desk(({ act }) => Effect.forEach(inputs, (input) => told(act(input))), { keys, ...options }, own);
          }),
        );
        const asked = [(yield* site.count("page")).requests - before.requests, (yield* site.count("controls")).requests];
        const after = yield* desk(({ act }) => act(click(own)), { keys }, own);
        return { causes: refused.map((list) => [...new Set(list.map((answer) => JSON.stringify(["refused" in answer ? answer.refused : answer, answer.dispatch])))]), asked, after: brief(after), count: yield* effects };
      }),
    );
    expect(seen).toEqual({ causes: ["locked", "locked", "keyMissing", "storeFull", "diskFull"].map((cause) => [JSON.stringify([{ _tag: "CaptureUnavailable", cause }, "not-started"])]), asked: [0, 0], after: works, count: 1 });
  });

  test("refuses a tab of another origin, a tab that is gone and one whose document changes before the send", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page, desk, effects, tab } = yield* at();
        return yield* desk(({ act, runner, session: own }) =>
          Effect.gen(function* () {
            const other = yield* opened(browser, site.secondOrigin);
            const foreign = yield* told(runner({ tab: tabOf(browser, other, site.origin) })(click(own)));
            const changes: Tab = {
              ...tab,
              generation: {
                ...browser,
                call: (method, params, sessionId, within) =>
                  method === "DOM.getContentQuads" ? Effect.tap(browser.call(method, params, sessionId, within), () => Effect.orDie(Effect.andThen(page.evaluate(`location.reload()`), page.until(`performance.getEntriesByType("navigation")[0].type === "reload" && document.readyState === "complete"`)))) : browser.call(method, params, sessionId, within),
              },
            };
            const changed = yield* told(runner({ tab: changes })(click(own)));
            const next = yield* act(click(own));
            yield* browser.call("Target.closeTarget", { targetId: page.targetId });
            const gone = yield* told(act(click(next.id)));
            return { answers: [foreign, changed, next, gone].map(brief), count: yield* effects };
          }),
        );
      }),
    );
    expect(seen).toEqual({ answers: [["OriginDenied", "not-started"], ["SessionChanged", "not-started"], works, ["SessionUnavailable", "not-started"]], count: 1 });
  });

  test("keeps a wait that the site answers an action with for the account, so an ordinary write waits too, and the page can still be looked at", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, desk } = yield* at("/controls?after=120");
        return yield* desk(({ act, session: own, journal }) =>
          Effect.gen(function* () {
            const first = yield* act(click(own, "#limited"));
            const origin = makeOrigin(answers());
            const write = yield* Effect.scoped(
              Effect.flatMap(
                makeDispatcher<typeof send>(journal, settingsOf(limitsOf(), always), { message_send: { ...writeBinding, origin: site.origin } }, session).pipe(Effect.provideService(ExecutorLease, fixedLease(origin.executor)), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones))),
                (dispatcher) => Effect.result(dispatcher.dispatch({ tool: "message_send", input: { text: "hello" } })),
              ),
            );
            const looks = [yield* act({ action: "snapshot" }), yield* act({ action: "wait", upTo: 1000, target: { selector: "#save" } })];
            return { first: [...brief(first), first.next.kind], write: Result.isFailure(write) ? write.failure._tag : "sent", sent: origin.sent().length, looks: looks.map(brief) };
          }),
        );
      }),
    );
    expect(seen).toEqual({ first: ["OutcomeUnknown", "unknown", "complete", "wait_until"], write: "Cooldown", sent: 0, looks: [["observed", "sent", "complete"], ["found", "sent", "complete"]] });
  });

  test("holds a credential of the page in no snapshot, and says which elements stand beside it", async () => {
    const structure = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        yield* page.evaluate(`document.body.prepend(Object.assign(document.createElement("h1"), { textContent: "Key " + ${JSON.stringify(secret)} })); document.querySelector("#note").value = "private text"`);
        return yield* desk(({ act }) => Effect.map(act({ action: "snapshot" }), (receipt) => receipt.structure));
      }),
    );
    const said = JSON.stringify(structure);
    expect([said.includes(secret), said.includes("private text"), said.includes("heading"), said.includes("Key [redacted")]).toEqual([false, false, true, true]);
  });

  test("finds an element that comes later within its time, and ends at its time without one", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            const none = yield* act({ action: "wait", upTo: 300, target: { selector: "#late" } });
            yield* page.evaluate(`void setTimeout(() => document.body.append(Object.assign(document.createElement("p"), { id: "late" })), 500)`);
            return [none, yield* act({ action: "wait", upTo: 20_000, target: { selector: "#late" } })].map(brief);
          }),
        );
      }),
    );
    expect(seen).toEqual([["elapsed", "sent", "complete"], ["found", "sent", "complete"]]);
  });
});
