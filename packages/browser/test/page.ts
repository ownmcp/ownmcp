import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import type { Page, PageLink } from "@ownmcp.dev/format/page";
import { Deferred, Duration, Effect, Exit, Fiber, Option, PubSub, Schedule, Schema, Scope } from "effect";
import { waysToLeave } from "../../../fixtures/site/reading.ts";
import { attach, browserOf } from "../cdp.ts";
import { legacyLayout } from "../profile.ts";
import { type PageFound, pageReader, type PageVisit } from "../page/reader.ts";
import type { Generation } from "../supervisor.ts";
import { account, data, printSamplesAtTheEnd, run, started, waitFor } from "./chrome.ts";

printSamplesAtTheEnd();

const Created = Schema.Struct({ targetId: Schema.String });

const place: { readonly background: true; readonly hidden?: true; readonly newWindow?: true } = process.platform === "darwin" ? { background: true, hidden: true } : { background: true, newWindow: true };

const Listed = Schema.Struct({ targetInfos: Schema.Array(Schema.Unknown) });

const isTrue = Schema.is(Schema.Struct({ result: Schema.Struct({ value: Schema.Literal(true) }) }));

const made = new Set<string>();

const blank = (browser: Generation, where: object = place) =>
  browser.call("Target.createTarget", { url: "about:blank", ...where }).pipe(
    Effect.retry({ while: ({ _tag }) => _tag === "Refused", schedule: Schedule.spaced(Duration.millis(25)), times: 200 }),
    Effect.flatMap((created) => Effect.orDie(Schema.decodeUnknownEffect(Created)(created))),
    Effect.map(({ targetId }) => targetId),
    Effect.tap((targetId) => Effect.sync(() => made.add(targetId))),
  );

const prepared = (browser: Generation) => (sessionId: string) =>
  Effect.andThen(browser.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId), place.hidden === undefined ? Effect.void : browser.call("Emulation.setVisibleSize", { width: 1280, height: 720 }, sessionId));

const readerAt = (browser: Generation, origin: string) => pageReader(browser, { account, origin, create: blank(browser), prepare: prepared(browser) });

const openTabs = (browser: Generation) => Effect.map(browserOf(browser)("Target.getTargets", { filter: [{}] }), ({ targetInfos }) => targetInfos.filter(({ type, subtype, targetId }) => subtype === undefined && (type === "page" || made.has(targetId))).length);

const standing = (browser: Generation, sessionId: string, origin: string) =>
  waitFor("the page", Effect.option(browser.call("Runtime.evaluate", { expression: `location.origin === "${origin}" && document.readyState === "complete"`, returnByValue: true }, sessionId)), Option.exists(isTrue));

const whole: Page = { regions: { main: { select: "main", characters: 10_000 } } };

const quick = { forMs: 400, withinMs: 8_000 };

const visitTo = (url: string, page: Page = { ...whole, quiet: quick }, more: Partial<PageVisit> = {}): PageVisit => ({ operation: "page", url, page, ...more });

const labelled = (exit: Exit.Exit<PageFound, { readonly _tag: string }>) => (Exit.isSuccess(exit) ? exit.value.kind : Option.getOrElse(Option.map(Exit.findErrorOption(exit), ({ _tag }) => _tag), () => "defect"));

const textIn = (found: PageFound) => (found.kind === "read" ? found.page.regions["main"]?.text : found.kind);

describe("a page that leaves its site", () => {
  const pressed = `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => { const { x, y, width, height } = document.querySelector("#go").getBoundingClientRect(); resolve([x + width / 2, y + height / 2]); })))`;

  const newTabs: ReadonlySet<string> = new Set(["tab", "tab-with-opener", "tab-of-form", "open", "open-without-opener", "open-empty"]);

  const Spot = Schema.Struct({ result: Schema.Struct({ value: Schema.Tuple([Schema.Number, Schema.Number]) }) });

  const click = (browser: Generation, targetId: string) =>
    Effect.gen(function* () {
      const session = yield* attach(browser, targetId);
      const {
        result: {
          value: [x, y],
        },
      } = yield* Effect.flatMap(browser.call("Runtime.evaluate", { expression: pressed, awaitPromise: true, returnByValue: true }, session.id), Schema.decodeUnknownEffect(Spot));
      for (const type of ["mousePressed", "mouseReleased"] as const) yield* session.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    });

  const ready = (browser: Generation, targetId: string) =>
    Effect.gen(function* () {
      const session = yield* attach(browser, targetId);
      yield* waitFor("the control of the page", Effect.option(browser.call("Runtime.evaluate", { expression: `document.readyState === "complete" && document.querySelector("#go") !== null`, returnByValue: true }, session.id)), Option.exists(isTrue));
    });

  const opensNoTab = process.platform === "darwin";

  const unguarded = (browser: Generation, url: string, _origin: string, arrivals: Effect.Effect<ReadonlyArray<unknown>>) =>
    Effect.gen(function* () {
      const { targetInfos } = yield* browserOf(browser)("Target.getTargets", { filter: [{}] });
      const targetId = yield* blank(browser);
      for (const { targetId: before, type } of targetInfos) if (type === "page" || made.has(before)) yield* Effect.catchTag(browser.call("Target.closeTarget", { targetId: before }), "Refused", () => Effect.void);
      const session = yield* attach(browser, targetId);
      yield* prepared(browser)(session.id);
      yield* session.send("Page.navigate", { url, transitionType: "auto_toplevel" });
      yield* ready(browser, targetId);
      yield* click(browser, targetId);
      if (opensNoTab && newTabs.has(new URL(url).pathname.replace("/reading/leaving/", ""))) yield* Effect.sleep(Duration.seconds(2));
      else yield* waitFor("the document at the other origin", arrivals, (seen) => seen.length > 0, Duration.seconds(20));
      return "left";
    });

  const guarded = (browser: Generation, url: string, origin: string, _arrivals: Effect.Effect<ReadonlyArray<unknown>>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const reader = yield* readerAt(browser, origin);
        const reading = yield* Effect.forkScoped(Effect.exit(reader.visit(visitTo(url, { ...whole, quiet: { forMs: 2_000, withinMs: 15_000 } }))));
        yield* ready(browser, reader.targetId);
        yield* click(browser, reader.targetId);
        return labelled(yield* Fiber.join(reading));
      }),
    );

  const left = (ways: ReadonlyArray<string>, to: "second" | "hops" | "own", by: typeof guarded) =>
    Effect.gen(function* () {
      const site = yield* FixtureSite;
      const browser = yield* started(yield* data);
      yield* browser.call("Browser.setDownloadBehavior", { behavior: "deny" });
      yield* blank(browser);
      const seen: Record<string, unknown> = {};
      const arrivals = Effect.map(site.arrivals, (all) => all.filter(({ path: at }) => at === "/reading/arrived" || at === "/reading/file"));
      for (const way of ways) {
        yield* site.clearArrivals;
        const outcome = yield* by(browser, `${site.origin}/reading/leaving/${way}?to=${to}`, site.origin, arrivals);
        const arrived = yield* arrivals;
        seen[way] = [outcome, arrived.map(({ at, destination }) => `${destination} at ${at}`), ...(by === guarded ? [yield* openTabs(browser)] : [])];
      }
      return seen;
    });

  const every = Object.keys(waysToLeave);

  const expected = (ways: ReadonlyArray<string>, of: (way: string) => unknown) => Object.fromEntries(ways.map((way) => [way, of(way)]));

  test.concurrent.each(["second", "hops"] as const)("sends no document to the other origin, and no tab stays: %s", async (to) => {
    expect(await run(left(every, to, guarded))).toEqual(expected(every, (way) => (way === "frame" ? ["read", ["iframe at second"], 1] : newTabs.has(way) ? ["read", [], 1] : ["OriginDenied", [], 1])));
  }, 120_000);

  test.concurrent("gets no second tab for a page of its own site either", async () => {
    expect(await run(left([...newTabs], "own", guarded))).toEqual(expected([...newTabs], () => ["read", [], 1]));
  }, 120_000);

  test.concurrent("reaches the other origin without the guard, in a new tab too where a hidden tab may open one", async () => {
    expect(await run(left(every, "second", unguarded))).toEqual(expected(every, (way) => ["left", opensNoTab && newTabs.has(way) ? [] : [`${way === "frame" ? "iframe" : "document"} at second`]]));
  }, 120_000);
});

const endless = Symbol("endless");

const broken = Symbol("broken");

type Answer = { readonly status?: number; readonly headers?: Readonly<Record<string, string>>; readonly body?: string | ReadableStream<string> | typeof endless | typeof broken };

type Handler = (url: URL) => Answer | Promise<Answer>;

const html = (body: string, { status, headers }: Answer = {}): Answer => ({ status: status ?? 200, headers: { "content-type": "text/html", ...headers }, body: `<!doctype html><html><head><meta charset="utf-8"><title>Page</title></head><body>${body}</body></html>` });

const json = (value: unknown, status = 200): Answer => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });

const sentTo = (location: string): Answer => ({ status: 302, headers: { location } });

const servedBy = (routes: Readonly<Record<string, Handler | string>>) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const paths: Array<string> = [];
      const server = createServer(async (incoming, outgoing) => {
        const url = new URL(incoming.url ?? "/", "http://site.invalid");
        paths.push(url.pathname);
        const route = routes[url.pathname];
        const { status = 200, headers, body } = route === undefined ? html("<main>Nothing here</main>", { status: 404 }) : typeof route === "string" ? html(route) : await route(url);
        outgoing.writeHead(status, headers);
        if (body === endless) outgoing.write("begun");
        else if (body === broken) outgoing.write("<main>Ada</main>", () => setTimeout(() => outgoing.destroy(), 100));
        else if (body instanceof ReadableStream) {
          outgoing.flushHeaders();
          for await (const part of body) outgoing.write(part);
          outgoing.end();
        } else outgoing.end(body);
      });
      yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
      const address = server.address();
      const port = typeof address === "object" ? address?.port : undefined;
      return { origin: `http://127.0.0.1:${port}`, paths, stop: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) };
    }),
    ({ stop }) => Effect.promise(stop),
  );

const after = (milliseconds: number, answer: () => Answer) => () => Bun.sleep(milliseconds).then(answer);

