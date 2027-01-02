import { afterAll, describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import type { AuthorInput, AuthorTarget, PageStructure } from "@ownmcp.dev/contracts/authoring";
import { makeDispatcher, settingsOf } from "@ownmcp.dev/core/dispatcher";
import { ExecutorLease, fixedLease } from "@ownmcp.dev/core/executor";
import { FixtureSite, type Hold } from "@ownmcp.dev/fixture-site";
import { Context, Deferred, Duration, Effect, Fiber, Layer, ManagedRuntime, Option, PubSub, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import { layerZones } from "../../core/schedule.ts";
import { always, limitsOf, send, session, site as answers, writeBinding } from "../../core/test/dispatch.ts";
import { makeOrigin } from "../../core/test/origin.ts";
import { focusing } from "../authoring/actions.ts";
import type { Runner, Tab } from "../authoring/runner.ts";
import type { Generation } from "../supervisor.ts";
import { type Desk, makeKeys, noRoom, type Post, refusing, seated, secret, told } from "./author.ts";
import { after as heardAfter, data, opened, printSamplesAtTheEnd, run, started, waitFor } from "./chrome.ts";
import { echo, largeNames, largePageNames, largePages, larges, largeText } from "./large.ts";

printSamplesAtTheEnd();

class SharedChrome extends Context.Service<SharedChrome, { readonly browser: Generation; readonly keptOpen: string }>()("@ownmcp.dev/browser/test/SharedChrome") {}

const Created = Schema.decodeUnknownEffect(Schema.Struct({ targetId: Schema.String }));

const Targets = Schema.decodeUnknownEffect(Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String })) }));

const sharedChrome = ManagedRuntime.make(
  Layer.effect(SharedChrome)(
    Effect.gen(function* () {
      const browser = yield* started(yield* data);
      const { targetId } = yield* Effect.flatMap(browser.call("Target.createTarget", { url: "about:blank" }), Created);
      return { browser, keptOpen: targetId };
    }),
  ).pipe(Layer.provide(BunServices.layer)),
);

afterAll(() => sharedChrome.dispose(), Duration.toMillis(Duration.minutes(1)));

const shared = Effect.gen(function* () {
  const { browser, keptOpen } = yield* Effect.promise(() => sharedChrome.runPromise(SharedChrome));
  yield* Effect.addFinalizer(() =>
    Effect.orDie(
      Effect.gen(function* () {
        const { targetInfos } = yield* Effect.flatMap(browser.call("Target.getTargets"), Targets);
        yield* Effect.forEach(targetInfos, ({ targetId, type }) => (type === "page" && targetId !== keptOpen ? browser.call("Target.closeTarget", { targetId }) : Effect.void), { discard: true });
      }),
    ),
  );
  return browser;
});

const fresh = Effect.flatMap(data, (directory) => started(directory));

type Page = Effect.Success<ReturnType<typeof opened>>;

const shownAt = (browser: Generation, origin: string, address: string, isActivated: boolean) =>
  Effect.gen(function* () {
    const page = yield* opened(browser, origin);
    if (isActivated) yield* browser.call("Target.activateTarget", { targetId: page.targetId });
    yield* page.evaluate(`location.href = ${JSON.stringify(address)}`);
    yield* page.until(`location.href === ${JSON.stringify(new URL(address, origin).href)} && document.readyState === "complete"`);
    yield* page.evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    return page;
  });

const tabOf = (browser: Generation, page: Page, origin: string): Tab => ({ generation: browser, current: Effect.succeed(Option.some(browser)), target: page.targetId, origin });

const at = (address = "/controls", chrome: typeof shared | typeof fresh = shared) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const root = yield* data;
    const browser = yield* chrome;
    const page = yield* shownAt(browser, site.origin, address, chrome === shared);
    const tab = tabOf(browser, page, site.origin);
    const desk = <A, E, R>(use: (post: Post & { readonly act: Runner }) => Effect.Effect<A, E, R>, options: Partial<Desk> = {}, own?: string, on: Tab = tab) => seated(on, { root, ...options }, (post) => Effect.flatMap(post.runner(), (act) => use({ ...post, act })), own);
    const effects = Effect.map(site.count("saved"), ({ effects: count }) => count);
    return { site, root, browser, page, tab, desk, effects };
  });

const framesOf = (roots: string) => `Promise.all([${roots}].flatMap((root) => [...root.querySelectorAll("iframe")]).map((frame) => new Promise((resolve) => frame.addEventListener("load", resolve)))).then(() => 1)`;

const click = (after: string, selector = "#save") => ({ action: "click", after, target: { selector } }) as const satisfies AuthorInput;

const pathsIn = (entries: ReadonlyArray<{ readonly kind: string; readonly detail: unknown }>, origin: string) =>
  entries.flatMap(({ kind, detail }) => (kind === "request" ? [String(Reflect.get(Object(detail), "address")).replace(origin, "")] : []));

const brief = (answer: object) => {
  const { refused, dispatch, outcome, capture } = answer as { readonly refused?: { readonly _tag: string }; readonly dispatch: string; readonly outcome?: string; readonly capture?: { readonly disposition: string } };
  return refused === undefined ? [outcome, dispatch, capture?.disposition] : [refused._tag, dispatch];
};

const works = ["delivered", "sent", "complete"];

const closedOf = (entries: ReadonlyArray<{ readonly kind: string; readonly detail: unknown }>) => Reflect.get(Object(entries.find(({ kind }) => kind === "observed")?.detail), "closed");

const isSettled = (act: Runner) => Effect.map(act({ action: "snapshot" }), ({ settled }) => settled);

const settles = (act: Runner) => Effect.map(act({ action: "wait", upTo: 10_000 }), ({ settled }) => settled);

const reaches = (name: string, { reached }: Hold) => Effect.flatMap(Effect.timeoutOption(reached, Duration.seconds(15)), (seen) => (Option.isSome(seen) ? Effect.void : Effect.die(new Error(`The site got no request for ${name}.`))));

const elsewhere = (origin: string) => origin.replace("127.0.0.1", "localhost");

const framed = (page: Page, address: string) => page.evaluate(`new Promise((resolve) => { const frame = Object.assign(document.createElement("iframe"), { onload: () => resolve(1), src: ${JSON.stringify(address)} }); document.body.append(frame); })`);

const Joined = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));

const Typed = Schema.decodeUnknownEffect(Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, url: Schema.String })) }));

const sessionIn = (browser: Generation, type: string, origin: string) =>
  Effect.gen(function* () {
    const { targetInfos } = yield* Effect.flatMap(browser.call("Target.getTargets"), Typed);
    const targetId = targetInfos.find((info) => info.type === type && info.url.startsWith(origin))?.targetId;
    return (yield* Effect.flatMap(browser.call("Target.attachToTarget", { targetId, flatten: true }), Joined)).sessionId;
  });

