import { describe, expect, test } from "bun:test";
import type { Page } from "@ownmcp.dev/format/page";
import { printSamplesAtTheEnd } from "./chrome.ts";
import { after, entriesOf, type Handler, html, inView, json, lateCard, mainOf, onSite, pageOf, posts, read, readsInOneChrome, tall, textsOf, whole } from "./page-support.ts";

printSamplesAtTheEnd();

describe("a page that is read", () => {
  readsInOneChrome();

  test("a list that loads more at its end is read to its end, where the window scrolls below a body with a style of its own", async () => {
    const styled = `<style>html, body { height: 100% } body { overflow-x: hidden }</style>${more("")}`;
    const seen = await read({ "/": styled, "/more": ten }, { ...whole, entries: { select: "li", perLoad: 10, most: 40 } });
    expect([entriesOf(seen), pageOf(seen)?.unsettled]).toEqual([35, undefined]);
  }, 60_000);

  test("gives the entries that were in view from the start, and none after the limit", async () => {
    const ad = `<article style="height:20px"></article>`;
    const entries = { select: "article", perLoad: 10, most: 40 };
    const [reused, advertised] = [await read({ "/": windowed.replace("</script>", "show();</script>") }, { ...whole, entries }, { limit: 3 }), await read({ "/": `<main>${ad}${tall("article", 12, 20)}</main>` }, { ...whole, entries }, { limit: 10 })];
    expect([mainOf(reused)?.match(/Entry \d+/gu), pageOf(reused)?.unsettled, mainOf(advertised)?.match(/Title \d+/gu)?.length, pageOf(advertised)?.unsettled]).toEqual([["Entry 1", "Entry 2", "Entry 3"], undefined, 10, undefined]);
  }, 30_000);

  test("keeps the entries inside the last entry of the limit, and gives none after it", async () => {
    const post = (number: number) => `<li>Post ${number}<ul><li>Comment ${number}a</li><li>Comment ${number}b</li><li>Comment ${number}c</li></ul></li>`;
    const seen = await read({ "/": `<main><ul>${[1, 2, 3].map(post).join("")}</ul></main>` }, { ...whole, entries: { select: "li", perLoad: 3, most: 12 } }, { limit: 2 });
    expect([mainOf(seen)?.match(/\w+ \d\w?/gu), entriesOf(seen), pageOf(seen)?.unsettled]).toEqual([["Post 1", "Comment 1a", "Comment 1b", "Comment 1c"], 2, undefined]);
  }, 30_000);

  test("says that there is more when the element around the list is not on the page", async () => {
    const list = { "/": `<style>main { height: 90vh; overflow: auto }</style><main>${tall("article", 12, 700)}</main><script>${inView("article")}</script>`, ...lateCard };
    const entries = { select: "article", perLoad: 12, most: 12 };
    const [renamed, right] = [await read(list, { ...whole, entries: { ...entries, within: "#workspace" } }), await read(list, { ...whole, entries: { ...entries, within: "main" } })];
    expect([renamed.label, pageOf(renamed)?.unsettled, textsOf(right), pageOf(right)?.unsettled]).toEqual(["read", true, 12, undefined]);
  }, 40_000);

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
});
