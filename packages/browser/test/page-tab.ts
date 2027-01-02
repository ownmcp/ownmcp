import { describe, expect, test } from "bun:test";
import type { Page } from "@ownmcp.dev/format/page";
import { Deferred, Duration, Effect, Exit, Fiber, Option, Schema } from "effect";
import { attach } from "../cdp.ts";
import { pageReader, type PageVisit } from "../page/reader.ts";
import type { Generation } from "../supervisor.ts";
import { account, printSamplesAtTheEnd } from "./chrome.ts";
import { after, type Answer, blank, browser, Created, html, json, labelled, Listed, mainOf, openTabs, prepared, read, readerAt, readsInOneChrome, servedBy, standing, textIn, visitTo, whole } from "./page-support.ts";

printSamplesAtTheEnd();

describe("a page that is read", () => {
  readsInOneChrome();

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