describe("a page that is read", () => {
  const scope = Scope.makeUnsafe();
  let browser: Generation;

  beforeAll(async () => {
    browser = await run(Scope.provide(Effect.flatMap(data, (directory) => started(directory)), scope));
    await Effect.runPromise(blank(browser));
  }, 90_000);

  afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)), 60_000);

  const upToMost = ({ entries }: Page, { pager }: Partial<PageVisit>) => (entries === undefined || pager !== undefined ? {} : { limit: entries.most });

  const read = (routes: Readonly<Record<string, Handler | string>>, page: Page, more: Partial<PageVisit> = {}) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* servedBy(routes);
          const reader = yield* readerAt(browser, site.origin);
          const exit = yield* Effect.exit(reader.visit(visitTo(`${site.origin}/`, { quiet: quick, ...page }, { ...upToMost(page, more), ...more })));
          return { site, exit, found: Exit.isSuccess(exit) ? exit.value : undefined, label: labelled(exit) };
        }),
      ),
    );

  const mainOf = ({ found }: { readonly found: PageFound | undefined }) => (found === undefined ? undefined : textIn(found));

  const pageOf = ({ found }: { readonly found: PageFound | undefined }) => (found?.kind === "read" ? found.page : undefined);

  const entriesOf = (seen: { readonly found: PageFound | undefined }) => pageOf(seen)?.entries;

  const linksOf = (seen: { readonly found: PageFound | undefined }) => pageOf(seen)?.regions["main"]?.links;

  test("holds the card whose reply takes 3 s", async () => {
    const seen = await read(
      {
        "/": `<main><h1>Ada</h1><section></section></main><script>fetch("/card").then((reply) => reply.json()).then(({ text }) => { document.querySelector("section").textContent = text; });</script>`,
        "/card": after(3_000, () => json({ text: "Late card" })),
      },
      { ...whole, quiet: { forMs: 1_000, withinMs: 15_000 } },
    );
    expect(pageOf(seen)).toEqual(expect.objectContaining({ regions: { main: { text: "Ada\nLate card", links: [] } } }));
    expect(pageOf(seen)).not.toHaveProperty("unsettled");
  }, 30_000);

  test.each<[string, string, Page["unneeded"], true | undefined]>([
    ["sends events", "events", undefined, true],
    ["sends events to an address that the recipe names", "events", ["/reading/stream"], undefined],
    ["has an address that the recipe names", "text", ["/reading/stream"], undefined],
    ["has any other address", "text", undefined, true],
  ])("with a reply that stays open for ever and %s is done, or says that it is not", async (_, as, unneeded, unsettled) => {
    const seen = await onSite(`people/tamsin-vale/experience?cards=4&streams=${as}`, { ...whole, quiet: { forMs: 400, withinMs: 3_000 }, ...(unneeded === undefined ? {} : { unneeded }) });
    expect([mainOf(seen)?.includes("Text of note 4"), pageOf(seen)?.unsettled]).toEqual([true, unsettled]);
  }, 30_000);

  test.each([
    ["whose replies begin at once and end 3 s later", "cards=6&body=3000"],
    ["whose six parts come one after the other, each 1.5 s after its reply began", "cards=6&in-turn&body=1500"],
  ])("%s is whole", async (_, query) => {
    const seen = await onSite(`people/tamsin-vale/experience?${query}`, { ...whole, quiet: { forMs: 1_000, withinMs: 15_000 } });
    expect([mainOf(seen)?.includes("Text of note 6"), pageOf(seen)?.unsettled]).toEqual([true, undefined]);
  }, 40_000);

  const secondTime = (): Handler => {
    let asked = 0;
    return () => json({}, (asked += 1) === 1 ? 500 : 200);
  };

  test("with a part that the site answers with an error gives the others, and says so", async () => {
    const seen = await onSite("people/tamsin-vale/experience?cards=6&fails=4", whole);
    expect([mainOf(seen)?.includes("Text of note 4"), mainOf(seen)?.includes("Text of note 5"), mainOf(seen)?.includes("Text of note 6"), pageOf(seen)?.unsettled]).toEqual([true, false, true, true]);
  }, 30_000);

  test.each<[string, Readonly<Record<string, Handler | string>>, true | undefined]>([
    ["a reply that breaks off", { "/": `<main>Ada</main><script>fetch("/part").then((reply) => reply.text()).catch(() => {})</script>`, "/part": () => ({ body: broken }) }, true],
    ["a script of the site that is missing", { "/": `<main>Ada</main><script src="/part"></script>` }, true],
    ["a document that breaks off", { "/": () => ({ headers: { "content-type": "text/html" }, body: broken }) }, true],
    ["a card that answers only the second time", { "/": `<main>Ad</main><script>const ask = () => fetch("/part").then((reply) => reply.ok ? document.querySelector("main").append("a") : ask()); ask();</script>`, "/part": secondTime() }, undefined],
    ["a reply that the page itself gives up", { "/": `<main>Ada</main><script>const ends = new AbortController(); fetch("/part", { signal: ends.signal }).catch(() => {}); setTimeout(() => ends.abort(), 100);</script>`, "/part": () => ({ body: endless }) }, undefined],
  ])("with %s is read, and says whether text may be missing", async (_, routes, unsettled) => {
    const seen = await read(routes, whole);
    expect([mainOf(seen), pageOf(seen)?.unsettled]).toEqual(["Ada", unsettled]);
  }, 30_000);

  const requests: ReadonlyArray<readonly [string, string, Handler]> = [
    ["an event that the site refuses", `fetch("/unneeded", { method: "POST" }).catch(() => {})`, () => json({}, 403)],
    ["a script that is missing", `document.head.append(Object.assign(document.createElement("script"), { src: "/unneeded" }))`, () => json({}, 404)],
    ["a request that the site never answers", `fetch("/unneeded").catch(() => {})`, () => new Promise<Answer>(() => {})],
    ["a stream that breaks off", `fetch("/unneeded").then((reply) => reply.text()).catch(() => {})`, () => ({ body: broken })],
  ];

  test.each(requests)("with %s is whole if the recipe names the address, else it says that text may be missing", async (_, script, answer) => {
    const routes = { "/": `<main>Ada</main><script>${script}</script>`, "/unneeded": answer };
    const at = async (more: Partial<Page>) => read(routes, { ...whole, quiet: { forMs: 400, withinMs: 2_000 }, ...more });
    const [without, as] = [await at({}), await at({ unneeded: ["/unneeded"] })];
    expect([mainOf(without), pageOf(without)?.unsettled, mainOf(as), pageOf(as)?.unsettled]).toEqual(["Ada", true, "Ada", undefined]);
  }, 30_000);

  test.each([
    ["a script", `document.head.append(Object.assign(document.createElement("script"), { src }))`, true],
    ["a picture", `document.querySelector("main").append(Object.assign(new Image(), { src }))`, undefined],
    ["a hidden frame", `document.querySelector("main").append(Object.assign(document.createElement("iframe"), { src, hidden: true }))`, undefined],
    ["data", `fetch(src).catch(() => {})`, undefined],
  ])("waits for %s of another site only if it is a script", async (_, script, unsettled) => {
    const silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const address = silent.address();
    const src = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}/late`;
    try {
      const started = Date.now();
      const seen = await read({ "/": `<main>Ada</main><script>const src = "${src}"; ${script}</script>` }, { ...whole, quiet: { forMs: 400, withinMs: 6_000 } });
      expect([mainOf(seen), pageOf(seen)?.unsettled, Date.now() - started >= 6_000]).toEqual(["Ada", unsettled, unsettled === true]);
    } finally {
      silent.closeAllConnections();
      silent.close();
    }
  }, 30_000);

  test.each<[string, string, true | undefined]>([
    ["when another script came from there", `<script src="/works"></script>`, true],
    ["unless none came from there", "", undefined],
  ])("says that text may be missing when a script of another site fails, %s", async (_, works, unsettled) => {
    const visit = Effect.gen(function* () {
      const other = yield* servedBy({ "/works": () => ({ headers: { "content-type": "text/javascript" }, body: "" }) });
      const site = yield* servedBy({ "/": `<main>Ada</main><script src="${other.origin}/missing"></script>${works.replace("/works", `${other.origin}/works`)}` });
      const reader = yield* readerAt(browser, site.origin);
      return yield* reader.visit(visitTo(`${site.origin}/`));
    });
    const found = await Effect.runPromise(Effect.scoped(visit));
    expect([textIn(found), pageOf({ found })?.unsettled]).toEqual(["Ada", unsettled]);
  }, 30_000);

  const words = (times: number, every: number) => () => ({
    headers: { "content-type": "text/event-stream" },
    body: new ReadableStream<string>({
      async start(controller) {
        for (let word = 1; word <= times; word += 1) {
          await Bun.sleep(every);
          controller.enqueue(`data: word ${word}\n\n`);
        }
        controller.close();
      },
    }),
  });

  const appending = `const main = document.querySelector("main"); const add = (text) => main.append(text);`;

  test.each<[string, string, Handler, string]>([
    ["that is read as one text", `fetch("/events").then((reply) => reply.text()).then(add)`, words(1, 2_500), "word 1"],
    ["whose words come one by one", `fetch("/events").then(async (reply) => { for await (const part of reply.body.pipeThrough(new TextDecoderStream())) add(part); })`, words(5, 1_500), "word 5"],
    ["that the page closes after its text", `const events = new EventSource("/events"); events.onmessage = ({ data }) => { add(data); events.close(); }`, words(1, 2_500), "word 1"],
  ])("waits for a stream of events %s", async (_, script, events, text) => {
    const seen = await read({ "/": `<main>Ada </main><script>${appending} ${script};</script>`, "/events": events }, { ...whole, quiet: { forMs: 1_000, withinMs: 15_000 } });
    expect([mainOf(seen)?.includes(text), pageOf(seen)?.unsettled]).toEqual([true, undefined]);
  }, 30_000);

  test("says that text may be missing when one of three requests to the same address fails", async () => {
    let asked = 0;
    const cards = `<main>Ada</main><script>for (const wait of [200, 400, 600]) setTimeout(() => fetch("/cards", { method: "POST" }).then((reply) => reply.ok && reply.json()).then((text) => text && document.querySelector("main").append(text)), wait);</script>`;
    const seen = await read({ "/": cards, "/cards": () => json(" Card", (asked += 1) === 2 ? 500 : 200) }, { ...whole, quiet: { forMs: 1_000, withinMs: 8_000 } });
    expect([mainOf(seen), pageOf(seen)?.unsettled]).toEqual(["Ada Card Card", true]);
  }, 30_000);

  test("waits for the placeholder that its recipe names, and says so if one stays", async () => {
    const at = (script: string, place = "") => read({ "/": `<main>Ada<p class="wait" style="${place}"></p></main><script>${script}</script>`, "/card": () => json("Late") }, { ...whole, quiet: { forMs: 400, withinMs: 4_000 }, loading: ".wait" });
    const late = `setTimeout(() => fetch("/card").then((reply) => reply.json()).then((text) => { document.querySelector("p").outerHTML = text; }), 1500)`;
    const [filled, stays, unseen] = [await at(late), await at(""), await at("", "visibility:hidden")];
    expect([mainOf(filled), pageOf(filled)?.unsettled, mainOf(stays), pageOf(stays)?.unsettled, pageOf(unseen)?.unsettled]).toEqual(["AdaLate", undefined, "Ada", true, undefined]);
  }, 30_000);

  const inView = (selector: string) => `const observer = new IntersectionObserver((seen) => { for (const { isIntersecting, target } of seen) if (isIntersecting) { observer.unobserve(target); fetch("/card").then((reply) => reply.json()).then((text) => { target.querySelector(".wait")?.remove(); target.append(" " + text + target.id); }); } }); for (const part of document.querySelectorAll("${selector}")) observer.observe(part);`;

  const lateCard = { "/card": after(300, () => json("Text ")) };

  const tall = (tag: string, count: number, height: number) => Array.from({ length: count }, (_, index) => `<${tag} id="${index + 1}" style="display:block;height:${height}px">Title ${index + 1}</${tag}>`).join("");

  const textsOf = (seen: { readonly found: PageFound | undefined }) => mainOf(seen)?.match(/Text \d+/gu)?.length ?? 0;

  const waiting = (parts: string) => parts.replaceAll(/(Title \d+)/gu, `$1<i class="wait"> … </i>`);

  test.each<[string, string, Partial<Page>, number, true | undefined]>([
    ["three parts", tall("section", 3, 900), { scroll: true }, 3, undefined],
    ["three parts that each have a placeholder", waiting(tall("section", 3, 900)), { scroll: true, loading: ".wait" }, 3, undefined],
    ["three parts of a page that opens at its end", `${tall("section", 3, 900)}<script>scrollTo(0, 9_000)</script>`, { scroll: true }, 3, undefined],
    ["three parts of a page that takes the wheel for itself", `${tall("section", 3, 900)}<script>addEventListener("wheel", (event) => event.preventDefault(), { passive: false })</script>`, { scroll: true }, 3, undefined],
    ["three parts below a box that scrolls by itself", `<div style="height:600px;overflow:auto"><div style="height:3000px"></div></div>${tall("section", 3, 900)}`, { scroll: true }, 3, undefined],
    ["the first of three parts, without scroll in the recipe", tall("section", 3, 3_000), {}, 1, undefined],
  ])("gives the text of %s", async (_, parts, more, texts, unsettled) => {
    const seen = await read({ "/": `<main>${parts}</main><script>${inView("section")}</script>`, ...lateCard }, { ...whole, ...more });
    expect([textsOf(seen), pageOf(seen)?.unsettled]).toEqual([texts, unsettled]);
  }, 40_000);

  test.each([
    ["has more than 20 screens", tall("section", 40, 900)],
    ["goes back to its top by itself", `${tall("section", 3, 900)}<script>addEventListener("scroll", () => scrollTo(0, 0))</script>`],
  ])("says that text may be missing when a page to scroll %s", async (_, parts) => {
    const seen = await read({ "/": `<main>${parts}</main><script>${inView("section")}</script>`, ...lateCard }, { ...whole, scroll: true });
    expect([seen.label, pageOf(seen)?.unsettled]).toEqual(["read", true]);
  }, 40_000);

  test("is read at its top, where a header is that hides on scroll", async () => {
    const hiding = `<main><h1 style="position:sticky;top:0">Ada</h1>${tall("section", 3, 900)}</main><script>addEventListener("scroll", () => { document.querySelector("h1").style.display = scrollY > 100 ? "none" : "block"; });</script>`;
    const seen = await read({ "/": hiding }, { ...whole, scroll: true, fields: { name: "h1" } });
    expect([pageOf(seen)?.fields, pageOf(seen)?.unsettled]).toEqual([{ name: "Ada" }, undefined]);
  }, 30_000);

  test.each([
    ["up to the limit, although its sign for more stays", 10, [10, undefined]],
    ["to its end", 40, [30, undefined]],
  ])("a list that loads more at a sign for more is read %s", async (_, limit, expected) => {
    const list = `<style>html, body { height: 100% } body { overflow-x: hidden }</style><main><p class="wait">Loading</p></main><script>
      const sign = document.querySelector("p");
      const grow = async () => {
        const from = document.querySelectorAll("article").length;
        for (const text of await (await fetch("/more?from=" + from)).json()) sign.insertAdjacentHTML("beforebegin", '<article style="height:200px">' + text + "</article>");
        if (document.querySelectorAll("article").length === 30) sign.remove();
      };
      let loading = grow();
      new IntersectionObserver(([{ isIntersecting }]) => { if (isIntersecting) loading = loading.then(() => sign.isConnected && grow()); }, { rootMargin: "50px" }).observe(sign);
    </script>`;
    const seen = await read({ "/": list, "/more": ten }, { ...whole, loading: ".wait", entries: { select: "article", perLoad: 10, most: 40 } }, { limit });
    expect([entriesOf(seen), pageOf(seen)?.unsettled]).toEqual(expected);
  }, 60_000);

  test("says that text may be missing when an entry that it gives still has its placeholder", async () => {
    const seen = await read({ "/": `<main><article>One<i class="wait"> … </i></article><article>Two</article></main>` }, { ...whole, quiet: { forMs: 400, withinMs: 2_000 }, loading: ".wait", entries: { select: "article", perLoad: 1, most: 2 } }, { limit: 1 });
    expect([mainOf(seen), pageOf(seen)?.unsettled]).toEqual(["One …", true]);
  }, 30_000);

  test("gives every entry of a list with pages, also one above the number that the recipe names", async () => {
    const list = `<main></main><nav><button>1</button><button>2</button></nav><script>
      const add = () => { for (let count = 0; count < 9; count += 1) document.querySelector("main").insertAdjacentHTML("beforeend", '<article style="height:600px">Entry</article>'); };
      add();
      addEventListener("scroll", () => { if (document.querySelectorAll("article").length < 27 && scrollY + innerHeight > document.documentElement.scrollHeight - 300) add(); });
    </script>`;
    const seen = await read({ "/": list }, { ...whole, entries: { select: "article", perLoad: 25, most: 25 } }, { pager: { within: "nav", number: 1 } });
    expect([mainOf(seen)?.match(/Entry/gu)?.length, entriesOf(seen), pageOf(seen)?.further, pageOf(seen)?.unsettled]).toEqual([27, 27, true, undefined]);
  }, 40_000);

  test("gives the entries that were in view from the start, and none after the limit", async () => {
    const ad = `<article style="height:20px"></article>`;
    const entries = { select: "article", perLoad: 10, most: 40 };
    const [reused, advertised] = [await read({ "/": windowed.replace("</script>", "show();</script>") }, { ...whole, entries }, { limit: 3 }), await read({ "/": `<main>${ad}${tall("article", 12, 20)}</main>` }, { ...whole, entries }, { limit: 10 })];
    expect([mainOf(reused)?.match(/Entry \d+/gu), pageOf(reused)?.unsettled, mainOf(advertised)?.match(/Title \d+/gu)?.length, pageOf(advertised)?.unsettled]).toEqual([["Entry 1", "Entry 2", "Entry 3"], undefined, 10, undefined]);
  }, 30_000);

  const moreBelow = `const add = () => { const from = document.querySelectorAll("article").length; for (let at = from + 1; at <= from + 12; at += 1) { document.querySelector("main").insertAdjacentHTML("beforeend", '<article id="' + at + '" style="height:500px">Title ' + at + "</article>"); observer.observe(document.querySelector("main").lastElementChild); } };
    addEventListener("scroll", () => { if (document.querySelectorAll("article").length < 36 && scrollY + innerHeight > document.documentElement.scrollHeight - 300) add(); });`;

  test.each([
    ["on a page that has them all", "", 10],
    ["on a page that loads more below", moreBelow, 14],
  ])("gives no entry that has not been in view %s", async (_, script, limit) => {
    const seen = await read({ "/": `<main>${tall("article", 12, 500)}</main><script>${inView("article")} ${script}</script>`, ...lateCard }, { ...whole, entries: { select: "article", perLoad: 12, most: 36 } }, { limit });
    expect([mainOf(seen)?.match(/Title \d+/gu)?.length, textsOf(seen), entriesOf(seen), pageOf(seen)?.unsettled]).toEqual([limit, limit, limit, undefined]);
  }, 40_000);

  test("scrolls down to the button for more, and presses it there", async () => {
    const parts = `<main><ul></ul></main><script>
      const list = document.querySelector("ul");
      let loads = 0;
      const grow = () => fetch("/more").then(() => {
        loads += 1;
        for (let item = 1; item <= 10; item += 1) list.insertAdjacentHTML("beforeend", "<li style='height:200px'>Entry</li>");
        if (loads === 3) document.querySelector("main").insertAdjacentHTML("beforeend", "<button class='more'>More</button>");
        document.querySelector(".more")?.addEventListener("click", ({ target }) => { target.remove(); fetch("/pressed").then(grow); }, { once: true });
      });
      let loading = grow();
      addEventListener("scroll", () => { loading = loading.then(() => loads < 3 && scrollY + innerHeight > document.documentElement.scrollHeight - 300 ? grow() : undefined); });
    </script>`;
    const seen = await read({ "/": parts, "/more": after(100, () => json({})), "/pressed": () => json({}) }, { ...whole, entries: { select: "li", within: "main", button: ".more", perLoad: 10, most: 100 } });
    expect([entriesOf(seen), seen.site.paths.filter((at) => at === "/pressed").length, pageOf(seen)?.unsettled]).toEqual([40, 1, undefined]);
  }, 60_000);

  test("that never stands still is read at the end of its time, and says so", async () => {
    const seen = await read({ "/": `<main></main><script>setInterval(() => document.querySelector("main").append("x"), 50)</script>` }, { ...whole, quiet: { forMs: 500, withinMs: 2_000 } });
    expect([seen.label, pageOf(seen)?.unsettled]).toEqual(["read", true]);
  }, 30_000);

  test.each([[404], [429], [999], [500]])("that answers %d gives this status, its headers and the address it landed on", async (status) => {
    const seen = await read({ "/": () => sentTo("/refused"), "/refused": () => html("<main>No</main>", { status, headers: { "retry-after": "7" } }) }, whole);
    expect(seen.found).toEqual({ kind: "status", status, headers: expect.objectContaining({ "retry-after": "7" }), landing: expect.stringMatching(/\/refused$/) });
  }, 30_000);

  test.each([[429], [999]])("whose card answers %d gives this status", async (status) => {
    const seen = await read({ "/": `<main>Ada</main><script>fetch("/card")</script>`, "/card": () => json({}, status) }, whole);
    expect(seen.found).toMatchObject({ kind: "status", status });
  }, 30_000);

  test("that leads to the sign-in page of its site gives the address it landed on", async () => {
    const seen = await read({ "/": () => sentTo("/login?from=page"), "/login": "<main>Sign in</main>" }, whole);
    expect(seen.found).toEqual({ kind: "elsewhere", landing: `${seen.site.origin}/login?from=page` });
  }, 30_000);

  test("may land on the addresses its format names", async () => {
    const seen = await read({ "/": () => sentTo("/people/ada"), "/people/ada": "<main>Ada</main>" }, { ...whole, landing: ["/people/*"] });
    expect(mainOf(seen)).toBe("Ada");
  }, 30_000);

  test.each([
    ["has the sign that says so", "absent", { absent: [{ select: "#none" }] }],
    ["has neither its region nor a sign", "changed", {}],
  ] as const)("that %s is %s", async (_, kind, more) => {
    const seen = await read({ "/": `<div id="none">Nothing</div>` }, { ...whole, ...more });
    expect(seen.found).toEqual({ kind, landing: `${seen.site.origin}/` });
  }, 30_000);

  test("gives its text although it shows the sign for nothing there, when a request of it failed", async () => {
    const seen = await read({ "/": `<main>Ada<p id="none">Nothing</p></main><script>fetch("/card")</script>`, "/card": () => json({}, 500) }, { ...whole, absent: [{ select: "#none" }] });
    expect([mainOf(seen), pageOf(seen)?.unsettled]).toEqual(["Ada\n\nNothing", true]);
  }, 30_000);

  test("is there although its sign for nothing there is in it, as long as nobody sees the sign", async () => {
    const seen = await read({ "/": `<main>Ada<p id="none" style="display:none">Nothing</p></main>` }, { ...whole, absent: [{ select: "#none" }] });
    expect(mainOf(seen)).toBe("Ada");
  }, 30_000);

  test("gives no region, no link and no field that nobody can see", async () => {
    const people = { links: [{ kind: "person", path: "/reading/people/{id}" }] } satisfies Partial<Page>;
    const at = (query: string) => onSite(`people/tamsin-vale?${query}`, { regions: { main: { select: "main", characters: 10_000 }, unseen: { select: "#unseen", characters: 1_000 } }, fields: { name: "h1", unseen: "#unseen h2" }, ...people });
    const seen = await at("unseen");
    expect([Object.keys(pageOf(seen)?.regions ?? {}), Object.keys(pageOf(seen)?.fields ?? {}), linksOf(seen)?.filter(({ id }) => id === "rhea-lundqvale"), mainOf(seen)?.includes("nobody sees")]).toEqual([["main"], ["name"], [], false]);
  }, 30_000);

  test("gives a region and a link that have no box of their own", async () => {
    const seen = await read({ "/": `<style>main, a { display: contents }</style><main><a href="/people/ada">Ada</a></main>` }, { ...whole, links: [{ kind: "person", path: "/people/{id}" }] });
    expect(pageOf(seen)?.regions).toEqual({ main: { text: "Ada", links: [{ kind: "person", name: "Ada", id: "ada" }] } });
  }, 30_000);

  test("says that a region is cut when it has more links than an answer holds", async () => {
    const seen = await read({ "/": `<main>${Array.from({ length: 501 }, (_, index) => `<a href="/people/p${index}">P</a>`).join("")}</main>` }, { ...whole, links: [{ kind: "person", path: "/people/{id}" }] });
    expect([linksOf(seen)?.length, pageOf(seen)?.regions["main"]?.cut]).toEqual([500, true]);
  }, 30_000);

  test("that leads to the address for nothing there is absent", async () => {
    const seen = await read({ "/": () => sentTo("/nothing"), "/nothing": "<main>Nothing</main>" }, { ...whole, absent: [{ landing: "/nothing" }] });
    expect(seen.found).toEqual({ kind: "absent", landing: `${seen.site.origin}/nothing` });
  }, 30_000);

  test("gives the text of each region without the parts left out, its one-line fields, and says where it was cut", async () => {
    const seen = await read(
      { "/": `<main><h1>Ada\n  Lovelace</h1><p>Mathematician</p><aside>Advertisement</aside></main><footer>0123456789</footer>` },
      { regions: { main: { select: "main", omit: ["aside"], characters: 1_000 }, end: { select: "footer", characters: 4 } }, fields: { name: "h1", town: "#town" } },
    );
    expect(seen.found).toEqual({
      kind: "read",
      page: { landing: `${seen.site.origin}/`, entries: 0, fields: { name: "Ada Lovelace" }, regions: { main: { text: "Ada Lovelace\n\nMathematician", links: [] }, end: { text: "0123", links: [], cut: true } } },
    });
  }, 30_000);

  test("names a link by its address on the site, by its query, by an address outside, and by the ids in its replies", async () => {
    const long = `https://else.example/${"a".repeat(2_048)}`;
    const seen = await read(
      {
        "/": `<main>
          <a href="/people/ada-l/details">Ada</a><a href="/people/ada-l"></a><a href="/jobs?job=42">Job</a>
          <a class="out" href="/away?to=${encodeURIComponent("https://ada.example/cv")}">Site</a><a class="out" href="http://plain.example/">Plain</a><a class="out" href="${long}">Long</a>
          <a href="https://else.example/people/bob">Bob</a></main><script>fetch("/card")</script>`,
        "/card": () => json({ a: "urn:x:post:71", b: "urn:x:post:71", c: "urn:x:person:9" }),
      },
      { ...whole, links: [{ kind: "person", path: "/people/{id}" }, { kind: "job", path: "/jobs", query: "job" }, { kind: "website", select: ".out", outside: { unwrap: [{ path: "/away", query: "to" }] } }, { kind: "post", replies: ["urn:x:post:"] }] },
    );
    expect(linksOf(seen)).toEqual([
      { kind: "person", name: "Ada", id: "ada-l" },
      { kind: "job", name: "Job", id: "42" },
      { kind: "website", name: "Site", url: "https://ada.example/cv" },
      { kind: "post", name: "", id: "urn:x:post:71" },
    ]);
  }, 30_000);

  const more = (box: string) => `<main><div id="box" style="${box}"><ul></ul><div id="end" style="height:10px"></div></div></main><script>
    const list = document.querySelector("ul");
    const grow = (from) => fetch("/more?from=" + from).then((reply) => reply.json()).then((names) => { for (const name of names) { const item = document.createElement("li"); item.style.height = "150px"; item.textContent = name; list.append(item); } });
    let loading = grow(0);
    new IntersectionObserver(([end]) => { if (end.isIntersecting) loading = loading.then(() => grow(list.children.length)); }, { root: ${box === "" ? "null" : `document.querySelector("#box")`} }).observe(document.querySelector("#end"));
  </script>`;

  const ten: Handler = async (url) => {
    await Bun.sleep(100);
    const from = Number(url.searchParams.get("from"));
    return json(Array.from({ length: Math.max(0, Math.min(10, 35 - from)) }, (_item, index) => `Entry ${from + index + 1}`));
  };

  test.each([
    ["the window", "", {}],
    ["a box inside the page", "height:400px;overflow:auto", { within: "#box" }],
  ] as const)("loads the entries that come when somebody scrolls %s, up to the limit and up to the end", async (_, box, within) => {
    const routes = { "/": more(box), "/more": ten };
    const entries = { select: "li", perLoad: 10, most: 100, ...within };
    const [limited, all] = [await read(routes, { ...whole, entries }, { limit: 15 }), await read(routes, { ...whole, entries }, { limit: 100 })];
    expect([(entriesOf(limited) ?? 0) >= 15 && (entriesOf(limited) ?? 0) < 35, entriesOf(all)]).toEqual([true, 35]);
  }, 60_000);

  const buttons = (extra: string) => `<main><ul><li>1</li><li>2</li></ul><button class="more" onclick="fetch('/pressed').then(() => { for (const n of [1, 2]) document.querySelector('ul').insertAdjacentHTML('beforeend', '<li>' + n + '</li>'); })">More</button>${extra}</main>`;

  const wrong = (more = "") => `<button class="more" ${more} onclick="fetch('/wrong')">More</button>`;

  test.each([
    ["presses the one button for more until it has the most entries", "", "read", 2],
    ["presses nothing outside of the list", `</main><aside>${wrong()}</aside><main>`, "read", 2],
    ["presses nothing that cannot be seen", wrong(`style="display:none"`), "read", 2],
    ["presses nothing that is hidden in its place", wrong(`style="visibility:hidden"`), "read", 2],
    ["presses nothing that has no size", wrong(`style="width:0;height:0;padding:0;border:0;overflow:hidden"`), "read", 2],
    ["presses nothing when two buttons fit", wrong(), "changed", 0],
    ["presses nothing that lies under another part of the page", `<div style="position:fixed;inset:0" onclick="fetch('/wrong')"></div>`, "changed", 0],
  ] as const)("%s", async (_, extra, label, presses) => {
    const seen = await read({ "/": buttons(extra), "/pressed": () => json({}), "/wrong": () => json({}) }, { ...whole, entries: { select: "li", within: "main", button: ".more", perLoad: 2, most: 6 } }, { limit: 100 });
    expect([seen.label, seen.site.paths.filter((at) => at === "/pressed").length, seen.site.paths.includes("/wrong")]).toEqual([label, presses, false]);
  }, 30_000);

  test("presses the button for more only as often as the most entries need, and says that there is more", async () => {
    const slow = `<main><ul><li>1</li></ul><button class="more" onclick="fetch('/pressed').then(() => document.querySelector('ul').insertAdjacentHTML('beforeend', '<li>2</li>'))">More</button></main>`;
    const seen = await read({ "/": slow, "/pressed": () => json({}) }, { ...whole, entries: { select: "li", within: "main", button: ".more", perLoad: 2, most: 6 } });
    expect([seen.label, entriesOf(seen), seen.site.paths.filter((at) => at === "/pressed").length, pageOf(seen)?.unsettled]).toEqual(["read", 4, 3, true]);
  }, 30_000);

  test("presses nothing when another button lies under the mouse once it arrives", async () => {
    const swapping = `<main><ul><li>1</li></ul><button class="more" onclick="fetch('/pressed')">More</button></main><script>
      document.querySelector(".more").addEventListener("mousemove", ({ target }) => { target.outerHTML = '<button class="other" onclick="fetch(\\'/wrong\\')">Delete</button>'; });
    </script>`;
    const seen = await read({ "/": swapping, "/pressed": () => json({}), "/wrong": () => json({}) }, { ...whole, entries: { select: "li", within: "main", button: ".more", perLoad: 2, most: 6 } });
    expect([seen.label, seen.site.paths.filter((at) => at === "/pressed" || at === "/wrong")]).toEqual(["changed", []]);
  }, 30_000);

  const showAll = (more = "") => ({ "/": `<main><p>Three</p><a class="all" href="/all">Show all</a>${more}</main>`, "/all": "<main><p>Everything</p></main>" });

  test.each([
    ["is pressed once, and the page behind it is read", "", "Everything"],
    ["is missing on the page", undefined, "Three"],
    ["is there twice", `<a class="all" href="/wrong">Show all</a>`, "changed"],
  ] as const)("whose one element to press %s", async (_, more, expected) => {
    const seen = await read(more === undefined ? { "/": "<main>Three</main>" } : showAll(more), { ...whole, press: ".all", landing: ["/all"] });
    expect([mainOf(seen), seen.site.paths.includes("/wrong")]).toEqual([expected, false]);
  }, 30_000);

  test("names the parts of its address that the site keeps", async () => {
    const seen = await read({ "/": `<main>Ada</main><script>history.replaceState(null, "", "/?city=Turin")</script>` }, { ...whole, kept: ["city", "school"] });
    expect(pageOf(seen)?.kept).toEqual(["city"]);
  }, 30_000);

  const marked = `<main>
    <div data-key="menu-actions-71"><b>Ada</b></div><div data-key="menu-actions-" aria-label="No number"></div><div data-key="72 73" data-other="x-74">Bob</div><div data-key="menu-actions-99" style="display:none">Eve</div>
    <a href="/search?city=%5B%2242%22%2C%2243%22%5D">Turin</a><a href="/search?city=44">Milan</a><a href="/search?city=%5B%5D">Nowhere</a></main>`;

  const byMark: readonly [PageLink, ...PageLink[]] = [
    { kind: "contact", select: "div", attributes: [{ name: "data-key", after: "menu-actions-" }, { name: "data-other", after: "x-" }] },
    { kind: "city", path: "/search", query: "city" },
  ];

  test("names a link by a mark of its element, and by the first entry of a list in its query", async () => {
    expect(linksOf(await read({ "/": marked }, { ...whole, links: byMark }))).toEqual([
      { kind: "city", name: "Turin", id: "42" },
      { kind: "city", name: "Milan", id: "44" },
      { kind: "contact", name: "Ada", id: "71" },
      { kind: "contact", name: "Bob", id: "74" },
    ]);
  }, 30_000);

  test("cuts names and fields at 200 characters, and leaves out a link whose id is longer", async () => {
    const long = "a".repeat(300);
    const seen = await read({ "/": `<main><h1>${long}</h1><a href="/people/ada">${long}</a><a href="/people/${long}">Bob</a></main>` }, { ...whole, fields: { name: "h1" }, links: [{ kind: "person", path: "/people/{id}" }] });
    expect([pageOf(seen)?.fields, linksOf(seen)]).toEqual([{ name: "a".repeat(200) }, [{ kind: "person", name: "a".repeat(200), id: "ada" }]]);
  }, 30_000);

  const onSite = (query: string, page: Page, more: Partial<PageVisit> = {}) =>
    run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        yield* site.clearArrivals;
        const reader = yield* readerAt(browser, site.origin);
        const exit = yield* Effect.exit(reader.visit(visitTo(`${site.origin}/reading/${query}`, { quiet: quick, ...page }, { ...upToMost(page, more), ...more })));
        return { found: Exit.isSuccess(exit) ? exit.value : undefined, label: labelled(exit), presses: (yield* site.arrivals).flatMap(({ method, path: at }) => (method === "POST" ? [at.replace("/reading/pressed/", "")] : [])) };
      }),
    );

  const posts: Page = { regions: { main: { select: "#list", characters: 100_000 } } };

  test.each<[string, string, ReadonlyArray<unknown>]>([
    ["two buttons that can be seen", "shown=2", ["changed", undefined, undefined]],
    ["only a button that is hidden", "shown=0&hidden=1", ["read", 5, true]],
    ["only a button outside of it", "shown=0&outside=1", ["read", 5, true]],
    ["no button", "shown=0", ["read", 5, true]],
  ])("a list with %s presses nothing, and gives its entries unless two buttons fit", async (_, buttons, expected) => {
    const seen = await onSite(`list?by=button&size=5&end=20&${buttons}`, { ...posts, entries: { select: "article", within: "#list", button: ".more", perLoad: 5, most: 50 } });
    expect([seen.label, entriesOf(seen), pageOf(seen)?.unsettled, seen.presses]).toEqual([...expected, []] as never);
  }, 30_000);

  test("a list that grows by one button is read to its end, past a hidden button and one outside of it", async () => {
    const seen = await onSite("list?by=button&size=5&end=12&hidden=1&outside=1", { ...posts, entries: { select: "article", within: "#list", button: ".more", perLoad: 5, most: 50 } });
    expect([seen.label, entriesOf(seen), [...new Set(seen.presses)], pageOf(seen)?.unsettled]).toEqual(["read", 12, ["shown-1"], undefined]);
  }, 40_000);

  test("a list with a button presses nothing when the entries in view are enough", async () => {
    const seen = await onSite("list?by=button&size=10&end=40&height=500", { ...posts, entries: { select: "article", within: "#list", button: ".more", perLoad: 10, most: 50 } }, { limit: 10 });
    expect([entriesOf(seen), seen.presses, pageOf(seen)?.unsettled]).toEqual([10, [], undefined]);
  }, 40_000);

  test.each([
    ["is missing", "people/tamsin-vale/experience?cards=4", "Text of note 4", []],
    ["cannot be seen", "list?by=button&shown=0&outside=0&hidden=1", "Post 10", []],
    ["changes nothing", "list?by=button&shown=0&outside=1", "Post 10", ["outside-1"]],
  ] as const)("whose element to press %s gives its text, and says that more may be there", async (_, query, text, presses) => {
    const seen = await onSite(query, { ...whole, press: ".more" });
    expect([mainOf(seen)?.includes(text), pageOf(seen)?.unsettled, seen.presses]).toEqual([true, true, presses] as never);
  }, 30_000);

  const inTime = (query: string, entries: Partial<NonNullable<Page["entries"]>> = {}, seconds = 45, more: Partial<Page> = {}) =>
    onSite(`list?${query}`, { ...posts, quiet: { forMs: 1_000, withinMs: 15_000 }, entries: { select: "article", perLoad: 10, most: 50, ...entries }, ...more }, { limit: 50, notAfter: Date.now() + seconds * 1_000 });

  test.each([
    ["700 px", "by=window&height=700&ahead=300"],
    ["900 px", "by=window&height=900&ahead=300"],
    ["1,100 px, where more comes early", "by=window&height=1100&ahead=1000"],
    ["900 px in a box of its own", "by=box&height=900&ahead=300"],
  ])("a list with entries of %s is read up to the limit", async (_, query) => {
    const seen = await inTime(query, query.startsWith("by=box") ? { within: "#list" } : {});
    expect([(entriesOf(seen) ?? 0) >= 50, pageOf(seen)?.unsettled]).toEqual([true, undefined]);
  }, 60_000);

  test("a list that brings fewer entries than its recipe says is read up to the limit, or says that there is more", async () => {
    const seen = await inTime("by=window&size=4&height=900&ahead=300");
    expect([seen.label, (entriesOf(seen) ?? 0) >= 50 || pageOf(seen)?.unsettled]).toEqual(["read", true]);
  }, 60_000);

  test.each([
    ["at once", 0],
    ["after the wheel has reached the end", 600],
  ])("a list of tall entries that loads more %s is read to its end, and is whole", async (_, delay) => {
    const seen = await inTime(`by=window&height=900&ahead=300&end=23&delay=${delay}`);
    expect([entriesOf(seen), pageOf(seen)?.unsettled]).toEqual([23, undefined]);
  }, 60_000);

  test("a list says that there is more when the time is over", async () => {
    const seen = await inTime("by=window&height=900&ahead=300&delay=1500", {}, 5);
    expect([seen.label, (entriesOf(seen) ?? 0) < 50, pageOf(seen)?.unsettled]).toEqual(["read", true, true]);
  }, 60_000);

  test("turns the wheel on while the page sends a request for each part that comes into view", async () => {
    const reporting = more("").replaceAll("150px", "900px").replace("</script>", `let isSent = false; addEventListener("scroll", () => { if (isSent) return; isSent = true; fetch("/seen"); setTimeout(() => { isSent = false; }, 300); }); </script>`);
    const seen = await read({ "/": reporting, "/more": ten, "/seen": after(500, () => json({})) }, { ...whole, entries: { select: "li", perLoad: 10, most: 30 } });
    expect([entriesOf(seen), pageOf(seen)?.unsettled]).toEqual([30, undefined]);
  }, 40_000);

  test("does not take an entry that is empty or that nobody can see for one it has read", async () => {
    const at = (entry: string) => read({ "/": `<main><ul><li>1</li><li>2</li>${entry}</ul></main>` }, { ...whole, entries: { select: "li", perLoad: 3, most: 3 } });
    const [hidden, empty] = [await at("<li hidden>3</li>"), await at(`<li style="height:20px"></li>`)];
    expect([entriesOf(hidden), pageOf(hidden)?.unsettled, entriesOf(empty), pageOf(empty)?.unsettled]).toEqual([2, undefined, 3, true]);
  }, 30_000);

  const windowed = `<main><div id="list" style="position:relative;height:6000px"></div></main><script>
    const show = () => {
      const first = Math.floor(scrollY / 150);
      document.querySelector("#list").innerHTML = Array.from({ length: 10 }, (_, index) => first + index).filter((at) => at < 40).map((at) => '<article style="position:absolute;top:' + at * 150 + 'px">Entry ' + (at + 1) + "</article>").join("");
    };
    addEventListener("scroll", show);
  </script>`;

  test.each([
    ["", "show();"],
    [", and shows none before it is scrolled", ""],
  ])("says that entries are missing when the page takes the first ones away while it scrolls%s", async (_, begins) => {
    const seen = await read({ "/": windowed.replace("</script>", `${begins}</script>`) }, { ...whole, entries: { select: "article", perLoad: 10, most: 40 } });
    expect([seen.label, pageOf(seen)?.unsettled]).toEqual(["read", true]);
  }, 40_000);

  test("brings every entry into view, because some pages fill one only then", async () => {
    const filled = `<main>${`<article style="height:300px"></article>`.repeat(30)}</main><script>
      const seen = new IntersectionObserver((entries) => { for (const { isIntersecting, target } of entries) if (isIntersecting) target.textContent = "Filled"; });
      for (const entry of document.querySelectorAll("article")) seen.observe(entry);
    </script>`;
    const seen = await read({ "/": filled }, { ...whole, entries: { select: "article", perLoad: 10, most: 30 } });
    expect([mainOf(seen)?.match(/Filled/gu)?.length, pageOf(seen)?.unsettled]).toEqual([30, undefined]);
  }, 40_000);

  const pageAt = (number: number, query: string) => onSite(`list?by=numbers&size=3&${query}`, { ...posts, quiet: { forMs: 300, withinMs: 8_000 }, entries: { select: "article", perLoad: 3, most: 3 } }, { pager: { within: "nav", number } });

  test.each<[string, number, string, string, ReadonlyArray<string>]>([
    ["at once when the bar shows it", 9, "end=27&bar=short", "Post 25", ["page-9"]],
    ["by way of the numbers before it", 5, "end=27&bar=short", "Post 13", ["page-3", "page-5"]],
    ["by way of the numbers before it, in a bar that does not show its last one", 5, "end=27&bar=open", "Post 13", ["page-3", "page-5"]],
    ["as absent when the last number is lower", 12, "end=27&bar=short", "absent", ["page-9"]],
    ["as absent once the bar ends", 8, "end=18&bar=open", "absent", ["page-3", "page-5", "page-6"]],
    ["by way of a bar that slides", 6, "end=60&bar=slide", "Post 16", ["page-5", "page-6"]],
    ["by way of a bar that slides, with four numbers before it", 11, "end=60&bar=slide", "Post 31", ["page-5", "page-7", "page-9", "page-11"]],
    ["as absent once a bar that slides ends", 9, "end=21&bar=slide", "absent", ["page-5", "page-7"]],
    ["as the fifth number that it presses", 11, "end=60&bar=short", "Post 31", ["page-3", "page-5", "page-7", "page-9", "page-11"]],
    ["as changed after four numbers on the way", 14, "end=60&bar=short", "changed", ["page-3", "page-5", "page-7", "page-9"]],
    ["as changed without a bar", 2, "end=27&bar=none", "changed", []],
  ])("gives a page of results %s", async (_, number, query, text, presses) => {
    const seen = await pageAt(number, query);
    expect([mainOf(seen)?.includes(text), seen.presses, pageOf(seen)?.unsettled]).toEqual([true, presses, undefined] as never);
  }, 60_000);

  test("goes back to the top of a page of results, so that its entries fill in view", async () => {
    const numbered = `<main></main><footer style="height:900px"></footer><nav><button>1</button><button>2</button></nav><script>
      const observer = new IntersectionObserver((seen) => { for (const { isIntersecting, target } of seen) if (isIntersecting) { observer.unobserve(target); setTimeout(() => target.append(" Text"), 300); } });
      const draw = (page) => { document.querySelector("main").innerHTML = ('<article style="height:38px">Title ' + page + "</article>").repeat(10); for (const entry of document.querySelectorAll("article")) observer.observe(entry); };
      draw(1);
      document.querySelector("nav").addEventListener("click", ({ target }) => draw(target.textContent));
    </script>`;
    const seen = await read({ "/": numbered }, { ...whole, entries: { select: "article", perLoad: 10, most: 10 } }, { pager: { within: "nav", number: 2 } });
    expect([mainOf(seen)?.match(/Title 2 Text/gu)?.length, pageOf(seen)?.unsettled]).toEqual([10, undefined]);
  }, 30_000);

  test("waits for the entries of the page whose number it pressed, and gives no old ones in their place", async () => {
    const numbered = (delay: number, withinMs: number) => onSite(`list?by=numbers&size=3&end=9&delay=${delay}`, { ...posts, quiet: { forMs: 300, withinMs }, entries: { select: "article", perLoad: 3, most: 3 } }, { pager: { within: "nav", number: 2 } });
    const first = mainOf(await onSite("list?by=numbers&size=3&end=9", posts));
    const [late, never] = [await numbered(2_000, 8_000), await numbered(6_000, 2_000)];
    expect([late.label, late.presses, entriesOf(late), mainOf(late) === first, never.label]).toEqual(["read", ["page-2"], 3, false, "changed"]);
  }, 60_000);

  test("names an address to apply at a company only if it is encrypted and short enough, also behind a page of the site", async () => {
    const apply: Page = { regions: { main: { select: "main", characters: 10_000 } }, links: [{ kind: "application", select: `a[target="_blank"]`, outside: { unwrap: [{ path: "/reading/go", query: "url" }] } }] };
    const seen: Array<unknown> = [];
    for (const way of ["https", "http", "script", "long"]) for (const wrapped of ["", "&wrapped"]) seen.push((linksOf(await onSite(`jobs/4100000001?apply=${way}${wrapped}`, apply)) ?? ["not read"]).map((link) => (typeof link === "string" ? link : link.url)));
    expect(seen).toEqual([["https://careers.example/openings/7?from=board"], ["https://careers.example/openings/7?from=board"], [], [], [], [], [], []]);
  }, 90_000);

  const pages = `<main><p>Page 1</p><nav><button onclick="location.hash = this.textContent; document.querySelector('p').textContent = 'Page ' + this.textContent">1</button><button onclick="document.querySelector('p').textContent = 'Page 2'">2</button><button onclick="document.querySelector('p').textContent = 'Page 12'">12</button></nav></main>`;

  test.each<[string, number, string, string, true | undefined, true | undefined]>([
    ["offers a further page when its bar shows a higher number", 1, "end=27&bar=short", "Post 1", true, undefined],
    ["ends at the last number of its bar, full as it is", 9, "end=27&bar=short", "Post 25", undefined, undefined],
    ["ends when its bar has one number", 1, "end=3", "Post 1", undefined, undefined],
    ["ends without a bar when it is not full", 1, "end=2&bar=none", "Post 1", undefined, undefined],
    ["ends without a bar when it is full, and says that more may be there", 1, "end=3&bar=none", "Post 1", undefined, true],
  ])("a page of results %s", async (_, number, query, text, further, unsettled) => {
    const seen = await pageAt(number, query);
    expect([mainOf(seen)?.includes(text), pageOf(seen)?.further, pageOf(seen)?.unsettled]).toEqual([true, further, unsettled]);
  }, 30_000);

  test.each([
    ["goes on after its last number", `<nav><button>1</button><span>\u2026</span></nav>`, true, undefined],
    ["has a control after its last number", `<nav><button>1</button><button aria-label="Next page">\u203A</button></nav>`, true, undefined],
    ["has a control after its last number that cannot be pressed", `<nav><button>1</button><button disabled>\u203A</button></nav>`, undefined, undefined],
    ["cannot be seen", `<nav style="display:none"><button>1</button><button>2</button></nav>`, undefined, true],
  ] as const)("a page of results whose bar %s says whether there are more", async (_, bar, further, unsettled) => {
    const seen = await read({ "/": `<main><p>Ada</p>${bar}</main>` }, { ...whole, entries: { select: "p", perLoad: 1, most: 1 } }, { pager: { within: "nav", number: 1 } });
    expect([pageOf(seen)?.further, pageOf(seen)?.unsettled]).toEqual([further, unsettled]);
  }, 30_000);

  test("opens the page of results whose number stands in the bar, and gives none for a number above the last", async () => {
    const at = (number: number) => read({ "/": pages }, { regions: { main: { select: "p", characters: 100 } } }, { pager: { within: "nav", number } });
    expect([mainOf(await at(1)), mainOf(await at(2)), mainOf(await at(13)), mainOf(await at(3))]).toEqual(["Page 1", "Page 2", "absent", "changed"]);
  }, 30_000);

  test("goes on past a dialog of the page, and past the question before it leaves", async () => {
    const pages = { "/": `<main>Ada</main><script>alert("Hello"); addEventListener("beforeunload", (event) => event.preventDefault());</script>`, "/next": "<main>Next</main>" };
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* servedBy(pages);
          const reader = yield* readerAt(browser, site.origin);
          const before = textIn(yield* reader.visit(visitTo(`${site.origin}/`)));
          const session = yield* attach(browser, reader.targetId);
          yield* browser.call("Runtime.evaluate", { expression: "0", userGesture: true }, session.id);
          return [before, textIn(yield* reader.visit(visitTo(`${site.origin}/next`)))];
        }),
      ),
    );
    expect(seen).toEqual(["Ada", "Next"]);
  }, 30_000);

  test("goes on when frames of it vanish before their document is let through", async () => {
    const vanishing = `<main>Ada</main><iframe id="held" src="/frame"></iframe><script>
      const adding = setInterval(() => { for (const stays of [0, 1, 2]) { const frame = document.createElement("iframe"); frame.src = "/frame"; document.body.append(frame); setTimeout(() => frame.remove(), stays); } }, 50);
      setTimeout(() => clearInterval(adding), 1_000);
    </script>`;
    const answers = new Set<string>();
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* servedBy({ "/": vanishing, "/frame": "Frame" });
          let vanishes: Effect.Effect<unknown> = Effect.void;
          const late: Generation = {
            ...browser,
            call: (method, ...rest) => {
              const answer = browser.call(method, ...rest);
              return method === "Fetch.continueRequest" && site.paths.includes("/") ? Effect.andThen(vanishes, Effect.tapError(answer, ({ _tag }) => Effect.sync(() => answers.add(_tag)))) : answer;
            },
          };
          const reader = yield* readerAt(late, site.origin);
          const session = yield* attach(browser, reader.targetId);
          vanishes = Effect.andThen(Effect.ignore(browser.call("Runtime.evaluate", { expression: `document.querySelector("#held")?.remove()` }, session.id)), Effect.sleep(Duration.millis(100)));
          return textIn(yield* reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 1_500, withinMs: 10_000 } })));
        }),
      ),
    );
    expect([seen, [...answers]]).toEqual(["Ada", ["Refused"]]);
  }, 30_000);

  const small = `style="position:fixed;right:0;bottom:0;width:80px;height:40px"`;

  const interruptions = {
    "a dialog": `const dialog = document.createElement("dialog"); dialog.textContent = "Is it you?"; document.body.append(dialog); dialog.showModal();`,
    "a dialog drawn by the page": `document.body.insertAdjacentHTML("beforeend", '<div role="dialog" aria-modal="true" ${small}>Is it you?</div>');`,
    "a question in the page's own text": `document.querySelector("main").insertAdjacentHTML("beforeend", '<div role="alertdialog" ${small}>Is it you?</div>');`,
    "a dialog inside a shadow root": `const host = document.createElement("div"); document.body.append(host); host.attachShadow({ mode: "open" }).innerHTML = '<div><div role="dialog" aria-modal="true" ${small}>Is it you?</div></div>';`,
    "the address of the sign-in page": `history.pushState(null, "", "/login");`,
    "the address of a security check": `history.pushState(null, "", "/checkpoint/challenge/7");`,
  } as const;

  const landsAt: Readonly<Record<string, string>> = { "the address of the sign-in page": "/login", "the address of a security check": "/checkpoint/challenge/7" };

  const interrupted = (name: string, origin: string) => ({ kind: name in landsAt ? "elsewhere" : "changed", landing: `${origin}${landsAt[name] ?? "/"}` });

  const named = Object.entries(interruptions);

  test("gives no text when a dialog comes 6.5 s after it has loaded, while a card is on its way", async () => {
    const routes = { "/": `<main>Ada</main><script>fetch("/card"); addEventListener("load", () => setTimeout(() => { ${interruptions["a dialog"]} }, 6_500));</script>`, "/card": after(7_500, () => json({})) };
    const seen = await read(routes, { ...whole, quiet: { forMs: 1_000, withinMs: 15_000 } });
    expect(seen.found).toEqual(interrupted("a dialog", seen.site.origin) as never);
  }, 40_000);

  test.each(named)("gives no text when %s comes late", async (name, script) => {
    const seen = await read({ "/": `<main>Ada</main><script>fetch("/card"); setTimeout(() => { ${script} }, 800);</script>`, "/card": after(1_200, () => json({})) }, whole);
    expect(seen.found).toEqual(interrupted(name, seen.site.origin) as never);
  }, 30_000);

  test.each(named)("presses no second time once %s is there", async (name, script) => {
    const list = `<main><ul><li>1</li></ul><button class="more" onclick="fetch('/pressed').then(() => { document.querySelector('ul').append(document.createElement('li')); setTimeout(() => { ${script.replaceAll('"', "&quot;")} }, 100); })">More</button></main>`;
    const seen = await read({ "/": list, "/pressed": () => json({}) }, { ...whole, entries: { select: "li", within: "main", button: ".more", perLoad: 1, most: 9 } });
    expect([seen.found, seen.site.paths.filter((at) => at === "/pressed").length]).toEqual([interrupted(name, seen.site.origin), 1] as never);
  }, 30_000);

  test.each(named)("presses nothing when %s comes between the look at the page and the press", async (name, script) => {
    const list = `<main><ul><li>1</li></ul><button class="more" onclick="fetch('/pressed')">More</button></main><script>document.querySelector(".more").addEventListener("mousemove", () => { ${script} }, { once: true });</script>`;
    const seen = await read({ "/": list, "/pressed": () => json({}) }, { ...whole, entries: { select: "li", within: "main", button: ".more", perLoad: 1, most: 9 } });
    expect([seen.found, seen.site.paths.includes("/pressed")]).toEqual([interrupted(name, seen.site.origin), false] as never);
  }, 30_000);

  test("opens no further page of results while a dialog asks something", async () => {
    const seen = await read({ "/": `<main>Page 1</main><nav><button onclick="fetch('/pressed')">2</button></nav><script>${interruptions["a dialog drawn by the page"]}</script>`, "/pressed": () => json({}) }, whole, { pager: { within: "nav", number: 2 } });
    expect([seen.label, seen.site.paths.includes("/pressed")]).toEqual(["changed", false]);
  }, 30_000);

  test.each([
    ["the dialog that holds its region", `<dialog><section>Ada</section></dialog><script>document.querySelector("dialog").showModal()</script>`],
    ["a chat window", `<section>Ada</section><div role="dialog" ${small}>Chat</div>`],
    ["an empty place for dialogs", `<section>Ada</section><div role="dialog" aria-modal="true"></div>`],
    ["a dialog nobody sees", `<section>Ada</section><div role="dialog" aria-modal="true" style="display:none">Is it you?</div>`],
  ])("is read as usual with %s", async (_, body) => {
    expect(mainOf(await read({ "/": `<main>${body}</main>` }, { regions: { main: { select: "section", characters: 100 } } }))).toBe("Ada");
  }, 30_000);

  test.each([
    ["never answers", () => new Promise<Answer>(() => {})],
    ["hangs in its script", () => html(`<main>Ada</main><script>for (;;) {}</script>`)],
  ] as const)("that %s ends with ReplyLost", async (_, answer) => {
    expect((await read({ "/": answer }, { ...whole, quiet: { forMs: 500, withinMs: 1_500 } })).label).toBe("ReplyLost");
  }, 40_000);

  const ended = (end: (targetId: string) => Effect.Effect<unknown, unknown>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* servedBy({ "/": `<main>Ada</main>` });
          const reader = yield* readerAt(browser, site.origin);
          const reading = yield* Effect.forkScoped(Effect.exit(reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 5_000, withinMs: 10_000 } }))));
          yield* Effect.sleep(Duration.millis(500));
          yield* Effect.ignore(end(reader.targetId));
          const exit = yield* Effect.timeoutOption(Fiber.join(reading), Duration.seconds(3));
          return Option.match(exit, { onNone: () => "still reading", onSome: labelled });
        }),
      ),
    );

  test("whose tab somebody closes ends with SessionUnavailable", async () => {
    expect(await ended((targetId) => browser.call("Target.closeTarget", { targetId }))).toBe("SessionUnavailable");
  }, 30_000);

  const drawnAfter = (milliseconds: number, more: () => Partial<PageVisit> = () => ({})) => {
    const late: Generation = {
      ...browser,
      call: (method, params, sessionId, within) =>
        browser.call(method, method === "Runtime.evaluate" && params !== undefined && "expression" in params ? { ...params, expression: String(params.expression).replace("requestAnimationFrame(", `((draw) => setTimeout(() => requestAnimationFrame(draw), ${milliseconds}))(`) } : params, sessionId, within),
    };
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* servedBy({ "/": "<main>Ada</main>" });
          const reader = yield* readerAt(late, site.origin);
          const begun = Date.now();
          const exit = yield* Effect.exit(reader.visit(visitTo(`${site.origin}/`, undefined, more())));
          return { found: Exit.isSuccess(exit) ? textIn(exit.value) : labelled(exit), took: Date.now() - begun };
        }),
      ),
    );
  };

  test("in a tab that draws its first picture after 2 s is read", async () => {
    expect((await drawnAfter(2_000)).found).toBe("Ada");
  }, 30_000);

  test("waits for the first picture no longer than the call may take", async () => {
    const { found, took } = await drawnAfter(60_000, () => ({ notAfter: Date.now() + 2_500 }));
    expect([found, took < 4_500]).toEqual(["PageNotDrawn", true]);
  }, 30_000);

  test.skipIf(process.platform === "darwin")("in a tab that draws nothing ends with PageNotDrawn", async () => {
    const hidden = browser.call("Target.createTarget", { url: "about:blank", background: true, hidden: true }).pipe(Effect.flatMap((created) => Effect.orDie(Schema.decodeUnknownEffect(Created)(created))), Effect.map(({ targetId }) => targetId));
    const label = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* servedBy({ "/": "<main>Ada</main>" });
          const reader = yield* pageReader(browser, { account, origin: site.origin, create: hidden, prepare: prepared(browser) });
          return labelled(yield* Effect.exit(reader.visit(visitTo(`${site.origin}/`))));
        }),
      ),
    );
    expect(label).toBe("PageNotDrawn");
  }, 30_000);

  test("waits until the read before it in the same Chrome is over", async () => {
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const other = yield* servedBy({});
          const site = yield* servedBy({ "/": "<main>Ada</main>", "/away": `<main>Ada</main><script>setTimeout(() => { location.href = "${other.origin}/"; }, 600)</script>` });
          const reading = (at: string) => Effect.scoped(Effect.flatMap(readerAt(browser, site.origin), (reader) => Effect.exit(reader.visit(visitTo(`${site.origin}${at}`, { ...whole, quiet: { forMs: 1_500, withinMs: 8_000 } })))));
          const [away, plain] = yield* Effect.all([reading("/away"), Effect.andThen(Effect.sleep(Duration.millis(200)), reading("/"))], { concurrency: 2 });
          return { away: labelled(away), plain: labelled(plain), other: other.paths };
        }),
      ),
    );
    expect(seen).toEqual({ away: "OriginDenied", plain: "read", other: [] });
  }, 40_000);

  test("gives no text when a part to leave out is no selector", async () => {
    const seen = await read({ "/": "<main>Ada</main>" }, { regions: { main: { select: "main", omit: ["p { } main { color: red } x"], characters: 100 } } });
    expect(seen.label).toBe("ReplyLost");
  }, 30_000);

  const stops = {
    "is cancelled": (reading: Effect.Effect<unknown, unknown>, at: Duration.Duration) => Effect.flatMap(Effect.forkScoped(Effect.exit(reading)), (fiber) => Effect.andThen(Effect.sleep(at), Fiber.interrupt(fiber))),
    "runs out of time": (reading: Effect.Effect<unknown, unknown>, at: Duration.Duration) => Effect.exit(Effect.timeoutOption(reading, at)),
  } as const;

  test.each(["is cancelled", "runs out of time"] as const)("leaves no document of the first tab waiting when the read %s, at any moment", async (how) => {
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* servedBy({ "/": "<main>Ada</main>", "/first": "<main>First</main>" });
          const first = yield* attach(browser, yield* blank(browser));
          const loaded: Array<boolean> = [];
          for (let round = 0; round < 12; round += 1) {
            const at = round * 25;
            const reading = Effect.scoped(Effect.flatMap(readerAt(browser, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/`))));
            const moving = yield* Effect.forkScoped(Effect.andThen(Effect.sleep(Duration.millis(Math.max(0, at - 5))), Effect.exit(first.send("Page.navigate", { url: `${site.origin}/first?${round}`, transitionType: "auto_toplevel" }, Duration.seconds(4)))));
            yield* stops[how](reading, Duration.millis(at));
            const moved = yield* Fiber.join(moving);
            loaded.push(Exit.isSuccess(moved) && moved.value.errorText === undefined);
          }
          return loaded;
        }),
      ),
    );
    expect(seen).toEqual(Array.from({ length: 12 }, () => true));
  }, 90_000);

  test("lets a hidden first tab load while its own tab takes long to close", async () => {
    const closing = Deferred.makeUnsafe<void>();
    const slow: Generation = { ...browser, call: (method, ...rest) => (method === "Target.closeTarget" ? Effect.andThen(Deferred.succeed(closing, undefined), Effect.delay(browser.call(method, ...rest), Duration.seconds(4))) : browser.call(method, ...rest)) };
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* servedBy({ "/": "<main>Ada</main>", "/first": "<main>First</main>" });
          const first = yield* attach(browser, yield* blank(browser, { background: true, hidden: true }));
          const reading = yield* Effect.forkScoped(Effect.scoped(Effect.flatMap(readerAt(slow, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/`)))));
          yield* Deferred.await(closing);
          const moved = yield* Effect.exit(first.send("Page.navigate", { url: `${site.origin}/first`, transitionType: "auto_toplevel" }, Duration.seconds(2)));
          const stillClosing = reading.pollUnsafe() === undefined;
          yield* Fiber.join(reading);
          return [Exit.isSuccess(moved) && moved.value.errorText === undefined, stillClosing];
        }),
      ),
    );
    expect(seen).toEqual([true, true]);
  }, 30_000);

  const opening = (generation: Generation) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const other = yield* servedBy({});
          const site = yield* servedBy({ "/": "<main>Ada</main>" });
          const before = yield* openTabs(browser);
          const during = yield* Effect.scoped(
            Effect.gen(function* () {
              const reader = yield* readerAt(generation, site.origin);
              const session = yield* attach(browser, reader.targetId);
              const reading = yield* Effect.forkScoped(Effect.exit(reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 4_000, withinMs: 12_000 } }))));
              yield* standing(browser, session.id, site.origin);
              yield* browser.call("Runtime.evaluate", { expression: `open("${other.origin}/next", "_blank", "noopener"); 0`, userGesture: true }, session.id);
              yield* Effect.sleep(Duration.seconds(2));
              const tabs = (yield* openTabs(browser)) - before;
              return { tabs, stillReading: reading.pollUnsafe() === undefined, label: labelled(yield* Fiber.join(reading)) };
            }),
          );
          return { ...during, after: (yield* openTabs(browser)) - before, other: other.paths };
        }),
      ),
    );

  test("closes a new tab while it is still read", async () => {
    expect(await opening(browser)).toEqual({ tabs: 1, stillReading: true, label: "read", after: 0, other: [] });
  }, 40_000);

  test.skipIf(process.platform === "darwin")("sends nothing to another origin from a new tab that Chrome closes only when asked twice, and that tab is gone after the read", async () => {
    const asked = new Set<unknown>();
    const late: Generation = {
      ...browser,
      call: (method, params, ...rest) => {
        const targetId = method === "Target.closeTarget" ? Reflect.get(params ?? {}, "targetId") : undefined;
        if (targetId === undefined || asked.has(targetId)) return browser.call(method, params, ...rest);
        asked.add(targetId);
        return Effect.succeed({ success: true });
      },
    };
    expect(await opening(late)).toEqual({ tabs: 2, stillReading: true, label: "read", after: 0, other: [] });
  }, 40_000);

  test("ends without waiting for a tab that Chrome keeps for itself", async () => {
    let asked = 0;
    const own = { targetId: "CHROME-ITSELF", type: "other" };
    const crowded: Generation = {
      ...browser,
      call: (method, ...rest) =>
        method === "Target.getTargets"
          ? Effect.flatMap(Effect.flatMap(browser.call(method, ...rest), Schema.decodeUnknownEffect(Listed)).pipe(Effect.orDie), ({ targetInfos }) => Effect.sync(() => ({ targetInfos: (asked += 1) > 1 ? [...targetInfos, own] : targetInfos })))
          : browser.call(method, ...rest),
    };
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* servedBy({ "/": "<main>Ada</main>" });
          const reading = Effect.scoped(Effect.flatMap(readerAt(crowded, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/`))));
          const found = yield* Effect.timeoutOption(reading, Duration.seconds(8));
          return [Option.getOrUndefined(Option.map(found, textIn)), asked > 1];
        }),
      ),
    );
    expect(seen).toEqual(["Ada", true]);
  }, 30_000);

  test("loads nothing ahead of a click, neither on its site nor elsewhere", async () => {
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const other = yield* servedBy({});
          const rules = JSON.stringify({ prefetch: [{ source: "list", urls: ["/fetched", `${other.origin}/fetched`] }], prerender: [{ source: "list", urls: ["/rendered", `${other.origin}/rendered`] }] });
          const site = yield* servedBy({ "/": `<main>Ada</main><script type="speculationrules">${rules}</script>` });
          const reader = yield* readerAt(browser, site.origin);
          yield* reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 1_500, withinMs: 8_000 } }));
          return [...site.paths.filter((at) => at !== "/" && at !== "/favicon.ico"), ...other.paths];
        }),
      ),
    );
    expect(seen).toEqual([]);
  }, 30_000);
});

const Processes = Schema.Struct({ processInfo: Schema.Array(Schema.Struct({ type: Schema.String, id: Schema.Number })) });

const killPages = (browser: Generation) =>
  Effect.gen(function* () {
    const { processInfo } = yield* Effect.flatMap(browser.call("SystemInfo.getProcessInfo", {}), Schema.decodeUnknownEffect(Processes));
    for (const { type, id } of processInfo) if (type === "renderer") yield* Effect.exit(Effect.sync(() => process.kill(id, "SIGKILL")));
  });

const isCrash = ({ method, params }: { readonly method: string; readonly params?: unknown }, targetId: string) => method === "Target.targetCrashed" && Option.exists(Schema.decodeUnknownOption(Created)(params), (crashed) => crashed.targetId === targetId);

test("a read whose page processes all die ends within 2 s with SessionUnavailable, and the next read works", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const site = yield* servedBy({ "/": "<main>Ada</main>" });
      const browser = yield* started(yield* data);
      yield* blank(browser);
      const events = yield* browser.events;
      const lost = yield* Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* readerAt(browser, site.origin);
          const session = yield* attach(browser, reader.targetId);
          const reading = yield* Effect.forkScoped(Effect.exit(reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 10_000, withinMs: 20_000 } }))));
          yield* standing(browser, session.id, site.origin);
          yield* killPages(browser);
          while (!isCrash(yield* PubSub.take(events), reader.targetId));
          return Option.match(yield* Effect.timeoutOption(Fiber.join(reading), Duration.seconds(2)), { onNone: () => "still reading", onSome: labelled });
        }),
      );
      const next = yield* Effect.exit(Effect.scoped(Effect.flatMap(readerAt(browser, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/`)))));
      return [lost, labelled(next)];
    }),
  );
  expect(seen).toEqual(["SessionUnavailable", "read"]);
}, 90_000);

