import { afterAll, describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import type { AuthorInput, AuthorTarget } from "@ownmcp.dev/contracts/authoring";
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
import { after as heardAfter, data, hiddenOpened, opened, printSamplesAtTheEnd, run, started, waitFor } from "./chrome.ts";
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


const script = (shows: string) => `window.heard = []; for (const type of ["pointerdown", "mouseup", "click", "keydown"]) addEventListener(type, () => void heard.push(type), true); addEventListener("DOMContentLoaded", () => { ${shows} });`;
const pages = {
  plain: "",
  late: `document.body.style.opacity = 0; setTimeout(() => (document.body.style.opacity = 1), 300)`,
  never: "document.body.style.opacity = 0",
} as const;

test.each([["shown", opened], ["hidden", hiddenOpened]] as const)("the recorder in a %s tab", async (kind, open) => {
  for (const [name, shows] of Object.entries(pages)) for (let round = 0; round < 4; round++) await run(Effect.gen(function* () {
    const site = yield* FixtureSite;
    const root = yield* data;
    const browser = yield* shared;
    const page = yield* open(browser, site.origin);
    yield* page.evaluate(`location.href = "/controls"`);
    yield* page.until(`location.pathname === "/controls" && document.readyState === "complete"`);
    yield* browser.call("Page.enable", undefined, page.sessionId);
    yield* browser.call("Page.addScriptToEvaluateOnNewDocument", { source: script(shows) }, page.sessionId);
    const waits: Array<number> = [];
    const tab = tabOf({ ...browser, call: (method, params, sessionId, within) => String(Reflect.get(params ?? {}, "functionDeclaration")).startsWith("function paintedInPage") ? Effect.flatMap(Effect.timed(Effect.exit(browser.call(method, params, sessionId, within))), ([took, exit]) => Effect.andThen(Effect.sync(() => void waits.push(Math.round(Duration.toMillis(took)))), exit)) : browser.call(method, params, sessionId, within) }, page, site.origin);
    yield* seated(tab, { root }, (post) => Effect.flatMap(post.runner(), (act) => Effect.gen(function* () {
      yield* page.evaluate("window.isOld = true; location.reload(); 1");
      yield* page.until(`window.isOld === undefined && document.readyState !== "loading" && document.querySelector("#save") !== null`);
      const from = yield* page.evaluate("Math.round(performance.now())");
      const answers: Array<unknown> = [];
      let after = post.session;
      for (const input of [click(after), { action: "press", key: "ArrowDown" }, { action: "press", key: "ArrowDown" }] as const) {
        const answer = yield* told(act({ ...input, after } as AuthorInput));
        answers.push(brief(answer));
        if ("id" in answer) after = answer.id;
      }
      const seen = yield* page.evaluate(`[heard.join(), document.visibilityState, performance.getEntriesByType("paint").map(({ name, startTime }) => name + "@" + Math.round(startTime))]`);
      yield* Effect.sync(() => console.log("HIDDEN", kind, name, JSON.stringify({ from, waits, answers, seen })));
    })));
  }));
}, 280_000);