const crashes = (browser: Generation, session: string) =>
  Effect.andThen(
    browser.call("Inspector.enable", {}, session),
    heardAfter(browser, session, Effect.timeoutOption(Effect.ignore(browser.call("Page.navigate", { url: "chrome://kill" }, session)), Duration.millis(100)), "Inspector.targetCrashed", () => true, Duration.seconds(20)),
  );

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
              kept: kept.map((list) => [list[1]?.kind, pathsIn(list, site.origin), list.at(-2)?.kind]),
              framed: kept.map((list) => [list[0]?.detail, list.at(-1)?.detail]),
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
    expect(seen.framed).toEqual(seen.receipts.map(({ dispatch, outcome }) => [{ browser: "ownChrome" }, { dispatch, outcome }]));
    expect([seen.value, seen.shorter, seen.counts, seen.address]).toEqual(["grüße 你好", "grüße 你", [3, 2, 1], "/next"]);
    expect(seen.receipts[0]?.capture.holds).toMatchObject({ hops: 1, candidates: [{ reference: 1, method: "POST", path: "/controls/saved" }] });
    expect(seen.receipts[5]?.structure?.elements).toEqual(expect.arrayContaining([expect.objectContaining({ role: "button", name: "Save" }), expect.objectContaining({ role: "textbox", name: "Note" }), expect.objectContaining({ role: "link", name: "Next" })]));
    expect(seen.receipts[6]?.page).toBe(seen.receipts[7]?.page ?? "none");
    expect(seen.receipts[6]?.page).not.toBe(seen.receipts[5]?.page);
  });

  test.each(largeNames)("after %s calls the page settled and the recording whole only when it missed nothing, and the next action works", async (name) => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, browser, site, desk, effects } = yield* at();
        const host = yield* echo;
        const other = yield* opened(browser, site.origin);
        yield* page.evaluate(`document.querySelector("#save").addEventListener("click", () => void (${larges[name].script(host)}).then((isDone) => void (globalThis.isDone = isDone)), { once: true })`);
        return yield* desk(({ act, session: own, entries }) =>
          Effect.gen(function* () {
            const first = yield* act(click(own));
            const second = yield* act(click(first.id));
            const kept = yield* Effect.forEach([first, second], ({ capture }) => entries(capture.id));
            return {
              told: [first, second].map((receipt) => [receipt.outcome, receipt.dispatch, receipt.settled]),
              closed: kept.map(closedOf),
              isDone: yield* page.evaluate("globalThis.isDone"),
              other: yield* other.evaluate("1 + 1"),
              count: yield* effects,
            };
          }),
        );
      }),
    );
    const isWhole = name === "a post of 8 MiB";
    expect(seen).toEqual({ told: [["delivered", "sent", isWhole], ["delivered", "sent", true]], closed: [isWhole ? "ended" : "lost", "ended"], isDone: true, other: 2, count: 2 });
  });

  test("answers a click on a button that an animation took away with the page as it is now, and the next click works", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk, effects } = yield* at();
        return yield* desk(({ act, session: own, entries }) =>
          Effect.gen(function* () {
            yield* page.evaluate(`void (() => {
              const button = Object.assign(document.createElement("button"), { id: "leaves", textContent: "Leaves soon" });
              document.body.prepend(button);
              document.body.append(Object.assign(document.createElement("style"), { textContent: "@keyframes leave { to { opacity: 0; } } .leaving { animation: leave 50ms forwards; }" }));
              button.addEventListener("animationend", () => button.remove());
            })()`);
            const names = (answer: { readonly structure?: PageStructure }) => answer.structure?.elements.filter(({ role }) => role === "button").map(({ name }) => name) ?? [];
            const before = names(yield* act({ action: "snapshot" }));
            yield* page.evaluate(`document.querySelector("#leaves").classList.add("leaving")`);
            yield* page.until(`document.querySelector("#leaves") === null`);
            const missed = yield* told(act({ action: "click", after: own, target: { role: "button", name: "Leaves soon" } }));
            const next = yield* act({ action: "click", after: own, target: { role: "button", name: "Save" } });
            return { before: before.includes("Leaves soon"), missed: brief(missed), now: names(missed).includes("Leaves soon"), offers: names(missed).includes("Save"), advice: missed.next.kind, next: brief(next), count: yield* effects, closed: closedOf(yield* entries(next.capture.id)) };
          }),
        );
      }),
    );
    expect(seen).toEqual({ before: true, missed: ["TargetMissing", "not-started"], now: false, offers: true, advice: "correct_input", next: works, count: 1, closed: "ended" });
  });

  test.each(largePageNames)("counts %s as a document that it does not know, and another tab goes on", async (name) => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, browser, site, desk } = yield* at();
        const other = yield* opened(browser, site.origin);
        yield* other.evaluate(`location.href = "/controls"`);
        yield* other.until(`location.pathname === "/controls" && document.readyState === "complete"`);
        yield* page.evaluate(`document.querySelector("#save").addEventListener("click", () => { ${largePages[name].script}; }, { once: true })`);
        return yield* desk(({ runner, act, session: own, entries }) =>
          Effect.gen(function* () {
            const first = yield* act(click(own));
            const second = yield* Effect.flatMap(runner({ tab: tabOf(browser, other, site.origin) }), (acts) => acts(click(first.id)));
            const kept = yield* entries(first.capture.id);
            return { told: [first, second].map(({ outcome, change, settled }) => [outcome, change, settled]), closed: closedOf(kept) };
          }),
        );
      }),
    );
    expect(seen).toEqual({ told: [["delivered", "newDocument", false], ["delivered", "none", true]], closed: "lost" });
  });

  test.each([
    ["a shared worker with a name of 17 MiB ends the connection of each tab", (page: Page) => page.evaluate(`document.querySelector("#save").addEventListener("click", () => void new SharedWorker(URL.createObjectURL(new Blob([""])), { name: ${largeText} }))`), () => {}],
    ["Chrome is killed", () => Effect.void, (pid: number) => process.kill(pid, "SIGKILL")],
  ])("says that the recording is lost when a click has reached the site and %s", async (_, prepares, ends) => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, browser, desk, effects, site } = yield* at("/controls", fresh);
        yield* prepares(page);
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const clicking = yield* Effect.forkChild(act(click(own)));
            yield* waitFor("the click at the site", site.count("saved"), ({ effects: count }) => count === 1);
            ends(browser.pid);
            const { capture } = yield* Fiber.join(clicking);
            return { capture: [capture.disposition, capture.holds?.unheard === 0], count: yield* effects };
          }),
        );
      }),
    );
    expect(seen).toEqual({ capture: ["lost", false], count: 1 });
  });

  test("clicks nothing after a window with a name of 17 MiB opened between two calls, until a look", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk, effects } = yield* at();
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const first = yield* act(click(own));
            yield* page.evaluate(largePages["a window with a name of 17 MiB"].script);
            const refused = yield* told(act(click(first.id)));
            const count = yield* effects;
            yield* act({ action: "snapshot" });
            return { refused: [...brief(refused), refused.next.kind], count, next: brief(yield* told(act(click(String(Reflect.get(refused, "id")))))) };
          }),
        );
      }),
    );
    expect(seen).toEqual({ refused: ["notSent", "not-started", "complete", "correct_input"], count: 1, next: works });
  });

  test("types nothing once a window with a name of 17 MiB opened, and says that it may have acted", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, browser, site, desk } = yield* at();
        const other = yield* opened(browser, site.origin);
        yield* browser.call(...focusing(true), page.sessionId);
        yield* page.evaluate(`document.querySelector("#note").addEventListener("focus", () => { ${largePages["a window with a name of 17 MiB"].script}; globalThis.hasFocus = true; }, { once: true })`);
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const typed = brief(yield* told(act({ action: "type", after: own, target: { selector: "#note" }, text: "secret plans" })));
            return { typed, value: yield* page.evaluate(`document.querySelector("#note").value`), hasFocus: yield* page.evaluate("globalThis.hasFocus"), other: yield* other.evaluate("1 + 1") };
          }),
        );
      }),
    );
    expect(seen).toEqual({ typed: ["OutcomeUnknown", "unknown", "lost"], value: "", hasFocus: true, other: 2 });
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
            const act = yield* runner({ tab: tabOf(browser, behind, site.origin) });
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

  test.each([
    ["shows its content 300 ms after it loaded", "setTimeout(() => (document.body.style.opacity = 1), 300)"],
    ["shows no text and no picture", ""],
  ])("clicks and presses a key on a page that reloaded by itself and %s, and the page gets each once", async (_, shows) => {
    const seen = await run(
      Effect.gen(function* () {
        const { browser, page, desk, effects } = yield* at();
        const source = `window.heard = []; for (const type of ["pointerdown", "click", "keydown"]) addEventListener(type, () => void heard.push(type), true); addEventListener("DOMContentLoaded", () => { document.body.style.opacity = 0; ${shows} });`;
        yield* browser.call("Page.enable", undefined, page.sessionId);
        yield* browser.call("Page.addScriptToEvaluateOnNewDocument", { source }, page.sessionId);
        const reloads = Effect.andThen(page.evaluate("window.isOld = true; location.reload(); 1"), page.until(`window.isOld === undefined && document.readyState !== "loading" && document.querySelector("#save") !== null`));
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            yield* reloads;
            const clicked = yield* act(click(own));
            const clicks = yield* page.evaluate("heard.join()");
            yield* reloads;
            const pressed = yield* act({ action: "press", after: clicked.id, key: "ArrowDown" });
            return { told: [clicked, pressed].map(brief), clicks, keys: yield* page.evaluate("heard.join()"), count: yield* effects };
          }),
        );
      }),
    );
    expect(seen).toEqual({ told: [works, works], clicks: "pointerdown,click", keys: "keydown", count: 1 });
  });

  test("waits no second again before a key on a page that has stood without text and pictures", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { browser, page, tab, desk } = yield* at();
        yield* browser.call("Page.enable", undefined, page.sessionId);
        yield* browser.call("Page.addScriptToEvaluateOnNewDocument", { source: `addEventListener("DOMContentLoaded", () => { document.body.style.opacity = 0; });` }, page.sessionId);
        yield* page.evaluate("window.isOld = true; location.reload(); 1");
        yield* page.until("window.isOld === undefined && document.readyState === 'complete' && performance.now() > 1500");
        const waits: Array<number> = [];
        const timed: Tab = {
          ...tab,
          generation: {
            ...browser,
            call: (method, params, sessionId, within) =>
              String(Reflect.get(params ?? {}, "functionDeclaration")).startsWith("function paintedInPage")
                ? Effect.flatMap(Effect.timed(browser.call(method, params, sessionId, within)), ([took, answer]) => Effect.sync(() => (waits.push(Duration.toMillis(took)), answer)))
                : browser.call(method, params, sessionId, within),
          },
        };
        return yield* desk(({ runner, session: own }) =>
          Effect.gen(function* () {
            const act = yield* runner({ tab: timed });
            const told: Array<unknown> = [];
            let after = own;
            for (let round = 0; round < 3; round += 1) {
              const pressed = yield* act({ action: "press", after, key: "ArrowDown" });
              after = pressed.id;
              told.push(brief(pressed));
            }
            return { told, paints: yield* page.evaluate(`performance.getEntriesByName("first-contentful-paint").length`), isQuick: Math.min(...waits) < 900 };
          }),
        );
      }),
    );
    expect(seen).toEqual({ told: [works, works, works], paints: 0, isQuick: true });
  });

  test("says that a click and a key arrived on a page that takes their events away from everybody else, and in a frame of it", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk, effects } = yield* at();
        yield* page.evaluate(`for (const type of ["pointerdown", "mousedown", "click", "keydown"]) addEventListener(type, (event) => { event.stopImmediatePropagation(); event.preventDefault(); }, true); 1`);
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const clicked = yield* act(click(own));
            const pressed = yield* act({ action: "press", after: clicked.id, key: "ArrowDown" });
            yield* framed(page, "/controls");
            yield* page.evaluate(`document.querySelector("iframe").contentDocument.querySelector("#note").focus(); 1`);
            const inFrame = yield* act({ action: "press", after: pressed.id, key: "ArrowDown" });
            return { told: [clicked, pressed, inFrame].map(brief), count: yield* effects };
          }),
        );
      }),
    );
    expect(seen).toEqual({ told: [works, works, works], count: 0 });
  });

  const inForm = (attributes: string) => `document.body.insertAdjacentHTML("afterbegin", '<form ${attributes}><input id="word"></form>'); document.querySelector("#word").focus(); 1`;
  const leavesOn = (type: string, more = "") => `addEventListener("${type}", (event) => { ${more} navigator.sendBeacon("/controls/noted"); location.href = "/next"; }, true); 1`;

  test.each([
    ["Enter in a form that posts", "press", inForm('action="/controls/sent" method="post"'), /^delivered$/u, { saved: 1, noted: 0 }],
    ["Enter in a form that asks for a page", "press", inForm('action="/next"'), /^delivered$/u, { saved: 0, noted: 0 }],
    ["Enter on the button of a form", "press", `document.querySelector("#submit").focus(); 1`, /^delivered$/u, { saved: 1, noted: 0 }],
    ["Enter on a link", "press", `document.querySelector("#next").focus(); 1`, /^delivered$/u, { saved: 0, noted: 0 }],
    ["a key on a page that leaves as soon as it gets one", "press", leavesOn("keydown"), /^delivered$/u, { saved: 0, noted: 1 }],
    ["a click on a page that leaves as soon as the button is down", "click", leavesOn("pointerdown"), /^delivered$/u, { saved: 0, noted: 1 }],
    ["a key on a page that takes it away from everybody else and leaves", "press", leavesOn("keydown", "event.stopImmediatePropagation();"), /^(?:delivered|OutcomeUnknown)$/u, { saved: 0, noted: 1 }],
  ] as const)("tells the outcome of %s, and the page gets it once", async (_, name, prepares, outcome, each) => {
    const rounds = 3;
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const told: Array<unknown> = [];
            let after = own;
            for (let round = 0; round < rounds; round += 1) {
              yield* page.evaluate(`window.isOld = true; location.href = "/controls?round=${round}"; 1`);
              yield* page.until(`window.isOld === undefined && location.search === "?round=${round}" && document.readyState === "complete"`);
              yield* page.evaluate(prepares);
              const answer = yield* act(name === "click" ? click(after, "#note") : { action: "press", after, key: "Enter" });
              after = answer.id;
              yield* page.until(`location.pathname === "/next" && document.readyState === "complete"`);
              told.push(brief(answer)[0]);
            }
            const [saved, noted] = yield* Effect.forEach(["saved", "noted"] as const, (counter) => Effect.map(site.count(counter), ({ effects }) => effects));
            return { told, saved, noted };
          }),
        );
      }),
    );
    expect(seen).toEqual({ told: Array.from({ length: rounds }, () => expect.stringMatching(outcome)), saved: each.saved * rounds, noted: each.noted * rounds });
  });

  test("names the new page when a click submits a form, and says that the recording missed the end of the old one", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, desk, effects } = yield* at();
        return yield* desk(({ act, session: own, entries }) =>
          Effect.gen(function* () {
            const sent = yield* act(click(own, "#submit"));
            return { sent, stored: JSON.stringify(yield* entries(sent.capture.id)), sentTo: `${site.origin}/controls/sent`, count: yield* effects };
          }),
        );
      }),
    );
    expect([brief(seen.sent), seen.sent.change, seen.count]).toEqual([["delivered", "sent", "lost"], "newDocument", 1]);
    expect(seen.sent.capture.holds).toMatchObject({ unheard: 1 });
    expect(seen.stored).not.toContain(seen.sentTo);
  });

  test("names a move inside the document, a download, an address that fails and one that answers with a wait", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, desk } = yield* at();
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const answers = [];
            let after = own;
            for (const address of ["/controls#part", "/controls#größe", "/controls#a b", "/download", "/controls", "/controls/limited?status=429&after=60"]) {
              const answer = yield* act({ action: "navigate", after, address: `${site.origin}${address}` });
              after = answer.id;
              answers.push([answer.outcome, answer.change, answer.next.kind, answer.status, answer.wait]);
            }
            return answers;
          }),
        );
      }),
    );
    expect(seen).toEqual([
      ["navigated", "sameDocument", "continue", undefined, undefined],
      ["navigated", "sameDocument", "continue", undefined, undefined],
      ["navigated", "sameDocument", "continue", undefined, undefined],
      ["download", "none", "look_first", undefined, undefined],
      ["navigated", "newDocument", "continue", 200, undefined],
      ["navigated", "newDocument", "continue", 429, { status: 429, retryAfter: "60" }],
    ]);
  });

  test("clicks once when a full disk cuts the recording after the click and the reply is dropped, also with the store offline, after later actions and after a restart", async () => {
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
              const next = yield* (yield* runner({ tab }))({ action: "press", after: first.id, key: "Escape" });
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
    const cut = ["delivered", "sent", "pending"];
    expect([seen.told, seen.restarted, seen.ids, seen.count]).toEqual([[cut, ["CaptureUnavailable", "not-started"], cut, works, cut], cut, 1, 1]);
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
            const foreign = yield* told((yield* runner({ tab: tabOf(browser, other, site.origin) }))(click(own)));
            const changes: Tab = {
              ...tab,
              generation: {
                ...browser,
                call: (method, params, sessionId, within) =>
                  String(Reflect.get(params ?? {}, "functionDeclaration")).startsWith("function pointInPage") ? Effect.tap(browser.call(method, params, sessionId, within), () => Effect.orDie(Effect.andThen(page.evaluate(`location.reload()`), page.until(`performance.getEntriesByType("navigation")[0].type === "reload" && document.readyState === "complete"`)))) : browser.call(method, params, sessionId, within),
              },
            };
            const changed = yield* told((yield* runner({ tab: changes }))(click(own)));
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
            return { first: [...brief(first), first.next.kind, first.wait], write: Result.isFailure(write) ? write.failure._tag : "sent", sent: origin.sent().length, looks: looks.map(brief) };
          }),
        );
      }),
    );
    expect(seen).toEqual({ first: ["delivered", "sent", "complete", "continue", { status: 429, retryAfter: "120" }], write: "Cooldown", sent: 0, looks: [["observed", "sent", "complete"], ["found", "sent", "complete"]] });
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

  test("sends a click only when its target lies at the point, also in a list, under a banner, in a shadow root and in a frame", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        const shows = (html: string) => page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}; window.hits = []; document.onclick = (event) => void hits.push(event.composedPath()[0].id); ${framesOf("document")}`);
        const rows = Array.from({ length: 40 }, (_, index) => `<button style="display:block;height:30px;width:200px" id="row${index}">Row ${index}</button>`).join("");
        const frame = (id: string, address: string) => `<iframe id="${id}" style="width:300px;height:100px" src="${address}"></iframe>`;
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const answers: Array<unknown> = [];
            let after = own;
            const clicks = (target: AuthorTarget) =>
              Effect.gen(function* () {
                const answer = yield* told(act({ action: "click", after, target }));
                if ("id" in answer) after = answer.id;
                answers.push([...brief(answer), "cause" in answer ? answer.cause?._tag : undefined, "next" in answer ? answer.next.kind : undefined, yield* page.evaluate("hits.splice(0).join()")]);
              });
            yield* shows(`<div style="height:200px;overflow:auto">${rows}</div><button id="buy" style="display:block;height:200px;width:200px">Buy now</button>`);
            yield* clicks({ selector: "#row10" });
            yield* shows(`<div style="height:3000px"></div><button id="low">Low</button><div style="height:3000px"></div><div id="banner" style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#eee"></div>`);
            yield* page.evaluate(`scrollTo(0, document.querySelector("#low").offsetTop - innerHeight + 60)`);
            yield* clicks({ selector: "#low" });
            yield* shows(`<button id="target" style="position:absolute;top:20px;left:20px;width:100px;height:40px">Cancel</button><button id="accept" style="position:fixed;top:0;left:0;width:300px;height:100px">Accept all</button>`);
            yield* clicks({ selector: "#target" });
            const beneath = (id: string, kind: string) => `<div style="position:relative;width:200px;height:40px"><input id="${id}" type="${kind}" style="position:absolute;inset:0;margin:0;width:200px;height:40px"><label id="${id}-label" for="${id}" style="position:absolute;inset:0">Name</label></div>`;
            yield* shows(beneath("dark", "checkbox") + beneath("mail", "text"));
            yield* clicks({ selector: "#dark" });
            yield* clicks({ selector: "#mail" });
            yield* shows(`<label style="position:fixed;top:0;left:0;width:200px;height:40px"><input id="agree" type="checkbox" style="position:absolute;inset:0;margin:0;width:200px;height:40px"><a id="terms" href="#terms" style="position:absolute;inset:0">Terms</a></label>`);
            yield* clicks({ selector: "#agree" });
            yield* shows(`<div style="height:900px"></div><my-button id="host"><b id="inner">Go</b></my-button><p style="height:900px"></p>`);
            yield* page.evaluate(`document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = '<button id="within"><slot></slot></button>'; 1`);
            yield* clicks({ selector: "#host" });
            yield* clicks({ role: "button", name: "Go" });
            yield* shows(frame("near", "/next") + frame("far", `${site.secondOrigin}/landing`) + `<div id="closed" style="width:300px;height:100px"></div>`);
            yield* page.evaluate(`const root = document.querySelector("#closed").attachShadow({ mode: "closed" }); root.innerHTML = ${JSON.stringify(frame("deep", `${site.secondOrigin}/landing`))}; ${framesOf("root")}`);
            yield* clicks({ selector: "#near" });
            yield* clicks({ selector: "#far" });
            yield* clicks({ selector: "#closed" });
            return answers;
          }),
        );
      }),
    );
    const refused = (cause: string) => ["notSent", "not-started", "complete", cause, "correct_input", ""];
    expect(seen).toEqual([[...works, undefined, "continue", "row10"], [...works, undefined, "continue", "low"], refused("TargetCovered"), [...works, undefined, "continue", "dark-label,dark"], [...works, undefined, "continue", "mail-label,mail"], refused("TargetCovered"), [...works, undefined, "continue", "inner"], [...works, undefined, "continue", "inner"], [...works, undefined, "continue", ""], refused("OriginDenied"), refused("OriginDenied")]);
  });

  test("reads and hits a page the same when its form fields and forms take the names of the properties it reads", async () => {
    const names = ["activeElement", "assignedNodes", "assignedSlot", "attributes", "body", "childNodes", "contentDocument", "contentWindow", "control", "data", "defaultView", "documentElement", "getAttribute", "getClientRects", "head", "host", "isContentEditable", "label", "localName", "matches", "nodeType", "parentNode", "querySelectorAll", "scrollIntoView", "shadowRoot", "shadowRoot", "title", "visibilityState", "checkVisibility", "closest", "element", "getBoundingClientRect", "getRootNode", "parentElement"];
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        const shown = (taken: ReadonlyArray<string>) =>
          `${taken.map((name) => `<form name="${name}" hidden></form>`).join("")}<h1>Shop</h1><button id="under" style="position:fixed;top:0;left:0;width:200px;height:40px">Under</button><div style="height:3000px"></div><form id="form" tabindex="-1" style="padding:60px;overflow:hidden">${taken.map((name) => `<input type="hidden" name="${name}">`).join("")}<p>Terms</p><button id="go" type="button">Go</button><input id="field" aria-label="Field"></form><form style="position:fixed;top:0;left:0;width:200px;height:40px;background:#eee">${taken.map((name) => `<input type="hidden" name="${name}">`).join("")}</form>`;
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const answers: Array<unknown> = [];
            let after = own;
            for (const taken of [[], names]) {
              yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(shown(taken))}; window.hits = []; document.onclick = (event) => void hits.push(event.composedPath()[0].id); document.onkeydown = (event) => void hits.push(event.target.id); scrollTo(0, 0); 1`);
              const { structure } = yield* act({ action: "snapshot" });
              const outcomes = [];
              for (const input of [
                { action: "click", target: { selector: "#under" } },
                { action: "click", target: { selector: "#form" } },
                { action: "click", target: { role: "button", name: "Go" } },
                { action: "click", target: { role: "StaticText", name: "Terms" } },
                { action: "type", target: { selector: "#field" }, text: "x" },
                { action: "press", key: "Escape" },
                { action: "type", target: { selector: "#form" }, text: "x" },
              ] as const) {
                if (input.action === "press") yield* page.evaluate(`document.querySelector("#form").focus(); 1`);
                const answer = yield* told(act({ ...input, after }));
                if ("id" in answer) after = answer.id;
                outcomes.push(brief(answer));
              }
              answers.push({ structure, told: outcomes, hits: yield* page.evaluate("hits.length"), value: yield* page.evaluate(`document.querySelector("#field").value`) });
            }
            return answers;
          }),
        );
      }),
    );
    const plain = {
      structure: {
        cut: false,
        elements: expect.arrayContaining([
          { depth: 1, role: "heading", name: "Shop" },
          expect.objectContaining({ role: "button", name: "Go" }),
          expect.objectContaining({ role: "textbox", name: "Field" }),
          expect.objectContaining({ role: "StaticText", name: "Terms" }),
        ]),
      },
      told: [["notSent", "not-started", "complete"], ...Array.from({ length: 5 }, () => works), ["TargetMissing", "not-started"]],
      hits: 4,
      value: "x",
    };
    expect(seen).toEqual([plain, plain]);
    expect(seen[1]).toEqual(seen[0]);
  });

  test("finds the button and the text of an open dialog and none that the page hides behind it", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        const parts = (id: string) => `<button id="${id}">Delete</button><p id="${id}-text">Forever</p>`;
        const front = `<div role="dialog">${parts("front")}</div>`;
        const pages = [
          [`<main aria-hidden="TRUE">${parts("back")}</main>${front}`, ""],
          [`<main inert>${parts("back")}</main>${front}`, ""],
          [`<div id="app" aria-hidden="true"></div>${front}`, `document.querySelector("#app").attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(parts("back"))};`],
          [`<div id="app">${parts("back")}</div>${front}`, `document.querySelector("#app").attachShadow({ mode: "open" }).innerHTML = '<div aria-hidden="true"><slot></slot></div>';`],
        ] as const;
        const targets = [{ role: "button", name: "Delete" }, { role: "StaticText", name: "Forever" }] as const;
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const answers: Array<unknown> = [];
            let after = own;
            for (const [html, script] of pages) {
              yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}; window.hits = []; document.onclick = (event) => void hits.push(event.composedPath()[0].id); ${script} 1`);
              for (const target of targets) {
                const answer = yield* told(act({ action: "click", after, target }));
                if ("id" in answer) after = answer.id;
                answers.push(brief(answer));
              }
              answers.push(yield* page.evaluate("hits.join()"));
              yield* page.evaluate(`document.querySelector("[role=dialog]").remove(); 1`);
              for (const target of targets) answers.push((yield* act({ action: "wait", upTo: 1, target })).outcome);
            }
            return answers;
          }),
        );
      }),
    );
    expect(seen).toEqual(Array.from({ length: 4 }, () => [works, works, "front,front-text", "elapsed", "elapsed"]).flat());
  });

  test("shows and clicks what Chrome keeps reachable inside a part that the page hides, and nothing behind a native modal", async () => {
    const parts = (id: string) => `<button id="${id}">Delete</button><p id="${id}-text">Forever</p>`;
    const [modal, open] = [`<dialog>${parts("front")}</dialog>`, `document.querySelector("dialog").showModal();`];
    const pages = [
      [parts("front"), `document.body.setAttribute("aria-hidden", "true");`],
      [`<main aria-hidden="true"><input>${parts("front")}</main>`, `document.querySelector("input").focus();`],
      [`<main>${parts("back")}</main>${modal}`, open],
      [`<main inert>${parts("back")}${modal}</main>`, open],
      [`<main aria-hidden="true">${parts("back")}${modal}</main>`, open],
    ] as const;
    const targets = [{ role: "button", name: "Delete" }, { role: "StaticText", name: "Forever" }] as const;
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const answers: Array<unknown> = [];
            let after = own;
            for (const [html, script] of pages) {
              yield* page.evaluate(`document.body.removeAttribute("aria-hidden"); document.body.innerHTML = ${JSON.stringify(html)}; window.hits = []; document.onclick = (event) => void hits.push(event.composedPath()[0].id); ${script} 1`);
              const { structure } = yield* act({ action: "snapshot" });
              answers.push(structure?.elements.flatMap(({ name }) => (name === "Delete" || name === "Forever" ? [name] : [])));
              for (const target of targets) {
                const answer = yield* told(act({ action: "click", after, target }));
                if ("id" in answer) after = answer.id;
                answers.push(brief(answer));
              }
              answers.push(yield* page.evaluate("hits.join()"));
            }
            return answers;
          }),
        );
      }),
    );
    expect(seen).toEqual(pages.flatMap(() => [["Delete", "Forever"], works, works, "front,front-text"]));
  });

  test("clicks a text itself and never the button beside or above it", async () => {
    const button = (style: string) => `<button id="confirm" style="${style}">Confirm</button>`;
    const pages = [
      [`<div id="text" style="display:inline-block">Invoice 7${button("width:200px")}</div>`, works, "text"],
      [`<table><tr><td id="text">Invoice 7${button("width:200px")}</td></tr></table>`, works, "text"],
      [`<div id="text" style="text-align:center">Invoice 7${button("")}</div>`, works, "text"],
      [`<div id="text" style="display:flex;width:400px">Invoice 7${button("flex:1")}</div>`, works, "text"],
      [`<div id="text" style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;letter-spacing:40px">Invoice 7</div>`, works, "text"],
      [`<div style="width:60px;overflow:hidden"><div id="text" style="width:900px;letter-spacing:40px">Invoice 7</div></div>`, works, "text"],
      [`<div style="position:relative;width:200px">Invoice 7${button("position:absolute;inset:0")}</div>`, ["notSent", "not-started", "complete"], ""],
      [`<div style="position:fixed;inset:0">Invoice 7<dialog>${button("width:300px;height:200px")}</dialog></div>`, ["TargetMissing", "not-started"], ""],
    ] as const;
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const answers: Array<unknown> = [];
            let after = own;
            for (const [html] of pages) {
              yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}; window.hits = []; document.onclick = (event) => void hits.push(event.target.id); document.querySelector("dialog")?.showModal(); 1`);
              const answer = yield* told(act({ action: "click", after, target: { role: "StaticText", name: "Invoice 7" } }));
              if ("id" in answer) after = answer.id;
              answers.push([html, brief(answer), yield* page.evaluate("hits.join()")]);
            }
            return answers;
          }),
        );
      }),
    );
    expect(seen).toEqual(pages.map((page) => [...page]));
  });

  test("clicks a control whose middle is drawn by its style, and no control under such a layer", async () => {
    const pages = [
      [`<button id="target" aria-label="Delete"><i class="drawn"></i></button>`, works, "target"],
      [`<button id="target" class="drawn" aria-label="Delete"></button>`, works, "target"],
      [`<div style="position:relative;width:200px;height:200px"><a id="target" class="stretched" role="button" href="#card">Delete</a></div>`, works, "target"],
      [`<div class="stretched" style="position:relative;width:200px"><button>Delete</button></div>`, ["notSent", "not-started", "complete"], ""],
    ] as const;
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const answers: Array<unknown> = [];
            let after = own;
            for (const [html] of pages) {
              const style = `<style>.drawn::before { content: "x"; font-size: 60px } .stretched::after { content: ""; position: absolute; inset: 0 }</style>`;
              yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(style + html)}; window.hits = []; document.onclick = (event) => void hits.push(event.target.closest("[id]").id); 1`);
              const answer = yield* told(act({ action: "click", after, target: { role: "button", name: "Delete" } }));
              if ("id" in answer) after = answer.id;
              answers.push([html, brief(answer), yield* page.evaluate("hits.join()")]);
            }
            return answers;
          }),
        );
      }),
    );
    expect(seen).toEqual(pages.map((page) => [...page]));
  });

  test("clicks a control that its parts draw or a component wraps, and no other control inside the target", async () => {
    const custom = (inner: string) => `<div class="custom" data-inner='${inner}'>Open</div>`;
    const isRefused = ["notSent", "not-started", "complete"];
    const button = { role: "button", name: "Open" };
    const card = `style="display:block;width:300px;height:120px;position:relative"`;
    const pages = [
      [custom(`<button id="target"><slot></slot></button>`), button, works, "target"],
      [custom(`<button id="target"><span><slot></slot></span></button>`), button, works, "target"],
      [custom(`<div class="custom" data-inner="<button id=target><slot></slot></button>"><slot></slot></div>`), button, works, "target"],
      [`<div ${card}><a id="target" role="button" aria-label="Open" href="#card"><span style="position:absolute;inset:0"></span></a></div>`, button, works, "target"],
      [`<button id="target" style="display:contents">Open</button>`, { selector: "#target" }, works, "target"],
      [`<div style="height:3000px"></div><div id="target" style="display:contents"><p>Open</p></div>`, { selector: "#target" }, works, "target"],
      [`<div id="target" role="button" aria-label="Open" ${card}><button id="other" style="width:100%;height:100%">Mute</button></div>`, button, isRefused, ""],
      [`<ul role="tree"><li role="treeitem" id="target" aria-label="Open"><ul role="group"><li role="treeitem">One</li><li role="treeitem" id="other">Two</li><li role="treeitem">Three</li></ul></li></ul>`, { role: "treeitem", name: "Open" }, isRefused, ""],
      [`<div id="target" role="button" aria-label="Open" ${card}><button id="other" style="width:100%;height:100%"></button></div>`, button, isRefused, ""],
      [`<div id="target" role="button" aria-label="Open" ${card}><input id="other" type="checkbox" style="position:absolute;inset:0;width:100%;height:100%"></div>`, button, isRefused, ""],
      [`<div role="listbox"><div role="option" aria-label="Open" ${card}><input id="target" type="checkbox" style="position:absolute;inset:0;width:100%;height:100%"></div></div>`, { role: "option", name: "Open" }, works, "target"],
      [`<div role="switch" aria-label="Open" aria-checked="false" ${card}><input id="target" type="checkbox" style="position:absolute;inset:0;width:100%;height:100%"></div>`, { role: "switch", name: "Open" }, works, "target"],
      [`<div class="custom" role="button" aria-label="Open" ${card} data-inner='<button id="target" style="width:100%;height:100%"></button>'></div>`, button, works, "target"],
      [`<ul role="menu"><li role="menuitem"><a id="target" style="display:block" href="#open">Open</a></li></ul>`, { role: "menuitem", name: "Open" }, works, "target"],
    ] as const;
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const answers: Array<unknown> = [];
            let after = own;
            for (const [html, target] of pages) {
              yield* page.evaluate(
                `document.body.innerHTML = ${JSON.stringify(html)}; scrollTo(0, 0); window.hits = []; document.onclick = (event) => void hits.push(event.composedPath().find(({ id }) => id).id); (function grow(root) { for (const one of root.querySelectorAll(".custom")) { const inner = one.attachShadow({ mode: "open" }); inner.innerHTML = one.dataset.inner; grow(inner); } })(document); 1`,
              );
              const answer = yield* told(act({ action: "click", after, target }));
              if ("id" in answer) after = answer.id;
              answers.push([html, target, brief(answer), yield* page.evaluate("hits.join()")]);
            }
            return answers;
          }),
        );
      }),
    );
    expect(seen).toEqual(pages.map((page) => [...page]));
  });

  test("waits for a text until a person can see it, and clicks the one of two that shows", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        const hidden = [
          `<p style="display:none">Saved</p>`,
          `<div style="display:none"><p>Saved</p></div>`,
          `<div style="display:none"><p style="display:contents">Saved</p></div>`,
          `<p style="visibility:hidden">Saved</p>`,
          `<details><summary>More</summary><p>Saved</p></details>`,
          `<p style="content-visibility:hidden">Saved</p>`,
          `<div aria-hidden="true"><p>Saved</p></div>`,
          `<video>Saved</video>`,
        ];
        const shown = [`<p>Saved</p>`, `<div><p style="display:contents">Saved</p></div>`, `<div style="visibility:hidden"><p style="visibility:visible">Saved</p></div>`];
        const target = { role: "StaticText", name: "Saved" } as const;
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const waits = (html: string) => Effect.andThen(page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}; 1`), Effect.map(act({ action: "wait", upTo: 1, target }), ({ outcome }) => outcome));
            const outcomes = [yield* Effect.forEach(hidden, waits), yield* Effect.forEach(shown, waits)];
            yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(hidden.join("") + shown[0])}; 1`);
            return { outcomes, clicked: brief(yield* told(act({ action: "click", after: own, target }))) };
          }),
        );
      }),
    );
    expect(seen).toEqual({ outcomes: [Array.from({ length: 8 }, () => "elapsed"), ["found", "found", "found"]], clicked: works });
  });

  test("shows no text that the page hides, and a page without a root as an empty one", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        const hidden = `<p style="visibility:hidden">Gone <b style="visibility:visible">Back</b></p><button style="visibility:hidden">Gone</button><details><summary>More</summary><p>Gone</p></details><details open><summary>Less</summary><p>There</p></details><div hidden="until-found">Gone</div><p style="content-visibility:hidden">Gone</p><video>Gone</video>`;
        yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(hidden)}; 1`);
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            const texts = (yield* act({ action: "snapshot" })).structure?.elements.flatMap(({ role, name }) => (role === "StaticText" ? [name] : []));
            yield* page.evaluate(`document.documentElement.remove(); 1`);
            const looked = yield* told(act({ action: "snapshot" }));
            const waited = yield* told(act({ action: "wait", upTo: 1, target: { role: "button", name: "Late" } }));
            return { texts, bare: [looked, waited].map(brief) };
          }),
        );
      }),
    );
    expect(seen).toEqual({ texts: ["Back", "More", "Less", "There"], bare: [["observed", "sent", "complete"], ["elapsed", "sent", "complete"]] });
  });

  test("lets no key and no text into a frame of another origin, also one in a closed shadow root", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        const frame = `<iframe style="width:300px;height:100px" src="${site.secondOrigin}/landing"></iframe>`;
        yield* page.evaluate(`document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(`${frame}<div id="closed"></div><iframe id="near" src="/next"></iframe>`)}); window.root = document.querySelector("#closed").attachShadow({ mode: "closed" }); root.innerHTML = ${JSON.stringify(frame)}; ${framesOf("document, root")}`);
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const answers: Array<unknown> = [];
            let after = own;
            for (const [focus, input] of [
              [`document.querySelector("iframe").focus()`, { action: "press", key: "Enter" }],
              [`root.querySelector("iframe").focus()`, { action: "press", key: "Enter" }],
              [`document.querySelector("iframe").focus()`, { action: "type", target: { selector: "#note" }, text: "x" }],
              [`document.querySelector("#near").focus()`, { action: "press", key: "Escape" }],
              [`document.querySelector("#note").onfocus = () => root.querySelector("iframe").focus()`, { action: "type", target: { selector: "#note" }, text: "x" }],
            ] as const) {
              yield* page.evaluate(`${focus}; 1`);
              const answer = yield* act({ ...input, after });
              after = answer.id;
              answers.push([...brief(answer), answer.cause?._tag]);
            }
            return { answers, noted: (yield* site.count("noted")).effects, foreign: yield* page.evaluate(`document.querySelector("#note").value`) };
          }),
        );
      }),
    );
    const refused = ["notSent", "not-started", "complete", "OriginDenied"];
    expect(seen).toEqual({ answers: [refused, refused, refused, [...works, undefined], ["OutcomeUnknown", "unknown", "complete", undefined]], noted: 0, foreign: "" });
  });

  test("types a password nowhere, also not where a page shows it, hands its focus on or changes the field, and types beside it", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { browser, page, tab, desk } = yield* at("/controls", fresh);
        const fields = `<input id="plain" type="PassWord"><input id="shown" autocomplete="Current-Password webauthn"><input id="fresh" autocomplete="section-a new-password"><input id="near" autocomplete="username"><input id="hands"><input id="turns"><input id="inward"><div id="closed"></div>`;
        yield* page.evaluate(`document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(fields)}); window.at = (id) => document.querySelector("#" + id); window.inner = at("closed").attachShadow({ mode: "closed" }); inner.innerHTML = '<input type="password">'; at("hands").onfocus = () => at("plain").focus(); at("turns").onfocus = () => void (at("turns").type = "password"); at("inward").onfocus = () => inner.querySelector("input").focus(); 1`);
        const values = page.evaluate(`JSON.stringify([...["plain", "shown", "fresh", "near", "hands", "turns", "inward"].map((id) => at(id).value), inner.querySelector("input").value])`);
        const moves: Tab = {
          ...tab,
          generation: {
            ...browser,
            call: (method, params, sessionId, within) =>
              String(Reflect.get(params ?? {}, "functionDeclaration")).startsWith("function paintedInPage") ? Effect.tap(browser.call(method, params, sessionId, within), () => Effect.orDie(page.evaluate(`at("plain").focus(); 1`))) : browser.call(method, params, sessionId, within),
          },
        };
        return yield* desk(({ act, runner, session: own }) =>
          Effect.gen(function* () {
            const typing = (after: string, id: string) => ({ action: "type", after, target: { selector: `#${id}` }, text: "x" }) as const;
            const refused = yield* Effect.forEach(["plain", "shown", "fresh"], (id) => told(act(typing(own, id))));
            for (const focus of [`at("plain")`, `at("shown")`, `inner.querySelector("input")`]) {
              yield* page.evaluate(`${focus}.focus(); 1`);
              refused.push(yield* told(act({ action: "press", after: own, key: "Space" })));
            }
            const answers: Array<unknown> = [];
            let after = own;
            const answered = (acting: ReturnType<typeof act>) =>
              Effect.map(told(acting), (answer) => {
                if ("id" in answer) after = answer.id;
                answers.push([...brief(answer), "cause" in answer ? answer.cause?._tag : undefined, answer.next.kind]);
              });
            const hadFocus = yield* page.evaluate("document.hasFocus()");
            for (const id of ["hands", "near", "turns", "inward"]) yield* answered(act(typing(after, id)));
            yield* page.evaluate(`at("near").focus(); 1`);
            yield* answered((yield* runner({ tab: moves }))({ action: "press", after, key: "Space" }));
            yield* answered(act({ action: "press", after, key: "Tab" }));
            return { refused: refused.map(brief), hadFocus, answers, values: yield* values };
          }),
        );
      }),
    );
    const unknown = ["OutcomeUnknown", "unknown", "complete", "PasswordField", "ask_the_user"];
    expect(seen).toEqual({
      refused: Array.from({ length: 6 }, () => ["PasswordField", "not-started"]),
      hadFocus: false,
      answers: [unknown, [...works, undefined, "continue"], unknown, unknown, ["notSent", "not-started", "complete", "PasswordField", "ask_the_user"], [...works, undefined, "continue"]],
      values: JSON.stringify(["", "", "", "x", "", "", "", ""]),
    });
  });

  test.each([
    ["60,000 elements", `Array.from({ length: 20_000 }, (_, i) => "<p>Row <a href=/next?" + i + ">link " + i + "</a> <b>x</b></p>").join("")`, "Row"],
    ["a list with 20,000 entries", `"<ul>" + Array.from({ length: 20_000 }, (_, i) => "<li>Entry " + i + "</li>").join("") + "</ul>"`, "Entry 0"],
    ["a paragraph with 20 MB of text", `"<h1>Long</h1><p>" + "lorem ipsum ".repeat(1_700_000) + "</p>"`, "Long"],
  ])("shows the start of a page with %s, and the connection and another tab still answer", async (_, html, first) => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page, desk } = yield* at();
        const other = yield* opened(browser, site.origin);
        yield* page.evaluate(`document.body.innerHTML = ${html}; 1`);
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            const looked = yield* told(act({ action: "snapshot" }));
            const structure = "structure" in looked ? looked.structure : undefined;
            return {
              looked: brief(looked),
              cut: structure?.cut,
              size: (structure?.elements.length ?? 0) <= 1500,
              first: structure?.elements.some(({ name }) => name === first),
              alive: yield* Effect.isSuccess(other.evaluate("1 + 1")),
              connected: yield* Effect.isSuccess(browser.call("Browser.getVersion")),
            };
          }),
        );
      }),
    );
    expect(seen).toEqual({ looked: ["observed", "sent", "complete"], cut: true, size: true, first: true, alive: true, connected: true });
  });

  test("clicks and types on a page with 24 images of 1 MB each in their addresses", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk, effects } = yield* at();
        yield* page.evaluate(`for (let i = 0; i < 24; i++) document.body.append(Object.assign(new Image(), { src: "data:image/png;base64," + "A".repeat(1_000_000) })); 1`);
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const clicked = yield* told(act(click(own)));
            const typed = yield* told(act({ action: "type", after: "id" in clicked ? clicked.id : own, target: { selector: "#note" }, text: "x" }));
            return { told: [clicked, typed].map(brief), count: yield* effects, value: yield* Effect.orElseSucceed(page.evaluate(`document.querySelector("#note").value`), () => "gone") };
          }),
        );
      }),
    );
    expect(seen).toEqual({ told: [works, works], count: 1, value: "x" });
  });

  test("keeps a wait that the site answers a worker of the page with during an action", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        yield* page.evaluate(`window.w = new Worker(URL.createObjectURL(new Blob(["onmessage = (event) => fetch(event.data)"]))); document.querySelector("#save").addEventListener("click", () => w.postMessage(location.origin + "/controls/limited?after=600")); 1`);
        return yield* desk(({ act, session: own, journal }) =>
          Effect.gen(function* () {
            const first = yield* act(click(own));
            return { next: first.next.kind, wait: first.wait, cools: (yield* Effect.result(journal.cooled(session.account, site.origin)))._tag };
          }),
        );
      }),
    );
    expect(seen).toEqual({ next: "continue", wait: { status: 429, retryAfter: "600" }, cools: "Failure" });
  });
});

