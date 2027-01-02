import { describe, expect, test } from "bun:test";
import type { Page } from "@ownmcp.dev/format/page";
import { printSamplesAtTheEnd } from "./chrome.ts";
import { entriesOf, mainOf, onSite, pageOf, posts, read, readsInOneChrome, whole } from "./page-support.ts";

printSamplesAtTheEnd();

describe("a page that is read", () => {
  readsInOneChrome();

  test("gives every entry of a list with pages, also one above the number that the recipe names", async () => {
    const list = `<main></main><nav><button>1</button><button>2</button></nav><script>
      const add = () => { for (let count = 0; count < 9; count += 1) document.querySelector("main").insertAdjacentHTML("beforeend", '<article style="height:600px">Entry</article>'); };
      add();
      addEventListener("scroll", () => { if (document.querySelectorAll("article").length < 27 && scrollY + innerHeight > document.documentElement.scrollHeight - 300) add(); });
    </script>`;
    const seen = await read({ "/": list }, { ...whole, entries: { select: "article", perLoad: 25, most: 25 } }, { pager: { within: "nav", number: 1 } });
    expect([mainOf(seen)?.match(/Entry/gu)?.length, entriesOf(seen), pageOf(seen)?.further, pageOf(seen)?.unsettled]).toEqual([27, 27, true, undefined]);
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
});