test.skipIf(process.platform === "darwin")("a tab without an opener whose process dies is closed with the read, and sends nothing to the other origin", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const other = yield* servedBy({});
      const site = yield* servedBy({ "/": "<main>Ada</main>" });
      const browser = yield* started(yield* data);
      yield* blank(browser);
      const label = yield* Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* readerAt(browser, site.origin);
          yield* browserOf(browser)("Target.setDiscoverTargets", { discover: true, filter: [{}] });
          const events = yield* browser.events;
          const session = yield* attach(browser, reader.targetId);
          const reading = yield* Effect.forkScoped(Effect.exit(reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 3_000, withinMs: 10_000 } }))));
          yield* standing(browser, session.id, site.origin);
          yield* browser.call("Runtime.evaluate", { expression: `open("${other.origin}/next", "_blank", "noopener"); open("about:blank", "_blank", "noopener"); 0`, userGesture: true }, session.id);
          yield* killPages(browser);
          while (!isCrash(yield* PubSub.take(events), reader.targetId));
          return labelled(yield* Fiber.join(reading));
        }),
      );
      return [label, yield* openTabs(browser), other.paths];
    }),
  );
  expect(seen).toEqual(["SessionUnavailable", 1, []]);
}, 90_000);

test("a read ends with SessionUnavailable when Chrome is gone, and nothing waits for it", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const site = yield* servedBy({ "/": "<main>Ada</main>" });
      const browser = yield* started(yield* data);
      const reading = yield* Effect.forkScoped(Effect.exit(Effect.scoped(Effect.flatMap(readerAt(browser, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 10_000, withinMs: 20_000 } }))))));
      yield* waitFor("the request of the page", Effect.sync(() => site.paths.includes("/")), (arrived) => arrived);
      process.kill(browser.pid, "SIGKILL");
      return Option.match(yield* Effect.timeoutOption(Fiber.join(reading), Duration.seconds(5)), { onNone: () => "still reading", onSome: labelled });
    }),
  );
  expect(seen).toBe("SessionUnavailable");
}, 90_000);