describe("a tab between two calls in Chrome", () => {
  test("reads as settled only once no request of it is open, also one that an earlier call or the page itself started", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        const [clicked, between] = [yield* site.stall("clicked"), yield* site.stall("between")];
        yield* page.evaluate(`document.querySelector("#save").addEventListener("click", () => fetch("/stalled/clicked").then((response) => response.text())); 1`);
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const first = yield* act(click(own));
            const looked = yield* isSettled(act);
            yield* clicked.release;
            const ended = yield* settles(act);
            yield* page.evaluate(`window.asked = fetch("/stalled/between").then((response) => response.text()); 1`);
            yield* reaches("between", between);
            const asked = yield* isSettled(act);
            yield* between.release;
            yield* page.evaluate("asked");
            return [first.settled, looked, ended, asked, yield* isSettled(act)];
          }),
        );
      }),
    );
    expect(seen).toEqual([false, false, true, false, true]);
  });

  test("stays open for a stream of a fetch and for an EventSource without an answer, and settles beside one that was answered or that failed", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        const [stream, late] = [yield* site.stall("stream"), yield* site.stall("late")];
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            yield* page.evaluate(`fetch("/stalled/stream?begun").then((response) => { window.read = response.text(); }).then(() => 1)`);
            const streaming = yield* isSettled(act);
            yield* stream.release;
            const streamed = yield* settles(act);
            yield* page.evaluate(`window.late = new EventSource("/stalled/late?as=events&begun"); window.unanswered = new EventSource("/stalled/unanswered?as=events"); new Promise((resolve) => { late.onopen = () => resolve(1); })`);
            const asked = yield* isSettled(act);
            yield* page.evaluate("unanswered.close()");
            const answered = yield* settles(act);
            yield* page.evaluate(`new Promise((resolve) => { new EventSource("/controls/limited?status=500").onerror = () => resolve(1); })`);
            const failed = yield* settles(act);
            const isOpen = yield* page.evaluate("late.readyState === EventSource.OPEN");
            yield* late.release;
            return { streaming, streamed, asked, answered, failed, isOpen };
          }),
        );
      }),
    );
    expect(seen).toEqual({ streaming: false, streamed: true, asked: false, answered: true, failed: true, isOpen: true });
  });

  test("stays open for a page that was loading before it was listened to", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        const body = yield* site.stall("body");
        yield* page.evaluate(`setTimeout(() => location.assign("/stalled/body?as=page&begun"), 0); 1`);
        yield* page.until(`location.pathname === "/stalled/body" && document.querySelector("h1") !== null`);
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            const loading = yield* isSettled(act);
            yield* body.release;
            return [loading, yield* settles(act)];
          }),
        );
      }),
    );
    expect(seen).toEqual([false, true]);
  });

  test("settles on a page that was written without an end before it was listened to", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        yield* page.evaluate(`document.open(); document.write("<h1>Written</h1>"); 1`);
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            const early = yield* isSettled(act);
            const late = yield* act({ action: "wait", upTo: 20_000 });
            return [early, late.settled, yield* page.evaluate("document.readyState")];
          }),
        );
      }),
    );
    expect(seen).toEqual([false, true, "loading"]);
  });

  test("settles beside a sound that goes on loading", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        const sound = yield* site.stall("sound");
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            yield* page.evaluate(`window.sound = new Audio("/stalled/sound?as=sound&begun"); 1`);
            yield* reaches("sound", sound);
            const settled = yield* settles(act);
            const isLoading = yield* page.evaluate("sound.networkState === HTMLMediaElement.NETWORK_LOADING");
            yield* sound.release;
            return { settled, isLoading };
          }),
        );
      }),
    );
    expect(seen).toEqual({ settled: true, isLoading: true });
  });

  test("stays open for the script and for a request of a worker, and settles once the worker has ended, beside a shared worker and a service worker", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page, desk } = yield* at("/worker");
        const [script, own, last, service] = [yield* site.stall("script"), yield* site.stall("own"), yield* site.stall("last"), yield* site.stall("service")];
        const asking = `window.w = new Worker(URL.createObjectURL(new Blob(["onmessage = ({ data }) => data === 'close' ? close() : fetch(data)"]))); 1`;
        yield* page.evaluate("navigator.serviceWorker.ready.then(() => 1)");
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            yield* page.evaluate(`window.s = new Worker("/stalled/script?as=script&begun"); 1`);
            yield* reaches("script", script);
            const loading = yield* isSettled(act);
            yield* script.release;
            const loaded = yield* settles(act);
            yield* page.evaluate(`${asking}; w.postMessage(location.origin + "/stalled/own"); 1`);
            yield* reaches("own", own);
            const asked = yield* isSettled(act);
            yield* page.evaluate("w.terminate()");
            const terminated = yield* settles(act);
            yield* page.evaluate(`${asking}; w.postMessage(location.origin + "/stalled/last"); 1`);
            yield* reaches("last", last);
            yield* page.evaluate(`w.postMessage("close"); 1`);
            const closed = yield* settles(act);
            yield* page.evaluate(`window.shared = new SharedWorker("/sw.js?shared"); 1`);
            const session = yield* sessionIn(browser, "service_worker", site.origin);
            yield* browser.call("Runtime.evaluate", { expression: `fetch("/stalled/service"); 1` }, session);
            yield* reaches("service", service);
            return { loading, loaded, asked, terminated, closed, beside: yield* settles(act) };
          }),
        );
      }),
    );
    expect(seen).toEqual({ loading: false, loaded: true, asked: false, terminated: true, closed: true, beside: true });
  });

  test("settles again after a worker was ended while its script was loading", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        const script = yield* site.stall("script");
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            yield* page.evaluate(`window.w = new Worker("/stalled/script?as=script"); 1`);
            yield* reaches("script", script);
            yield* page.evaluate("w.terminate()");
            return (yield* act({ action: "wait", upTo: 20_000 })).settled;
          }),
        );
      }),
    );
    expect(seen).toBe(true);
  });

  test("stays open for the document and for a request of a frame in another process until it ends, also where the frame moves", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        const other = elsewhere(site.secondOrigin);
        const names = ["first", "left", "home", "within"] as const;
        const stalls = yield* Effect.all(Object.fromEntries(names.map((name) => [name, site.stall(name)])));
        const ends = (name: (typeof names)[number]) => stalls[name]?.release ?? Effect.die(name);
        const begins = (name: (typeof names)[number]) => Effect.flatMap(Effect.fromNullishOr(stalls[name]), (stall) => reaches(name, stall));
        const last = `[...document.querySelectorAll("iframe")].at(-1)`;
        const asks = (name: (typeof names)[number]) => Effect.andThen(page.evaluate(`${last}.contentWindow.postMessage("/stalled/${name}", "*"); 1`), begins(name));
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            yield* page.evaluate(`document.body.insertAdjacentHTML("beforeend", '<iframe src="${other}/stalled/first?as=page&begun"></iframe>'); 1`);
            yield* begins("first");
            const loading = yield* isSettled(act);
            yield* ends("first");
            const loaded = yield* settles(act);
            yield* framed(page, `${other}/obeying`);
            yield* asks("left");
            const asked = yield* isSettled(act);
            yield* page.evaluate(`${last}.src = "/stalled/home?as=page&begun"; 1`);
            yield* begins("home");
            const moving = yield* isSettled(act);
            yield* ends("home");
            const moved = yield* settles(act);
            yield* framed(page, `${other}/obeying`);
            yield* asks("within");
            yield* page.evaluate(`new Promise((resolve) => { ${last}.onload = () => resolve(1); ${last}.src = "${other}/obeying?again"; })`);
            const within = yield* settles(act);
            return { loading, loaded, asked, moving, moved, within };
          }),
        );
      }),
    );
    expect(seen).toEqual({ loading: false, loaded: true, asked: false, moving: false, moved: true, within: true });
  });

  test.each([
    ["a request of a frame in another process", "elsewhere", "request", "remove()"],
    ["the document of a frame in another process", "elsewhere", "document", "remove()"],
    ["the document of a frame of the same site", "here", "document", "remove()"],
    ["the document of a frame that goes on to another one", "here", "document", `src = "/next"`],
  ] as const)("settles without an end of %s once it is gone", async (_, where, what, leaves) => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        const asked = yield* site.stall("asked");
        const origin = where === "here" ? site.origin : elsewhere(site.secondOrigin);
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            if (what === "document") yield* page.evaluate(`document.body.insertAdjacentHTML("beforeend", '<iframe src="${origin}/stalled/asked?as=page&begun"></iframe>'); 1`);
            else yield* Effect.andThen(framed(page, `${origin}/obeying`), page.evaluate(`document.querySelector("iframe").contentWindow.postMessage("/stalled/asked", "*"); 1`));
            yield* reaches("asked", asked);
            const open = yield* isSettled(act);
            yield* page.evaluate(`document.querySelector("iframe").${leaves}; 1`);
            return [open, yield* settles(act)];
          }),
        );
      }),
    );
    expect(seen).toEqual([false, true]);
  });

  test("stays open for a new document until its body has ended", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, desk } = yield* at();
        const body = yield* site.stall("body");
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const moved = yield* act({ action: "navigate", after: own, address: `${site.origin}/stalled/body?as=page&begun` });
            const looked = yield* isSettled(act);
            yield* body.release;
            return { moved: brief(moved), change: moved.change, settled: [moved.settled, looked, yield* settles(act)] };
          }),
        );
      }),
    );
    expect(seen).toEqual({ moved: ["navigated", "sent", "complete"], change: "newDocument", settled: [false, false, true] });
  });

  test.each(["the page", "a worker of it", "a frame in another process", "its service worker"] as const)("keeps a wait that the site answers %s with, so the next click stays back", async (asker) => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page, desk, effects } = yield* at();
        const address = `${site.origin}/controls/limited?after=600`;
        if (asker === "a frame in another process") yield* framed(page, `${elsewhere(site.secondOrigin)}/obeying`);
        if (asker === "its service worker") yield* page.evaluate(`navigator.serviceWorker.register("/sw.js", { scope: "/" }).then(() => navigator.serviceWorker.ready).then(() => 1)`);
        const asks = {
          "the page": page.evaluate(`fetch("${address}").then(() => 1)`),
          "a worker of it": page.evaluate(`new Promise((resolve) => { window.w = new Worker(URL.createObjectURL(new Blob(["fetch('${address}').then(() => postMessage(1))"]))); w.onmessage = () => resolve(1); })`),
          "a frame in another process": page.evaluate(`document.querySelector("iframe").contentWindow.postMessage("${address}", "*"); 1`),
          "its service worker": Effect.flatMap(sessionIn(browser, "service_worker", site.origin), (session) => browser.call("Runtime.evaluate", { expression: `fetch("${address}").then(() => 1)`, awaitPromise: true }, session)),
        };
        return yield* desk(({ act, session: own, journal }) =>
          Effect.gen(function* () {
            const first = yield* act(click(own));
            yield* asks[asker];
            const isKept = yield* Effect.isSuccess(waitFor("until the wait is kept", Effect.result(journal.cooled(session.account, site.origin)), Result.isFailure, Duration.seconds(10)));
            const next = yield* told(act(click(first.id)));
            return { first: brief(first), isKept, next: brief(next), asks: next.next.kind, count: yield* effects };
          }),
        );
      }),
    );
    expect(seen).toEqual({ first: works, isKept: true, next: ["CoolingDown", "not-started"], asks: "wait_until", count: 1 });
  });

  test("keeps a wait that the site answers a worker with after the page came back from the history", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk, effects } = yield* at();
        const asks = page.evaluate(`w.postMessage("${site.origin}/controls/limited?after=600"); 1`);
        yield* page.evaluate(`window.w = new Worker(URL.createObjectURL(new Blob(["onmessage = ({ data }) => fetch(data)"]))); addEventListener("pageshow", ({ persisted }) => void (window.isBack = persisted)); 1`);
        return yield* desk(({ act, session: own, journal }) =>
          Effect.gen(function* () {
            const first = yield* act(click(own));
            yield* page.evaluate(`setTimeout(() => location.assign("/open"), 0); 1`);
            yield* page.until(`location.pathname === "/open" && document.readyState === "complete"`);
            yield* page.evaluate("setTimeout(() => history.back(), 0); 1");
            yield* page.until("window.isBack === true");
            const isKept = yield* Effect.isSuccess(waitFor("until the wait is kept", Effect.andThen(asks, Effect.result(journal.cooled(session.account, site.origin))), Result.isFailure, Duration.seconds(10)));
            return { first: brief(first), isKept, next: brief(yield* told(act(click(first.id)))), count: yield* effects };
          }),
        );
      }),
    );
    expect(seen).toEqual({ first: works, isKept: true, next: ["CoolingDown", "not-started"], count: 1 });
  });

  test("settles after a page has sent 8 MiB between two calls", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        const host = yield* echo;
        return yield* desk(({ act }) =>
          Effect.gen(function* () {
            const posted = yield* page.evaluate(larges["a post of 8 MiB"].script(host));
            return [posted, yield* settles(act)];
          }),
        );
      }),
    );
    expect(seen).toEqual([true, true]);
  });

  test("listens again after a crash and a reload, and settles after the crash of a frame", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page, desk, effects } = yield* at("/controls", fresh);
        const asked = yield* site.stall("asked");
        const other = elsewhere(site.secondOrigin);
        yield* framed(page, `${other}/obeying`);
        return yield* desk(({ act, session: own, journal, thaws }) =>
          Effect.gen(function* () {
            const first = yield* act(click(own));
            yield* page.evaluate(`document.querySelector("iframe").contentWindow.postMessage("/stalled/asked", "*"); 1`);
            yield* reaches("asked", asked);
            const open = yield* isSettled(act);
            yield* crashes(browser, yield* sessionIn(browser, "iframe", other));
            const settled = yield* settles(act);
            yield* crashes(browser, page.sessionId);
            yield* browser.call("Page.reload", {}, page.sessionId);
            yield* page.until(`document.readyState === "complete"`);
            yield* page.evaluate(`fetch("/controls/limited?after=600").then(() => 1)`);
            const isKept = yield* Effect.isSuccess(waitFor("until the wait is kept", Effect.result(journal.cooled(session.account, site.origin)), Result.isFailure, Duration.seconds(10)));
            const next = yield* told(act(click(first.id)));
            yield* thaws;
            return { open, settled, isKept, next: brief(next), again: brief(yield* told(act(click(first.id)))), count: yield* effects };
          }),
        );
      }),
    );
    expect(seen).toEqual({ open: false, settled: true, isKept: true, next: ["CoolingDown", "not-started"], again: works, count: 2 });
  });

  test("sends nothing to a tab that crashed before it was listened to, and works after a reload", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { browser, page, tab, root, effects } = yield* at("/controls", fresh);
        yield* crashes(browser, page.sessionId);
        return yield* seated(tab, { root }, ({ runner, session: own }) =>
          Effect.gen(function* () {
            const act = yield* runner();
            const refused = yield* told(act(click(own)));
            yield* browser.call("Page.reload", {}, page.sessionId);
            yield* page.until(`document.readyState === "complete"`);
            const count = yield* effects;
            return { refused: brief(refused), count, again: brief(yield* told(act(click(own)))) };
          }),
        );
      }),
    );
    expect(seen).toEqual({ refused: ["SessionUnavailable", "not-started"], count: 0, again: works });
  });

  test("is listened to for as long as the scope of its runner is open", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { browser, page, desk } = yield* at();
        const events = yield* browser.events;
        const heard = Effect.gen(function* () {
          yield* PubSub.takeUpTo(events, Number.POSITIVE_INFINITY);
          yield* page.evaluate(`fetch("/open/status").then((response) => response.text()).then(() => 1)`);
          return (yield* PubSub.takeUpTo(events, Number.POSITIVE_INFINITY)).filter(({ method }) => method === "Network.requestWillBeSent").length;
        });
        const during = yield* desk(({ act }) => Effect.andThen(act({ action: "snapshot" }), heard));
        return [during, yield* heard];
      }),
    );
    expect(seen).toEqual([1, 0]);
  });

  test("lets every worker run that starts while the scope of its runner closes", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        const starts = `window.ran = 0; window.all = Array.from({ length: 30 }, () => Object.assign(new Worker(URL.createObjectURL(new Blob(["postMessage(1)"]))), { onmessage: () => ran++ })); 1`;
        yield* desk(({ act }) => Effect.andThen(act({ action: "snapshot" }), page.evaluate(starts)));
        return yield* Effect.isSuccess(page.until("ran === 30"));
      }),
    );
    expect(seen).toBe(true);
  });
});
