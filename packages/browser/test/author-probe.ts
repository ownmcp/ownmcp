import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { memoryCustodian } from "@ownmcp.dev/core/redact";
import { Duration, Effect, Exit, Fiber, PubSub, Schema } from "effect";
import { attach } from "../cdp.ts";
import { makeMarks, type Observation, record } from "../authoring/recorder.ts";
import { blank, browser, prepared, readerAt, readsInOneChrome, textIn, visitTo, whole } from "./page-support.ts";
import { frontWindow, onScreen } from "./on-screen.ts";

const say = (name: string, value: unknown) => console.log(`PROBE ${process.platform} ${name} ${JSON.stringify(value)}`);

const Answer = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });

const Targets = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, subtype: Schema.optionalKey(Schema.String), url: Schema.String })) });

const served = (routes: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const asked: Array<{ readonly path: string; readonly purpose: string }> = [];
      const server = createServer((incoming, outgoing) => {
        const { pathname } = new URL(incoming.url ?? "/", "http://site.invalid");
        asked.push({ path: pathname, purpose: String(incoming.headers["sec-purpose"] ?? "") });
        outgoing.writeHead(routes[pathname] === undefined ? 404 : 200, { "content-type": "text/html" });
        outgoing.end(`<!doctype html><meta charset="utf-8"><title>Page</title>${routes[pathname] ?? ""}`);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      return { origin: `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`, asked, stop: () => (server.closeAllConnections(), server.close()) };
    }),
    ({ stop }) => Effect.sync(stop),
  );

const targets = () => Effect.map(Effect.flatMap(browser.call("Target.getTargets", { filter: [{}] }), Schema.decodeUnknownEffect(Targets)), ({ targetInfos }) => targetInfos);

const recordingTab = (url: string) =>
  Effect.gen(function* () {
    const targetId = yield* Effect.acquireRelease(blank(browser), (id) => Effect.ignore(browser.call("Target.closeTarget", { targetId: id })));
    const { id } = yield* attach(browser, targetId);
    const call = (method: string, params: object = {}) => browser.call(method, params, id);
    yield* call("Page.enable");
    yield* prepared(browser)(id);
    const ask = (expression: string) => Effect.map(Effect.flatMap(call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }), Schema.decodeUnknownEffect(Answer)), ({ result }) => result.value);
    const goes = (to: string) =>
      Effect.gen(function* () {
        yield* call("Page.navigate", { url: to });
        for (let round = 0; round < 100; round += 1) {
          if ((yield* Effect.orElseSucceed(ask(`location.href === ${JSON.stringify(to)} && document.readyState === "complete"`), () => false)) === true) return true;
          yield* Effect.sleep(Duration.millis(50));
        }
        return false;
      });
    return { targetId, call, ask, goes, first: url };
  });

const points = `const at = (id) => { const box = document.getElementById(id).getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2, drawn: box.width > 0 }; };`;

const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number, drawn: Schema.Boolean });