test("a profile from before gets the setting against loading ahead at its next start, and keeps its other settings", async () => {
  const settings = await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const layout = legacyLayout(directory);
      const file = path.join(layout.profile, "Default", "Preferences");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ net: { network_prediction_options: 0 }, intl: { accept_languages: "de" } }));
      yield* Effect.scoped(started(directory));
      return JSON.parse(readFileSync(file, "utf8"));
    }),
  );
  expect([settings.net.network_prediction_options, settings.intl.accept_languages]).toEqual([2, "de"]);
}, 60_000);

const settingsAfterStart = (place: (file: string) => void) =>
  run(
    Effect.gen(function* () {
      const directory = yield* data;
      const file = path.join(legacyLayout(directory).profile, "Default", "Preferences");
      mkdirSync(path.dirname(file), { recursive: true });
      place(file);
      const exit = yield* Effect.exit(Effect.scoped(Effect.asVoid(started(directory))));
      return { file, label: Exit.isSuccess(exit) ? "started" : Option.getOrElse(Option.map(Exit.findErrorOption(exit), ({ _tag }) => _tag), () => "defect") };
    }).pipe(Effect.map(({ file, label }) => ({ label, isFolder: statSync(file).isDirectory(), kept: existsSync(`${file}.bad`) ? readFileSync(`${file}.bad`, "utf8") : undefined }))),
  );

