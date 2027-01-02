import { afterAll, describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import type { AuthorInput, AuthorNext, AuthorTarget, PageDialog, PageStructure } from "@ownmcp.dev/contracts/authoring";
import { makeDispatcher, settingsOf } from "@ownmcp.dev/core/dispatcher";
import { ExecutorLease, fixedLease } from "@ownmcp.dev/core/executor";
import { memoryCustodian } from "@ownmcp.dev/core/redact";
import { FixtureSite, type Hold } from "@ownmcp.dev/fixture-site";
import { Context, Deferred, Duration, Effect, Fiber, Layer, ManagedRuntime, Option, PubSub, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import { layerZones } from "../../core/schedule.ts";
import { always, limitsOf, send, session, site as answers, writeBinding } from "../../core/test/dispatch.ts";
import { makeOrigin } from "../../core/test/origin.ts";
import { focusing } from "../authoring/actions.ts";
import { bind, type World, worldOf } from "../authoring/binding.ts";
import { copyLimits, copyOf, type PageCopy, readCopy } from "../authoring/copy.ts";
import { makeMarks } from "../authoring/marks.ts";
import type { PathFor } from "../authoring/path.ts";
import { pathTo } from "../pointer/path.ts";
import type { Runner, Tab } from "../authoring/runner.ts";
import { makeRedacted } from "../authoring/snapshot.ts";
import { makeTaught, type Taught } from "../authoring/taught.ts";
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

const copied = (tab: Tab, teaches: (taught: Taught) => void = () => undefined, around: (world: World) => World = (world) => world) =>
  Effect.scoped(
    Effect.gen(function* () {
      const bound = yield* bind(tab);
      const world = yield* worldOf(bound);
      const taught = makeTaught();
      const read = yield* readCopy({ bound, world: around(world) });
      teaches(taught);
      const { copy } = yield* copyOf(read, yield* makeRedacted({ required: ["session"], custodians: Effect.succeed([memoryCustodian("session", [{ value: secret, identified: true }])]), marks: makeMarks(), taught }));
      return copy;
    }),
  );

const rebuilt = (copy: Pick<PageCopy, "nodes" | "styles">) => `(() => {
  const { nodes, styles } = ${JSON.stringify(copy)};
  const html = document.createElement("html");
  const above = [html];
  for (const { depth, text, tag, style, attributes } of nodes) {
    const node = text !== undefined ? document.createTextNode(text) : depth === 0 ? html : document.createElement(tag);
    if (text === undefined) for (const [name, value] of Object.entries(attributes)) if (name !== "style" && !name.startsWith("on")) node.setAttribute(name, value);
    if (text === undefined) Object.assign(node.style, styles[style]);
    if (depth > 0) above[depth - 1].append(node);
    above[depth] = node;
  }
  document.documentElement.replaceWith(html);
  return document.body.innerText;
})()`;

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
    expect(seen).toEqual({ told: [["delivered", "sent", isWhole], ["delivered", "sent", true]], closed: ["lost", "ended"], isDone: true, other: 2, count: 2 });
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

  test.each(["in front", "behind another tab"] as const)("reaches a menu and a button that show only under the pointer, %s", async (place) => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page, desk } = yield* at();
        const html = `<style>.items { display: none } .menu:hover .items { display: block } .row button { visibility: hidden } .row:hover button { visibility: visible }</style>
<div class="menu" style="width: 200px"><button id="open">Menu</button><div class="items"><button id="item">Archive</button></div></div><div class="row" style="width: 300px; height: 60px; margin-top: 100px">Anna <button id="delete">Delete</button></div>`;
        yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}; window.hits = []; for (const type of ["mousemove", "click"]) document.addEventListener(type, (event) => event.isTrusted && hits.push(type + " " + event.target.id)); 1`);
        if (place === "behind another tab") {
          const other = yield* opened(browser, site.secondOrigin);
          yield* browser.call("Target.activateTarget", { targetId: other.targetId });
          yield* page.until(`document.visibilityState === "hidden"`);
        }
        const button = (name: string): AuthorTarget => ({ role: "button", name });
        return yield* desk(({ act, session: own, entries }) =>
          Effect.gen(function* () {
            const missed = yield* told(act({ action: "click", after: own, target: button("Archive") }));
            const opens = yield* act({ action: "hover", after: own, target: button("Menu") });
            const item = yield* act({ action: "click", after: opens.id, target: button("Archive") });
            const row = yield* act({ action: "hover", after: item.id, target: { selector: ".row" } });
            const removed = yield* act({ action: "click", after: row.id, target: button("Delete") });
            return { answers: [missed, opens, item, row, removed].map(brief), hits: yield* page.evaluate("hits.join()"), kept: (yield* entries(opens.capture.id)).slice(1, 2).map(({ kind, detail }) => [kind, detail]) };
          }),
        );
      }),
    );
    expect(seen).toEqual({ answers: [["TargetMissing", "not-started"], works, works, works, works], hits: "mousemove open,mousemove item,click item,mousemove ,mousemove delete,click delete", kept: [["hover", { role: "button", name: "Menu", selector: `button[id="open"]` }]] });
  });

  test("ends a click while the person turns to another tab, and the next click arrives once", async () => {
    const pathFor: PathFor = ({ target: { left, top } }) => Effect.succeed({ steps: [{ x: 0, y: 0, at: 0 }, ...Array.from({ length: 60 }, (_, index) => ({ x: Math.round((left + 10) * (index + 1) / 60), y: Math.round((top + 10) * (index + 1) / 60), at: 50 * (index + 1) }))], rest: 0, hold: 0 });
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page, desk } = yield* at();
        yield* page.evaluate(`document.body.innerHTML = '<button id="go" style="position:fixed;left:300px;top:200px;width:160px;height:44px">Go</button>'; window.moves = 0; window.hits = 0; document.onmousemove = () => moves += 1; go.onclick = () => hits += 1; 1`);
        const other = yield* opened(browser, site.secondOrigin);
        return yield* desk(({ runner, session: own }) =>
          Effect.gen(function* () {
            const act = yield* runner({ pathFor });
            const clicking = yield* Effect.forkChild(told(act(click(own, "#go"))));
            yield* page.until("moves > 3");
            yield* browser.call("Target.activateTarget", { targetId: other.targetId });
            const first = Option.getOrUndefined(yield* Effect.timeoutOption(Fiber.join(clicking), Duration.seconds(35)));
            if (first === undefined) return "still on its way";
            const next = brief(yield* told(act(click(String(Reflect.get(first, "id")), "#go"))));
            return { next, isCounted: (yield* page.evaluate("hits")) === [brief(first), next].filter(([outcome]) => outcome === "delivered").length };
          }),
        );
      }),
    );
    expect(seen).toEqual({ next: works, isCounted: true });
  });

  const asking: ReadonlyArray<readonly [what: string, script: string, read: unknown, dialogs: ReadonlyArray<PageDialog>, next: AuthorNext["kind"]]> = [
    ["an alert", `alert("Saved")`, "undefined", [{ kind: "alert", answer: "confirmed", text: "Saved" }], "continue"],
    ["a confirm", `confirm("Delete?")`, "false", [{ kind: "confirm", answer: "cancelled", text: "Delete?" }], "look_first"],
    ["a prompt", `prompt("Name?", "Anna")`, "null", [{ kind: "prompt", answer: "cancelled", text: "Name?" }], "look_first"],
    ["an alert that Chrome shows whole", `alert("a b ".repeat(2560).slice(1))`, "undefined", [{ kind: "alert", answer: "confirmed", text: "a b ".repeat(2560).slice(1, 2001) }], "continue"],
    ["an alert that Chrome cuts", `alert("a b ".repeat(2560) + "c")`, "undefined", [{ kind: "alert", answer: "confirmed" }], "continue"],
    ["two in a row", `[alert("One"), confirm("Two")][1]`, "false", [{ kind: "alert", answer: "confirmed", text: "One" }, { kind: "confirm", answer: "cancelled", text: "Two" }], "look_first"],
  ];

  test.each(asking)("answers %s that a click opens, and the page goes on", async (_, script, read, dialogs, next) => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        yield* page.evaluate(`document.body.innerHTML = '<button id="asks">Ask</button>'; window.reads = []; asks.onclick = () => void reads.push(String(${script})); 1`);
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const receipt = yield* act(click(own, "#asks"));
            return { receipt: brief(receipt), dialogs: receipt.dialogs, next: receipt.next.kind, reads: yield* page.evaluate("reads.join()") };
          }),
        );
      }),
    );
    expect(seen).toEqual({ receipt: works, dialogs, next, reads: read });
  });

  test("keeps the page with unsaved input, hears a dialog between two actions and the request before a question, and ends a page that asks for ever", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, desk } = yield* at();
        yield* page.evaluate(`document.body.innerHTML = '<textarea id="draft"></textarea><button id="later">Later</button><button id="sends">Send</button><button id="floods">Flood</button>'; window.reads = [];
          onbeforeunload = (event) => event.preventDefault();
          later.onclick = () => void setTimeout(() => reads.push(confirm("Later?")), 1500);
          sends.onclick = () => { fetch("/controls?before"); reads.push(confirm("Sent?")); };
          floods.onclick = () => { for (let turn = 0; turn < 20; turn += 1) confirm("Again?"); reads.push("free"); }; 1`);
        return yield* desk(({ act, session: own, entries }) =>
          Effect.gen(function* () {
            const typed = yield* act({ action: "type", after: own, target: { selector: "#draft" }, text: "hello" });
            const left = yield* act({ action: "navigate", after: typed.id, address: `${site.origin}/controls?next` });
            const draft = yield* page.evaluate(`document.querySelector("#draft").value`);
            const later = yield* act(click(left.id, "#later"));
            yield* page.until("reads.length === 1");
            const look = yield* act({ action: "snapshot" });
            const sends = yield* act(click(later.id, "#sends"));
            const floods = yield* act(click(sends.id, "#floods"));
            return {
              left: [left.dialogs?.map(({ kind, answer }) => [kind, answer]), left.next.kind, draft],
              later: [later.dialogs, look.dialogs],
              sends: [brief(sends), sends.dialogs, pathsIn(yield* entries(sends.capture.id), site.origin)],
              floods: [floods.dialogs?.length, floods.cause, floods.next.kind],
              reads: yield* page.evaluate("reads.join()"),
            };
          }),
        );
      }),
    );
    expect(seen).toEqual({
      left: [[["beforeunload", "stayed"]], "look_first", "hello"],
      later: [undefined, [{ kind: "confirm", answer: "cancelled", text: "Later?" }]],
      sends: [works, [{ kind: "confirm", answer: "cancelled", text: "Sent?" }], ["/controls?before"]],
      floods: [8, { _tag: "TooManyDialogs" }, "look_first"],
      reads: "false,false,free",
    });
  });

  const rooms = `<aside><ul><li><button>Alice Ng</button></li><li><button>Bob Ito</button></li></ul></aside>
<main><h2 id="who">Alice Ng</h2><p id="log">Hi</p><button id="send">Send</button></main>
<section aria-label="Notes"><button id="note">Send</button></section>
<ul id="people">${[1, 2, 3].map((number) => `<li><a href="/in/${number}?key=k${number}">Member</a> <span>${number} min ago</span> <em>Engineer</em> <button id="c${number}">Connect</button></li>`).join("")}</ul>
<div id="cards">${["Anna", "Ben"].map((person) => `<div><div><b>${person}</b></div><div><button id="to${person}">Message</button></div></div>`).join("")}</div>
<div id="grid">${["Anna", "Ben"].map((person) => `<b>${person}</b><button id="by${person}">Follow</button>`).join("")}</div>
<div id="picks">${["Anna", "Ben"].map((person) => `<button id="of${person}">Pick</button> ${person} `).join("")}</div>`;
  const asked = `event.target.closest("li")?.querySelector("a")?.getAttribute("href").replace(/[?].*/, "") ?? event.target.id + " " + who.textContent`;

  const meant: ReadonlyArray<readonly [what: string, name: string, nth: number, change: string, when: "before" | "moving" | "pressing", reached: string]> = [
    ["the second of two with one name", "Send", 1, "", "before", "note Alice Ng"],
    ["a row whose clock went on", "Connect", 1, `people.children[1].querySelector("span").textContent = "9 min ago"`, "before", "/in/2"],
    ["a row that moved up", "Connect", 2, `people.children[0].remove()`, "before", "/in/3"],
    ["a row that got a button under the pointer", "Connect", 1, `people.children[1].querySelector("em").insertAdjacentHTML("afterend", "<button>More</button>")`, "moving", "/in/2"],
    ["a row that took the links of the next one", "Connect", 0, `people.children[0].querySelector("a").setAttribute("href", "/in/2"); people.children[1].remove()`, "before", ""],
    ["a row that took the text of another person", "Connect", 0, `people.children[0].querySelector("em").textContent = "Designer"`, "before", ""],
    ["a row that took the clock of the next one", "Connect", 0, `people.children[0].querySelector("span").textContent = "2 min ago"`, "before", ""],
    ["the second of two plain cards", "Message", 1, "", "before", "toBen Alice Ng"],
    ["a plain card that was used again for another person", "Message", 0, `cards.querySelector("b").textContent = "Carl"`, "before", ""],
    ["the second of two beside their names while the first name changed", "Follow", 1, `grid.querySelector("b").textContent = "Carl"`, "before", "byBen Alice Ng"],
    ["another person before it in one parent", "Follow", 0, `grid.querySelector("b").textContent = "Carl"`, "before", ""],
    ["another person after it in one parent", "Pick", 0, `picks.childNodes[1].data = " Carl "`, "before", ""],
    ["a row that came with a second button of its name", "Bob Ito", 0, `document.body.insertAdjacentHTML("beforeend", "<div role=button>Bob Ito</div>")`, "before", ""],
    ["a row that went with the second button of its name", "Send", 0, `note.remove()`, "before", ""],
    ["a button that was drawn anew", "Send", 0, `send.replaceWith(send.cloneNode(true))`, "before", ""],
    ["a button with another name", "Alice Ng", 0, `document.querySelector("aside button").setAttribute("aria-label", "Delete")`, "before", ""],
    ["another conversation at another address", "Send", 0, `history.pushState({}, "", "/thread/bob"); who.textContent = "Bob Ito"`, "before", ""],
    ["another address under the same heading", "Send", 0, `history.pushState({}, "", "/thread/bob")`, "before", ""],
    ["another heading at the same address", "Connect", 0, `who.textContent = "Bob Ito"`, "before", ""],
    ["another name of the region", "Send", 1, `document.querySelector("section").setAttribute("aria-label", "Messages")`, "before", ""],
    ["another conversation under the moving pointer", "Send", 0, `who.textContent = "Bob Ito"`, "moving", ""],
    ["another conversation in the press itself", "Send", 0, `who.textContent = "Bob Ito"`, "pressing", ""],
  ];

  test.each(meant)("presses by its number only the meant element: %s", async (_, name, nth, change, when, reached) => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        const event = { before: "", moving: "mousemove", pressing: "pointerdown" }[when];
        yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(rooms)}; window.reached = [];
          const changes = () => { ${change} };
          if (${JSON.stringify(event)} !== "") addEventListener(${JSON.stringify(event)}, changes, { capture: true, once: true });
          window.changes = changes;
          for (const type of ["mousedown", "click"]) document.addEventListener(type, (event) => event.target.matches("button") && reached.push(type + " " + (${asked}))); 1`);
        return yield* desk(({ act, session: own, entries }) =>
          Effect.gen(function* () {
            const list = (yield* act({ action: "snapshot" })).structure?.elements ?? [];
            const ref = list.filter((element) => element.name === name && element.role === "button")[nth]?.ref ?? "none";
            if (when === "before") yield* page.evaluate("changes(); 1");
            const answer = (yield* told(act({ action: "click", after: own, target: { ref } }))) as { readonly outcome?: string; readonly cause?: { readonly _tag: string }; readonly refused?: { readonly _tag: string }; readonly dispatch: string; readonly structure?: PageStructure; readonly capture?: { readonly id: string } };
            const detail = answer.capture === undefined ? undefined : (yield* entries(answer.capture.id)).find(({ kind }) => kind === "click")?.detail;
            return { reached: yield* page.evaluate("reached.join()"), cause: (answer.cause ?? answer.refused)?._tag, dispatch: answer.dispatch, hasList: answer.structure?.elements.some(({ ref: fresh }) => fresh !== undefined && fresh !== ref) === true, isStored: JSON.stringify(detail ?? {}).includes(ref) };
          }),
        );
      }),
    );
    expect(seen).toEqual(reached === "" ? { reached: "", cause: "TargetMissing", dispatch: "not-started", hasList: true, isStored: false } : { reached: `mousedown ${reached},click ${reached}`, cause: undefined, dispatch: "sent", hasList: false, isStored: false });
  });

  test("records the surroundings of a pressed element without a part of a credential, a text that an action typed, the words of an editor and hidden text", async () => {
    const detail = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        const long = (length: number) => "word ".repeat(length / 5);
        const extra = `<div contenteditable>Draft for Eve</div><textarea>Letter to Eve</textarea><i hidden>Unseen one</i><i style="visibility:hidden">Unseen two</i>`;
        const html = `<h1>${long(1990)}${secret}</h1><h2>Shown <span contenteditable>Title by hand</span><i hidden>Unseen three</i></h2><section aria-labelledby="by"><p id="by">Region <span contenteditable>Named by hand</span></p><ul><li>First ${long(190)}${secret} <b>harbour lights</b> ${extra} <button>Copy</button></li><li>Second <button>Copy</button></li></ul></section><input id="search">`;
        yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}; 1`);
        return yield* desk(({ act, session: own, entries }) =>
          Effect.gen(function* () {
            const { id } = yield* act({ action: "type", after: own, target: { selector: "#search" }, text: "harbour lights" });
            const ref = (yield* act({ action: "snapshot" })).structure?.elements.find(({ name }) => name === "Copy")?.ref ?? "none";
            const clicked = yield* act({ action: "click", after: id, target: { ref } });
            return (yield* entries(clicked.capture.id)).find(({ kind }) => kind === "click")?.detail;
          }),
        );
      }),
    );
    const said = JSON.stringify(detail);
    expect([secret.slice(0, 4), "harbour", "Eve", "by hand", "Unseen"].filter((text) => said.includes(text))).toEqual([]);
    expect([Reflect.get(Object(detail), "region"), said.includes("First word"), said.includes("[redacted"), said.includes("Shown")]).toEqual(["region Region", true, true, true]);
  });

  test("keeps the surroundings of a pressed element in the recording, and takes numbers from the last list alone", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(rooms)}; window.pressed = 0; people.addEventListener("click", () => pressed += 1); 1`);
        return yield* desk(({ act, session: own, entries }) =>
          Effect.gen(function* () {
            const numbers = (structure?: PageStructure) => structure?.elements.flatMap(({ name, ref }) => (name === "Connect" && ref !== undefined ? [ref] : [])) ?? [];
            const first = numbers((yield* act({ action: "snapshot" })).structure);
            const second = numbers((yield* act({ action: "snapshot" })).structure);
            const old = yield* told(act({ action: "click", after: own, target: { ref: first[1] ?? "" } }));
            const third = numbers(Reflect.get(old, "structure") as PageStructure);
            const before = yield* told(act({ action: "click", after: own, target: { ref: second[1] ?? "" } }));
            const fourth = numbers(Reflect.get(before, "structure") as PageStructure);
            const pressed = yield* act({ action: "click", after: own, target: { ref: fourth[1] ?? "" } });
            return { answers: [old, before, pressed].map(brief), isNew: new Set([...first, ...second, ...third, ...fourth]).size, pressed: yield* page.evaluate("pressed"), detail: (yield* entries(pressed.capture.id)).find(({ kind }) => kind === "click")?.detail };
          }),
        );
      }),
    );
    const refused = ["TargetMissing", "not-started"];
    expect(seen).toEqual({ answers: [refused, refused, works], isNew: 12, pressed: 1, detail: { role: "button", name: "Connect", selector: `button[id="c2"]`, heading: "Alice Ng", row: "Member 2 min ago Engineer Connect", links: "/in/2" } });
  });

  test("scrolls the part under the middle or the one that is named, by the wheel, and says when a list that loads more is at its end", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        const cards = (kind: string, count: number) => Array.from({ length: count }, (_, index) => `<p style="height: 100px; margin: 0">${kind} ${index}</p>`).join("");
        const html = `<aside style="position: fixed; inset: 0 auto 0 0; width: 150px; overflow: auto">${cards("Side", 40)}</aside><main style="position: fixed; inset: 0 0 0 150px; overflow: auto">${cards("Card", 20)}</main>`;
        yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}; window.wheels = []; window.more = false;
          const main = document.querySelector("main");
          document.addEventListener("wheel", (event) => event.isTrusted && wheels.push(Math.sign(event.deltaY)));
          main.addEventListener("scroll", () => {
            if (more || main.scrollTop + main.clientHeight < main.scrollHeight - 2) return;
            more = true;
            fetch("/controls").then((answer) => answer.text()).then(() => main.insertAdjacentHTML("beforeend", ${JSON.stringify(cards("Late", 20))}));
          }); 1`);
        const tops = page.evaluate(`[...document.querySelectorAll("main, aside")].map(({ scrollTop, clientHeight }) => Math.round(10 * scrollTop / clientHeight) / 10).join()`);
        return yield* desk(({ act, session: own }) =>
          Effect.gen(function* () {
            const first = yield* act({ action: "scroll", after: own, direction: "down" });
            const places = [yield* tops];
            const side = yield* act({ action: "scroll", after: first.id, target: { selector: "aside" }, direction: "down" });
            places.push(yield* tops);
            const back = yield* act({ action: "scroll", after: side.id, direction: "up" });
            places.push(yield* tops);
            const wheels = yield* page.evaluate("wheels.join()");
            let [after, atEnd, endsBeforeMore] = [back.id, false, false];
            for (let turn = 0; turn < 20 && !atEnd; turn += 1) {
              const turned = yield* act({ action: "scroll", after, direction: "down" });
              [after, atEnd] = [turned.id, turned.atEnd === true];
              endsBeforeMore ||= atEnd && (yield* page.evaluate(`document.querySelectorAll("main p").length`)) === 20;
            }
            const last = (yield* act({ action: "snapshot" })).structure?.elements.some(({ name }) => name === "Late 19");
            return { answers: [first, side, back].map(brief), ends: [first.atEnd, side.atEnd, back.atEnd], places, wheels, atEnd, endsBeforeMore, last };
          }),
        );
      }),
    );
    expect(seen).toEqual({ answers: [works, works, works], ends: [false, false, true], places: ["0,1", "1,1", "1,0"], wheels: "1,1,-1", atEnd: true, endsBeforeMore: false, last: true });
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
                  String(Reflect.get(params ?? {}, "functionDeclaration")).startsWith("function areaInPage") ? Effect.tap(browser.call(method, params, sessionId, within), () => Effect.orDie(Effect.andThen(page.evaluate(`location.reload()`), page.until(`performance.getEntriesByType("navigation")[0].type === "reload" && document.readyState === "complete"`)))) : browser.call(method, params, sessionId, within),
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

  test.each([
    ["arrives in a frame of the same origin", "", ["delivered", "sent"], 1],
    ["is stopped in a frame of the same origin once the page around it changed", `inner.contentWindow.addEventListener("pointermove", () => void (who.textContent = "Bob Ito"), { once: true })`, ["notSent", "not-started"], 0],
    ["is unknown where the page takes every event first", `for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) inner.contentWindow.addEventListener(type, (event) => event.stopImmediatePropagation(), { capture: true })`, ["OutcomeUnknown", "unknown"], 0],
  ] as const)("says that a press %s", async (_, change, answer, hits) => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        yield* page.evaluate(`document.body.innerHTML = '<h2 id="who">Alice Ng</h2><div style="height:40px"></div><iframe id="inner" style="margin-left:30px;border:5px solid;padding:9px;transform:scale(.8);width:300px;height:100px" srcdoc="<form name=defaultView hidden></form><button style=position:fixed;inset:0>Send</button>"></iframe>'; window.hits = 0; ${framesOf("document")}`);
        yield* page.evaluate(`inner.contentDocument.addEventListener("click", () => hits += 1); ${change}; 1`);
        return yield* desk(({ act, session: own }) => Effect.gen(function* () {
          const receipt = yield* told(act(click(own, "#inner")));
          return { answer: brief(receipt).slice(0, 2), hits: yield* page.evaluate("hits") };
        }));
      }),
    );
    expect(seen).toEqual({ answer: [...answer], hits });
  });

  const scattered = (seed: number): PathFor => {
    let state = seed;
    const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
    return ({ target: { left, top, width, height } }) => Effect.sync(() => ({ steps: [{ x: Math.round(left + random() * width), y: Math.round(top + random() * height), at: 0 }], rest: 0, hold: 0 }));
  };

  const personal = (seed: number): PathFor => (press) => Effect.sync(() => pathTo({ ...press, habits: seed, seed, used: [] }));

  const cross = `<span id="x" style="position:absolute;top:0;right:0;width:45%;height:100%"`;

  test.each([
    ["holds an x with a name", "", `${cross} role="button" aria-label="Close"></span>`, "", "", "go"],
    ["holds an x without a name", "", `${cross} role="button"></span>`, "", "", "go"],
    ["holds an x that only listens", "", `${cross}></span>`, "", "", "go"],
    ["has round corners", "border-radius:50%", "", "", "", "go"],
    ["is covered on one side of its middle", "", "", `<div id="over" style="position:absolute;left:188px;top:0;width:200px;height:200px"></div>`, "", "go"],
    ["moves with its x under the pointer", "", `${cross}></span>`, "", `addEventListener("pointermove", () => { if (!hasMoved) go.style.left = go.offsetLeft === 100 ? "170px" : "100px"; hasMoved = true; })`, "go"],
    ["has four pixels on each side", "width:4px;height:4px;border:0;padding:0", "", "", "", "go"],
    ["is covered in its middle", "", "", `<div id="over" style="position:absolute;left:170px;top:70px;width:20px;height:24px"></div>`, "", ""],
  ])("presses the button itself from every random place when it %s", async (_, style, inside, beside, change, reached) => {
    const seeds = Array.from({ length: 8 }, (_, index) => 7_919 * (index + 1));
    const ways = [...seeds.slice(0, 3).map(personal), ...seeds.map(scattered)];
    const seen = await run(
      Effect.gen(function* () {
        const { page, desk } = yield* at();
        yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(`<button id="go" style="position:absolute;left:100px;top:60px;width:160px;height:44px;${style}">${inside}</button>${beside}`)}; window.hits = []; window.hasMoved = false; document.onclick = (event) => { hits.push(event.composedPath()[0].id); hasMoved = false; }; ${change}; 1`);
        return yield* desk(({ runner, session: own }) =>
          Effect.gen(function* () {
            const causes: Array<unknown> = [];
            let after = own;
            for (const pathFor of ways) {
              const receipt = yield* Effect.scoped(Effect.flatMap(runner({ pathFor }), (act) => act(click(after, "#go"))));
              after = receipt.id;
              causes.push(receipt.cause?._tag);
            }
            return { causes, hits: yield* page.evaluate("hits.join()") };
          }),
        );
      }),
    );
    expect(seen).toEqual(reached === "" ? { causes: ways.map(() => "TargetCovered"), hits: "" } : { causes: ways.map(() => undefined), hits: ways.map(() => reached).join() });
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
              answers.push({ structure: { ...structure, elements: structure?.elements.map(({ ref: _, ...element }) => element) }, told: outcomes, hits: yield* page.evaluate("hits.length"), value: yield* page.evaluate(`document.querySelector("#field").value`) });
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

  test("copies a page whose copy reads as the page itself, with each name of an attribute and no value of a field", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, tab, browser, site } = yield* at();
        const body = `<style>.loud { text-transform: uppercase } .gone { display: none } .pale { visibility: hidden }</style><main><h1 class="loud">Jobs in town</h1><p>One   two<br>three <b>four</b> <i>five</i></p><p class="gone">Nobody reads this</p><p class="pale">Nor this <em style="visibility:visible">but this</em></p><pre>a  b\n  c</pre><table><tr><td>Left</td><td>Right</td></tr></table><div style="white-space:pre-line">first\nsecond   third</div><div style="display:flex"><span>x</span><span>y</span></div><ul><li data-kind="row" aria-label="Row one">Item</li></ul><select><option>Red</option><option selected>Blue</option></select></main><form><input name="city" value="Written before"><textarea>Draft of a letter</textarea><x-field value="Kept by a part" aria-valuetext="Said by a part"></x-field><button value="press">Go</button><div contenteditable>Words of a person</div></form>`;
        yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(body)}; document.querySelector("input").value = "Written by hand"; 1`);
        const copy = yield* copied(tab);
        const names = yield* page.evaluate(`JSON.stringify([...document.querySelectorAll("*")].map((element) => element.getAttributeNames()))`);
        const before = yield* page.evaluate(`document.querySelector("form").remove(); document.body.innerText`);
        const other = yield* opened(browser, site.origin);
        const { styles, nodes } = copy;
        const from = nodes.findIndex((node) => "tag" in node && node.tag === "form");
        const until = nodes.findIndex(({ depth }, index) => index > from && depth <= (nodes[from]?.depth ?? 0));
        const after = yield* other.evaluate(rebuilt({ styles, nodes: nodes.filter((_, index) => index < from || (until > 0 && index >= until)) }));
        return { copy, names, before, after };
      }),
    );
    const said = JSON.stringify(seen.copy);
    expect(seen.after).toEqual(seen.before);
    expect(JSON.stringify(seen.copy.nodes.flatMap((node) => ("tag" in node ? [Object.keys(node.attributes)] : [])))).toEqual(String(seen.names));
    expect(said.includes(`"value":"press"`)).toBe(true);
    expect([String(seen.before).includes("JOBS IN TOWN"), String(seen.before).includes("Nobody"), said.includes("Nobody reads this"), seen.copy.cut]).toEqual([true, false, true, false]);
    expect(["Written before", "Written by hand", "Kept by a part", "Said by a part", "Draft of a letter", "Words of a person"].filter((text) => said.includes(text))).toEqual([]);
  });

  test("copies no credential of the page, also one that its tags part or its names alone give away, and no text that an action typed", async () => {
    const named = ["Zebra", "crossing", "north"].join("-");
    const code = ["48", "12", "93"].join("");
    const card = [7, 3, 7].join("");
    const late = ["k9Wq", "73LmZx", "0pTb"].join("");
    const said = await run(
      Effect.gen(function* () {
        const { page, tab } = yield* at();
        const middle = Math.floor(secret.length / 2);
        const body = `<p title="${secret}">Key ${secret}</p><p>Learnt ${late}</p><p>Your code ${[...code].map((digit) => `<b>${digit}</b>`).join(" ")} is right</p><p>Again<b>${code.slice(0, 3)}</b><b>${code.slice(3)}</b>now</p><p>api_key: <b>${named}x</b></p><p>CVV <b>${card}</b></p><dl><dt>Password</dt><dd>${named}y</dd></dl><p><b>${secret.slice(0, middle)}</b> <b>${secret.slice(middle)}</b></p><meta name="csrf-token" content="${named}"><i data-csrf="${named}"></i><p>api_key: <!-- -->${named}</p><p>api_key: ${named.slice(0, 6)}<!-- -->${named.slice(6)}z of mine</p><p>${secret.slice(0, 14)}<b>${secret.slice(14)}</b></p><p>Results for harbour lights</p><p>Back to har<b>bour lights</b></p><div data-state='{"viewOnce":true,"pad":"${"word ".repeat(14_000)}"}'><p>Seen much later</p></div><div data-view-once="true"><p>Seen one time</p></div><div id="open"></div>`;
        yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(body)}; document.querySelector("#open").attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(`<p>Inside ${secret}</p>`)}; 1`);
        return JSON.stringify(yield* copied(tab, (taught) => {
          taught.types("harbour lights");
          taught.add({ credentials: [{ value: late, identified: true }, { value: code, identified: true, isCode: true }], isNamed: () => false });
        }));
      }),
    );
    const middle = Math.floor(secret.length / 2);
    expect([secret, late, secret.slice(0, middle), secret.slice(middle), secret.slice(0, 14), secret.slice(14), named, named.slice(6), "harbour lights", "bour lights", "Seen one time", "Seen much later", ...[...code].map((digit) => `"text":"${digit}"`), `"text":"${card}"`, `"${code.slice(0, 3)}"`, `"${code.slice(3)}"`].filter((text) => said.includes(text))).toEqual([]);
    expect(["Key [redacted", "Learnt [redacted", "Results for [redacted:known]", "Inside [redacted", "#shadow-root", "data-csrf", "is right", "Password"].filter((text) => !said.includes(text))).toEqual([]);
  });

  test("says in the copy of a page where a frame and a closed part stand, and of which site the frame is", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, tab, site } = yield* at();
        const body = `<iframe id="near" src="/next"></iframe><iframe id="far" src="${site.secondOrigin}/landing"></iframe><div data-view-once="true"><iframe src="/next"></iframe></div><div id="shut" style="height:20px"></div><x-card id="card">Light</x-card><div id="spacer" style="height:20px"></div><p id="plain">Words</p>`;
        yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(body)}; for (const id of ["shut", "card"]) document.getElementById(id).attachShadow({ mode: "closed" }).innerHTML = "<p>Out of sight <slot></slot></p>"; document.getElementById("card").style.display = "block"; ${framesOf("document")}`);
        yield* page.evaluate(`document.body.insertAdjacentHTML("beforeend", '<iframe id="blank"></iframe>'); 1`);
        const { nodes } = yield* copied(tab);
        const marks = nodes.flatMap((node) => ("tag" in node && node.attributes["id"] !== undefined ? [[node.attributes["id"], node.without, node.origin]] : []));
        return { marks, framed: nodes.flatMap((node) => ("tag" in node && node.without === "frame" ? [node.origin] : [])), origins: [site.origin, site.secondOrigin], said: JSON.stringify(nodes).includes("Out of sight") };
      }),
    );
    const [own, other] = seen.origins;
    expect(seen.marks).toEqual([["near", "frame", own], ["far", "frame", other], ["shut", "closed", undefined], ["card", "closed", undefined], ["spacer", undefined, undefined], ["plain", undefined, undefined], ["blank", "frame", own]]);
    expect(seen.framed).toEqual([own, other, "[protected]", own]);
    expect(seen.said).toBe(false);
  });

  test("copies the address in the bar after the page changed it without a request, and no credential in it", async () => {
    const typed = "harbour lights";
    const word = ["Zebra", "crossing", "north"].join("-");
    const seen = await run(
      Effect.gen(function* () {
        const { page, tab, site, desk } = yield* at();
        const next = `/jobs/view/17?q=${encodeURIComponent(typed)}&page=2&access_token=${word}&state=${secret}#api_key=${word}`;
        yield* page.evaluate(`document.body.innerHTML = '<button id="go">Next</button>'; go.onclick = () => history.pushState({}, "", ${JSON.stringify(next)}); 1`);
        const before = yield* copied(tab);
        const requests = yield* desk(({ act, session: own, entries }) => Effect.gen(function* () {
          const receipt = yield* act(click(own, "#go"));
          return pathsIn(yield* entries(receipt.capture.id), site.origin);
        }));
        const after = yield* copied(tab, (taught) => taught.types(typed));
        yield* page.evaluate(`history.pushState({}, "", "/story/9?view_once=true&title=Sunset"); 1`);
        return { before: before.address.replace(site.origin, ""), requests, after, once: (yield* copied(tab)).address.replace(site.origin, ""), origin: site.origin };
      }),
    );
    expect([seen.before, seen.requests, seen.once]).toEqual(["/controls", [], "/story/9?[protected]"]);
    expect(seen.after.address.replace(seen.origin, "")).toMatch(/^\/jobs\/view\/17\?q=\[[^\]&]+\]&page=2&access_token=\[redacted[^\]&]*\]&state=\[redacted[^\]&]*\]#api_key=\[redacted[^\]&]*\]$/u);
    expect([typed, encodeURIComponent(typed), word, secret].filter((text) => JSON.stringify(seen.after).includes(text))).toEqual([]);
  });

  test.each([
    ["once, and copies it again", 1, { address: "/controls?at=1", text: "Page 1" }],
    ["each time, and says so", Infinity, { address: "/controls?at=4", text: "Page 4", addressChanged: true }],
  ] as const)("notices that the address of a page changed while it was copied %s", async (_, most, copy) => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, tab, site } = yield* at();
        yield* page.evaluate(`document.body.innerHTML = "<p>Page 0</p>"; 1`);
        let changes = 0;
        const moves = Effect.suspend(() => (changes < most ? page.evaluate(`history.pushState({}, "", "?at=${(changes += 1)}"); document.querySelector("p").textContent = "Page ${changes}"; 1`) : Effect.void));
        const { address, addressChanged, nodes } = yield* copied(tab, undefined, (world) => ({ ...world, ask: (...asked) => Effect.tap(world.ask(...asked), () => Effect.orDie(moves)) }));
        const text = nodes.flatMap((node) => ("text" in node && node.text.startsWith("Page") ? [node.text] : [])).join();
        return { address: address.replace(site.origin, ""), text, ...(addressChanged === undefined ? {} : { addressChanged }) };
      }),
    );
    expect(seen).toEqual(copy);
  });

  test.each([
    ["the page itself", "", { root: ["auto", 250] }],
    ["a page whose body names the scrollbar", "body { overflow-y: scroll; height: 100vh }", { root: ["scroll", 250] }],
    ["a page that a dialog holds in place", "body { overflow: hidden }", {}],
  ] as const)("says in the copy which elements scroll, how high their content is and where they stand: %s", async (_, style, root) => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, tab } = yield* at();
        const tall = (height: number) => `<div style="height:${height}px"></div>`;
        const body = `<style>html, body, form { margin: 0 } form, #on, #fits, #clipped, textarea, #chat { height: 100px } ${style}</style><form id="list" style="overflow:auto"><input name="scrollHeight"><input name="scrollTop"><input name="clientHeight">${tall(900)}</form><div id="on" style="overflow-y:scroll">${tall(300)}</div><div id="fits" style="overflow-y:scroll">${tall(50)}</div><div id="clipped" style="overflow:hidden">${tall(700)}</div><div id="chat" style="overflow:auto;display:flex;flex-direction:column-reverse"><div style="flex:none;height:500px"></div></div><textarea id="letter">${"line\\n".repeat(40)}</textarea>${tall(5000)}`;
        yield* page.evaluate(`document.documentElement.id = "root"; document.body.innerHTML = ${JSON.stringify(body)}; on.scrollTop = 40; clipped.scrollTop = 30; chat.scrollTop = -60; letter.scrollTop = 20; Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop").set.call(list, 120); scrollTo(0, 250); 1`);
        const { nodes } = yield* copied(tab);
        const heights = JSON.parse(String(yield* page.evaluate(`JSON.stringify([document.documentElement.scrollHeight, Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight").get.call(list)])`))) as ReadonlyArray<number>;
        return { heights, scrolls: Object.fromEntries(nodes.flatMap((node) => ("tag" in node && node.scrolls !== undefined ? [[node.attributes["id"] ?? node.tag, node.scrolls]] : []))) };
      }),
    );
    const [page = 0, list = 0] = seen.heights;
    const own = Object.fromEntries(Object.entries(root).map(([id, [overflowY, top]]) => [id, { overflowY, height: page, top }]));
    expect(seen.scrolls).toEqual({ ...own, list: { overflowY: "auto", height: list, top: 120 }, on: { overflowY: "scroll", height: 300, top: 40 }, chat: { overflowY: "auto", height: 500, top: -60 } });
    expect(list).toBeGreaterThan(900);
  });

  test("keeps each row of a list in its place when the page empties the rows that left the screen", async () => {
    const rows = 600;
    const seen = await run(
      Effect.gen(function* () {
        const { page, tab } = yield* at();
        yield* page.evaluate(`document.body.innerHTML = '<div id="list" style="height:200px;overflow-y:auto;overflow-anchor:none">' + Array.from({ length: ${rows} }, (_, at) => '<div class="row" data-at="' + at + '" style="height:50px"></div>').join("") + "</div>"; window.fill = () => { for (const row of document.querySelectorAll(".row")) { const top = row.dataset.at * 50 - list.scrollTop; row.innerHTML = top > -50 && top < 200 ? "<p>Row " + row.dataset.at + "</p>" : ""; } }; fill(); 1`);
        const before = yield* copied(tab);
        yield* page.evaluate(`list.scrollTop = 1000; fill(); 1`);
        return [before, yield* copied(tab)].map(({ nodes, cut }) => {
          const places = nodes.flatMap((node, index) => ("tag" in node && node.attributes["class"] === "row" ? [{ at: node.attributes["data-at"], height: node.height, text: nodes.slice(index + 1, index + 3).flatMap((inner) => ("text" in inner && inner.depth === node.depth + 2 ? [inner.text] : [])).join() }] : []));
          return { cut, top: nodes.flatMap((node) => ("tag" in node && node.attributes["id"] === "list" ? [node.scrolls?.top] : []))[0], places: places.map(({ at, height }) => [at, height]), filled: places.flatMap(({ at, text }) => (text === "" ? [] : [[at, text]])) };
        });
      }),
    );
    const places = Array.from({ length: rows }, (_, at) => [String(at), 50]);
    const filled = (from: number) => [0, 1, 2, 3].map((at) => [String(from + at), `Row ${from + at}`]);
    expect(seen).toEqual([{ cut: false, top: 0, places, filled: filled(0) }, { cut: false, top: 1000, places, filled: filled(20) }]);
  });

  test("ends the copy of a page at 20,000 elements and texts and says so", async () => {
    const copy = await run(
      Effect.gen(function* () {
        const { page, tab } = yield* at();
        yield* page.evaluate(`document.body.innerHTML = "<i>x</i>".repeat(11_000); 1`);
        return yield* copied(tab);
      }),
    );
    expect([copy.cut, copy.nodes.length]).toEqual([true, copyLimits.nodes]);
  });

  test("ends the copy of a page at 2 MiB and says so", async () => {
    const copy = await run(
      Effect.gen(function* () {
        const { page, tab } = yield* at();
        yield* page.evaluate(`document.body.innerHTML = Array.from({ length: 3000 }, (_, index) => "<p>" + ("ü word " + index + " ").repeat(100) + "</p>").join(""); 1`);
        return yield* copied(tab);
      }),
    );
    const size = Buffer.byteLength(JSON.stringify(copy));
    expect([copy.cut, size <= copyLimits.bytes, size > copyLimits.bytes * 0.9]).toEqual([true, true, true]);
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