const cursor = () => (process.platform === "darwin" ? Bun.spawnSync(["osascript", "-l", "JavaScript", "-e", `ObjC.import("AppKit"); const at = $.NSEvent.mouseLocation; at.x + "," + at.y`], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim() : "unread");

describe("the tab of a recording", () => {
  readsInOneChrome();

  const predicts = (value: number) =>
    Effect.gen(function* () {
      const targetId = yield* Effect.acquireRelease(blank(browser, process.platform === "darwin" ? { background: true, hidden: true } : { background: true, newWindow: true }), (id) => Effect.ignore(browser.call("Target.closeTarget", { targetId: id })));
      const { id } = yield* attach(browser, targetId);
      yield* browser.call("Page.navigate", { url: "chrome://settings/" }, id);
      for (let round = 0; round < 60; round += 1) {
        const expression = `new Promise((done) => chrome.settingsPrivate.setPref("net.network_prediction_options", ${value}, "", () => chrome.settingsPrivate.getPref("net.network_prediction_options", ({ value }) => done(value))))`;
        const held = yield* Effect.option(Effect.flatMap(browser.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, id), Schema.decodeUnknownEffect(Answer)));
        if (held._tag === "Some" && held.value.result.value === value) return value;
        yield* Effect.sleep(Duration.millis(100));
      }
      return "not written";
    });

  for (const [allowed, kind, setting] of [[undefined, "prerender", 2], [undefined, "prefetch", 2], [undefined, "prerender", 0], [undefined, "prefetch", 0], [false, "prerender", 0], [false, "prefetch", 0]] as const)
      test.skipIf(process.platform === "darwin" && setting === 0)(`speculation ${kind}, allowed ${allowed}, setting ${setting}`, async () => {
        const seen = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const written = process.platform === "darwin" ? "as P3 writes it" : yield* predicts(setting);
              const site = yield* served({ "/": `<a id="link" href="/next">Next</a><script type="speculationrules">{"${kind}":[{"source":"list","urls":["/next"],"eagerness":"immediate"}]}</script>`, "/next": `<h1>Next</h1><script>fetch("/from-next")</script>`, "/from-next": "1" });
              const tab = yield* recordingTab(site.origin);
              const told: Array<string> = [];
              const events = yield* browser.events;
              yield* Effect.forkScoped(Effect.forever(Effect.map(PubSub.take(events), ({ method, params }) => void (method.startsWith("Preload.") && !method.includes("ruleSet") && told.push(`${method.slice(8)} ${JSON.stringify(params).slice(0, 260)}`)))));
              yield* Effect.ignore(tab.call("Preload.enable"));
              const set = allowed === undefined ? "unset" : Exit.isSuccess(yield* Effect.exit(tab.call("Page.setPrerenderingAllowed", { isAllowed: allowed })));
              yield* tab.goes(`${site.origin}/`);
              yield* Effect.sleep(Duration.seconds(2));
              const before = site.asked.map(({ path, purpose }) => `${path} ${purpose}`);
              const extra = (yield* targets()).filter(({ subtype }) => subtype !== undefined).map(({ type, subtype }) => `${type}/${subtype}`);
              const requests: Array<Observation> = [];
              const recorder = yield* record<never>({ generation: browser, target: tab.targetId, navigates: false, typed: [], required: ["accounts"], custodians: Effect.succeed([memoryCustodian("accounts", [])]), marks: makeMarks("s"), sink: { request: (request) => Effect.sync(() => void requests.push(request)), observed: () => Effect.void, stopped: Effect.never } });
              const startedAt = Date.now();
              const loader = recorder.loader;
              const point = yield* Effect.flatMap(tab.ask(`(() => { ${points} return at("link"); })()`), Schema.decodeUnknownEffect(Point));
              for (const type of ["mousePressed", "mouseReleased"]) yield* tab.call("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1, buttons: type === "mousePressed" ? 1 : 0 });
              yield* Effect.sleep(Duration.seconds(1));
              const at = yield* Effect.match(tab.ask(`location.pathname + " " + (performance.getEntriesByType("navigation")[0]?.activationStart > 0 ? "activated" : "loaded")`), { onFailure: ({ _tag }) => _tag, onSuccess: String });
              const receipt = yield* Effect.match(recorder.end({ startedAt, listeners: [] }), { onFailure: () => "failed", onSuccess: ({ hops, closed, unheard }) => ({ hops, closed, unheard }) });
              return { written, set, told, before, extra, after: site.asked.slice(before.length).map(({ path, purpose }) => `${path} ${purpose}`), at, receipt, recorded: requests.map(({ address }) => address?.replace(site.origin, "")), loader: loader !== "" };
            }),
          ),
        );
        say(`speculation ${kind} ${allowed} setting ${setting}`, seen);
        expect(seen.loader).toBe(true);
      }, 60_000);

  test("a menu on hover and a press in it", async () => {
    const front = await frontWindow();
    const [frontBefore, cursorBefore] = [front(), cursor()];
    const page = `<style>body{margin:0}#head{position:absolute;left:40px;top:40px;width:120px;height:30px;background:#ccc}#drop{display:none;position:absolute;left:0;top:30px;width:160px;height:80px;background:#eee}#head:hover #drop{display:block}#late{position:absolute;left:20px;top:20px;width:100px;height:30px;visibility:hidden}#card{position:absolute;left:280px;top:20px;width:200px;height:100px}</style>
      <div id="head">Menu<div id="drop"><button id="entry" style="width:120px;height:30px">Entry</button></div></div><div id="card"><button id="late">Late</button></div>
      <script>const seen = []; for (const name of ["pointerenter","mouseenter","mouseleave"]) document.getElementById("head").addEventListener(name, (event) => seen.push(name + (event.isTrusted ? "" : "!")));
      const card = document.getElementById("card"); card.addEventListener("mouseenter", () => document.getElementById("late").style.visibility = "visible"); card.addEventListener("mouseleave", () => document.getElementById("late").style.visibility = "hidden");
      let entry = 0, late = 0; document.getElementById("entry").addEventListener("click", (event) => { if (event.isTrusted) entry += 1; }); document.getElementById("late").addEventListener("click", (event) => { if (event.isTrusted) late += 1; });</script>`;
    const seen = await onScreen(async ({ windowsOf }) => {
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* served({ "/": page });
            const tab = yield* recordingTab(site.origin);
            const rounds = { opened: 0, entry: 0, late: 0, lateShown: 0, closedAgain: 0 };
            const mouse = (type: string, x: number, y: number) => tab.call("Input.dispatchMouseEvent", { type, x, y, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1, buttons: type === "mousePressed" ? 1 : 0 }) });
            const at = (id: string) => Effect.flatMap(tab.ask(`(() => { ${points} return at("${id}"); })()`), Schema.decodeUnknownEffect(Point));
            const presses = (x: number, y: number) => Effect.andThen(mouse("mousePressed", x, y), mouse("mouseReleased", x, y));
            yield* tab.goes(`${site.origin}/`);
            yield* presses(330, 55);
            yield* Effect.sleep(Duration.millis(200));
            const pressAlone = yield* tab.ask(`({ late, entry, shown: getComputedStyle(document.getElementById("late")).visibility })`);
            for (let round = 0; round < 20; round += 1) {
              yield* tab.goes(`${site.origin}/?${round}`);
              const head = yield* at("head");
              yield* mouse("mouseMoved", head.x, head.y);
              yield* Effect.sleep(Duration.millis(100));
              const entry = yield* at("entry");
              if (entry.drawn) rounds.opened += 1;
              yield* mouse("mouseMoved", entry.x, entry.y);
              yield* presses(entry.x, entry.y);
              yield* mouse("mouseMoved", 350, 55);
              yield* Effect.sleep(Duration.millis(100));
              if (!(yield* at("entry")).drawn) rounds.closedAgain += 1;
              if ((yield* tab.ask(`getComputedStyle(document.getElementById("late")).visibility`)) === "visible") rounds.lateShown += 1;
              yield* presses(350, 55);
              yield* Effect.sleep(Duration.millis(50));
              const held = yield* Effect.flatMap(tab.ask(`({ entry, late })`), Schema.decodeUnknownEffect(Schema.Struct({ entry: Schema.Number, late: Schema.Number })));
              rounds.entry += held.entry;
              rounds.late += held.late;
            }
            const events = yield* tab.ask("seen");
            const state = yield* tab.ask(`({ visibility: document.visibilityState, focus: document.hasFocus(), size: [innerWidth, innerHeight] })`);
            return { pressAlone, rounds, events, state };
          }),
        ),
      );
      return { ...result, windows: (await windowsOf(browser.pid)).length };
    });
    say("hover", { ...seen, frontSame: front() === frontBefore, cursorSame: cursor() === cursorBefore });
    expect(seen.rounds.opened).toBeGreaterThan(0);
  }, 90_000);

  test("a page that another call reads, beside the tab of a recording", async () => {
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* served({ "/": "<main>Read</main>", "/work": `<button id="open" onclick="open('/popup')">Open</button><iframe src="/frame"></iframe>`, "/work2": `<h1>Work 2</h1><iframe src="/frame"></iframe>`, "/late": "<h1>Late</h1>", "/popup": "<h1>Popup</h1>", "/frame": "Frame" });
          const there = (id: string) => Effect.map(targets(), (now) => now.some(({ targetId }) => targetId === id));
          const tab = yield* recordingTab(site.origin);
          yield* tab.goes(`${site.origin}/work`);
          const reading = yield* Effect.forkScoped(Effect.scoped(Effect.flatMap(readerAt(browser, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 6_000, withinMs: 20_000 } })))));
          yield* Effect.sleep(Duration.millis(1_500));
          const begun = site.asked.some(({ path }) => path === "/");
          const pages = (yield* targets()).length;
          yield* tab.call("Runtime.evaluate", { expression: `document.getElementById("open").click()`, userGesture: true });
          yield* Effect.sleep(Duration.millis(700));
          const popup = { asked: site.asked.some(({ path }) => path === "/popup"), stays: (yield* targets()).length > pages };
          const movesWithin = yield* Effect.timed(tab.goes(`${site.origin}/work2`));
          const late = yield* Effect.exit(Effect.gen(function* () {
            const second = yield* recordingTab(site.origin);
            yield* Effect.sleep(Duration.millis(300));
            return { there: yield* there(second.targetId), goes: yield* Effect.timeoutOption(Effect.orElseSucceed(second.goes(`${site.origin}/late`), () => false), Duration.seconds(3)) };
          }));
          const lateAsked = site.asked.some(({ path }) => path === "/late");
          const read = textIn(yield* Effect.orDie(Fiber.join(reading)));
          return { begun, popup, moves: [Duration.toMillis(movesWithin[0]), movesWithin[1]], late: Exit.isSuccess(late) ? late.value : "failed", lateAsked, read, stays: yield* there(tab.targetId), after: yield* tab.goes(`${site.origin}/work`) };
        }),
      ),
    );
    say("beside a page read", seen);
    expect(seen.begun).toBe(true);
  }, 90_000);

  test("the tab brought to the front", async () => {
    const seen = await onScreen(async ({ windowsOf }) => {
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* served({ "/": "<h1>For you</h1>" });
            const tab = yield* recordingTab(site.origin);
            yield* tab.goes(`${site.origin}/`);
            const named = (effect: Effect.Effect<unknown, { readonly _tag: string }>) => Effect.match(effect, { onFailure: (failure) => ("detail" in failure ? String(failure.detail) : failure._tag), onSuccess: () => "answered" });
            const activated = yield* named(browser.call("Target.activateTarget", { targetId: tab.targetId }));
            const fronted = yield* named(tab.call("Page.bringToFront"));
            const window = yield* Effect.match(browser.call("Browser.getWindowForTarget", { targetId: tab.targetId }), { onFailure: (failure) => ("detail" in failure ? String(failure.detail) : failure._tag), onSuccess: (held) => JSON.stringify(held) });
            yield* Effect.sleep(Duration.seconds(2));
            return { activated, fronted, window };
          }),
        ),
      );
      return { ...result, windows: await windowsOf(browser.pid) };
    });
    say("to the front", seen);
    expect(seen.activated).toBeDefined();
  }, 90_000);
});
