import { describe, expect, test } from "bun:test";
import type { Page, PageLink } from "@ownmcp.dev/format/page";
import { printSamplesAtTheEnd } from "./chrome.ts";
import { html, json, linksOf, mainOf, onSite, pageOf, read, readsInOneChrome, sentTo, whole } from "./page-support.ts";

printSamplesAtTheEnd();

describe("a page that is read", () => {
  readsInOneChrome();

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

  test.each([
    ["is missing", "people/tamsin-vale/experience?cards=4", "Text of note 4", []],
    ["cannot be seen", "list?by=button&shown=0&outside=0&hidden=1", "Post 10", []],
    ["changes nothing", "list?by=button&shown=0&outside=1", "Post 10", ["outside-1"]],
  ] as const)("whose element to press %s gives its text, and says that more may be there", async (_, query, text, presses) => {
    const seen = await onSite(query, { ...whole, press: ".more" });
    expect([mainOf(seen)?.includes(text), pageOf(seen)?.unsettled, seen.presses]).toEqual([true, true, presses] as never);
  }, 30_000);

  test("names an address to apply at a company only if it is encrypted and short enough, also behind a page of the site", async () => {
    const apply: Page = { regions: { main: { select: "main", characters: 10_000 } }, links: [{ kind: "application", select: `a[target="_blank"]`, outside: { unwrap: [{ path: "/reading/go", query: "url" }] } }] };
    const seen: Array<unknown> = [];
    for (const way of ["https", "http", "script", "long"]) for (const wrapped of ["", "&wrapped"]) seen.push((linksOf(await onSite(`jobs/4100000001?apply=${way}${wrapped}`, apply)) ?? ["not read"]).map((link) => (typeof link === "string" ? link : link.url)));
    expect(seen).toEqual([["https://careers.example/openings/7?from=board"], ["https://careers.example/openings/7?from=board"], [], [], [], [], [], []]);
  }, 90_000);
});