test("a profile whose settings cannot be read keeps them, and its start fails by name", async () => {
  expect(await settingsAfterStart((file) => mkdirSync(file))).toEqual({ label: "SetupFailed", isFolder: true, kept: undefined });
}, 60_000);

test("a profile whose settings are damaged starts with new ones, and keeps the damaged file in place of an older one", async () => {
  const place = (file: string) => {
    writeFileSync(`${file}.bad`, "older");
    writeFileSync(file, "{ \"net\": ");
  };
  expect(await settingsAfterStart(place)).toEqual({ label: "started", isFolder: false, kept: "{ \"net\": " });
}, 60_000);

const Cookies = Schema.Struct({ cookies: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) });

test("a profile whose settings are damaged keeps its cookies", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const cookie = { name: "session", value: "kept", url: "https://site.example/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1_000) + 86_400 };
      yield* Effect.scoped(Effect.flatMap(started(directory), (browser) => browser.call("Storage.setCookies", { cookies: [cookie] })));
      writeFileSync(path.join(legacyLayout(directory).profile, "Default", "Preferences"), "{ \"net\": ");
      return yield* Effect.scoped(Effect.flatMap(started(directory), (browser) => Effect.flatMap(browser.call("Storage.getCookies", {}), Schema.decodeUnknownEffect(Cookies))));
    }),
  );
  expect(seen.cookies).toEqual([{ name: "session", value: "kept" }]);
}, 90_000);

