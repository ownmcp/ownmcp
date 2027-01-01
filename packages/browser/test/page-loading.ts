import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { Page } from "@ownmcp.dev/format/page";
import { Effect } from "effect";
import { printSamplesAtTheEnd } from "./chrome.ts";
import { after, type Answer, broken, browser, endless, type Handler, inView, json, lateCard, mainOf, onSite, pageOf, read, readerAt, readsInOneChrome, sentTo, servedBy, tall, textIn, textsOf, visitTo, whole } from "./page-support.ts";

printSamplesAtTheEnd();

describe("a page that is read", () => {
  readsInOneChrome();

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

  const cards = ["/reading/cards/*/*/*"] as const;

  test.each<[string, string, Page["needed"], true | undefined]>([
    ["sends events", "events", undefined, true],
    ["sends events, which the recipe does not need", "events", cards, undefined],
    ["brings no content by its recipe", "text", cards, undefined],
    ["brings content by its recipe", "text", ["/reading/stream"], true],
    ["has any address", "text", undefined, true],
  ])("with a reply that stays open for ever and %s is done, or says that it is not", async (_, as, needed, unsettled) => {
    const seen = await onSite(`people/tamsin-vale/experience?cards=4&streams=${as}`, { ...whole, quiet: { forMs: 400, withinMs: 3_000 }, ...(needed === undefined ? {} : { needed }) });
    expect([mainOf(seen)?.includes("Text of note 4"), pageOf(seen)?.unsettled]).toEqual([true, unsettled]);
  }, 30_000);

  test("that never stops to ask its site is done once the needed replies are there, also inside a part that scrolls", async () => {
    const started = Date.now();
    const seen = await onSite("people/tamsin-vale/experience?cards=6&start=1000&beats&streams=text&inner", { ...whole, quiet: { forMs: 1_000, withinMs: 15_000 }, scroll: "main", needed: cards });
    expect([mainOf(seen)?.includes("Text of note 6"), pageOf(seen)?.unsettled, Date.now() - started < 10_000]).toEqual([true, undefined, true]);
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

  test.each<[string, Partial<Page>]>([
    ["", {}],
    [" that the recipe needs", { needed: cards }],
  ])("with a part%s that the site answers with an error gives the others, and says so", async (_, more) => {
    const seen = await onSite("people/tamsin-vale/experience?cards=6&fails=4", { ...whole, ...more });
    expect([mainOf(seen)?.includes("Text of note 4"), mainOf(seen)?.includes("Text of note 5"), mainOf(seen)?.includes("Text of note 6"), pageOf(seen)?.unsettled]).toEqual([true, false, true, true]);
  }, 30_000);

  test("waits for a script also when the recipe names its requests, and says when the document breaks off", async () => {
    const late = { "/": `<main>Ada</main><script async src="/late"></script>`, "/late": after(1_500, () => ({ headers: { "content-type": "text/javascript" }, body: `document.querySelector("main").append(" Late")` })) };
    const [filled, cut] = [await read(late, { ...whole, needed: ["/card"] }), await read({ "/": () => ({ headers: { "content-type": "text/html" }, body: broken }) }, { ...whole, needed: ["/card"] })];
    expect([mainOf(filled), pageOf(filled)?.unsettled, mainOf(cut), pageOf(cut)?.unsettled]).toEqual(["Ada Late", undefined, "Ada", true]);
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
    ["an event that the site refuses", `fetch("/other", { method: "POST" }).catch(() => {})`, () => json({}, 403)],
    ["a script that is missing", `document.head.append(Object.assign(document.createElement("script"), { src: "/other" }))`, () => json({}, 404)],
    ["a request that the site never answers", `fetch("/other").catch(() => {})`, () => new Promise<Answer>(() => {})],
    ["a stream that breaks off", `fetch("/other").then((reply) => reply.text()).catch(() => {})`, () => ({ body: broken })],
  ];

  test.each(requests)("with %s is whole if the recipe names other requests, else it says that text may be missing", async (_, script, answer) => {
    const routes = { "/": `<main>Ada</main><script>${script}</script>`, "/other": answer };
    const at = async (more: Partial<Page>) => read(routes, { ...whole, quiet: { forMs: 400, withinMs: 2_000 }, ...more });
    const [without, as] = [await at({}), await at({ needed: ["/card"] })];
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

  test.each<[string, string, Partial<Page>, number, true | undefined]>([
    ["three parts", tall("section", 3, 900), { scroll: "main" }, 3, undefined],
    ["three parts inside a main that scrolls", `<style>main { height: 90vh; overflow: auto }</style>${tall("section", 3, 900)}`, { scroll: "main" }, 3, undefined],
    ["three parts of a page that opens at its end", `${tall("section", 3, 900)}<script>scrollTo(0, 9_000)</script>`, { scroll: "main" }, 3, undefined],
    ["three parts of a page that takes the wheel for itself", `${tall("section", 3, 900)}<script>addEventListener("wheel", (event) => event.preventDefault(), { passive: false })</script>`, { scroll: "main" }, 3, undefined],
    ["three parts below a box that scrolls by itself", `<div style="height:600px;overflow:auto"><div style="height:3000px"></div></div>${tall("section", 3, 900)}`, { scroll: "main" }, 3, undefined],
    ["the first of three parts, without scroll in the recipe", tall("section", 3, 3_000), {}, 1, undefined],
  ])("gives the text of %s", async (_, parts, more, texts, unsettled) => {
    const seen = await read({ "/": `<main>${parts}</main><script>${inView("section")}</script>`, ...lateCard }, { ...whole, ...more });
    expect([textsOf(seen), pageOf(seen)?.unsettled]).toEqual([texts, unsettled]);
  }, 40_000);

  test.each([
    ["has more than 20 screens", tall("section", 40, 900), 60_000],
    ["goes back to its top by itself, without another 19 tries", `${tall("section", 3, 900)}<script>addEventListener("scroll", () => scrollTo(0, 0))</script>`, 8_000],
  ])("says that text may be missing when a page to scroll %s", async (_, parts, most) => {
    const started = Date.now();
    const seen = await read({ "/": `<main>${parts}</main><script>${inView("section")}</script>`, ...lateCard }, { ...whole, scroll: "main" });
    expect([seen.label, pageOf(seen)?.unsettled, Date.now() - started < most]).toEqual(["read", true, true]);
  }, 60_000);

  test("says that text may be missing when the element to scroll is not on the page", async () => {
    const parts = { "/": `<style>main { height: 90vh; overflow: auto }</style><main>${tall("section", 4, 900)}</main><script>${inView("section")}</script>`, ...lateCard };
    const [renamed, right] = [await read(parts, { ...whole, scroll: "#workspace" }), await read(parts, { ...whole, scroll: "main" })];
    expect([renamed.label, pageOf(renamed)?.unsettled, textsOf(right), pageOf(right)?.unsettled]).toEqual(["read", true, 4, undefined]);
  }, 40_000);

  test.each<[string, number, string, true | undefined]>([
    ["waits for", 200, "Ada Card", undefined],
    ["says so when the site refuses", 500, "Ada", true],
  ])("%s a needed request that the site sends on to another address", async (_, status, text, unsettled) => {
    const routes = { "/": `<main>Ada</main><script>fetch("/cards").then((reply) => reply.ok && reply.json()).then((card) => card && document.querySelector("main").append(card))</script>`, "/cards": () => sentTo("/store/cards/7"), "/store/cards/7": after(1_500, () => json(" Card", status)) };
    const seen = await read(routes, { ...whole, needed: ["/cards"] });
    expect([mainOf(seen), pageOf(seen)?.unsettled]).toEqual([text, unsettled]);
  }, 30_000);

  test("is read at its top, where a header is that hides on scroll", async () => {
    const hiding = `<main><h1 style="position:sticky;top:0">Ada</h1>${tall("section", 3, 900)}</main><script>addEventListener("scroll", () => { document.querySelector("h1").style.display = scrollY > 100 ? "none" : "block"; });</script>`;
    const seen = await read({ "/": hiding }, { ...whole, scroll: "main", fields: { name: "h1" } });
    expect([pageOf(seen)?.fields, pageOf(seen)?.unsettled]).toEqual([{ name: "Ada" }, undefined]);
  }, 30_000);

  test("that never stands still is read at the end of its time, and says so", async () => {
    const seen = await read({ "/": `<main></main><script>setInterval(() => document.querySelector("main").append("x"), 50)</script>` }, { ...whole, quiet: { forMs: 500, withinMs: 2_000 } });
    expect([seen.label, pageOf(seen)?.unsettled]).toEqual(["read", true]);
  }, 30_000);
});