test("50 reads leave the first tab, the same Chrome and no request that waits", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const site = yield* servedBy({ "/": "<main>Ada</main>", "/first": "<main>First</main>" });
      const browser = yield* started(yield* data);
      const targetId = yield* blank(browser);
      const first = yield* attach(browser, targetId);
      yield* first.send("Page.navigate", { url: `${site.origin}/first`, transitionType: "auto_toplevel" });
      const documentOf = Effect.map(first.send("Page.getFrameTree", {}), ({ frameTree }) => frameTree.frame.loaderId);
      const before = yield* documentOf;
      const labels = new Set<string>();
      for (let round = 0; round < 50; round += 1) labels.add(labelled(yield* Effect.exit(Effect.scoped(Effect.flatMap(readerAt(browser, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 100, withinMs: 8_000 } })))))));
      const [after, tabs] = [yield* documentOf, yield* openTabs(browser)];
      const moved = yield* first.send("Page.navigate", { url: `${site.origin}/first?again`, transitionType: "auto_toplevel" }, Duration.seconds(5));
      process.kill(browser.pid, 0);
      return { labels: [...labels], sameDocument: before === after, tabs, moved: moved.errorText === undefined };
    }),
  );
  expect(seen).toEqual({ labels: ["read"], sameDocument: true, tabs: 1, moved: true });
}, 170_000);
