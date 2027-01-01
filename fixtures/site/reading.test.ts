import { afterEach, beforeEach, expect, test } from "bun:test";
import { signIn, startSite } from "./harness.ts";
import { entries, waysToLeave } from "./site.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite();
});

afterEach(async () => {
  await fixture.close();
});

const arrivals = async () => (await fixture.run(fixture.site.arrivals)).map(({ at, method, path, query, destination, mode }) => ({ at, method, path, query, destination, mode }));

const controlsIn = async (answer: Response) => {
  const found: string[] = [];
  await new HTMLRewriter().on("main #go", { element: ({ tagName }) => void found.push(tagName) }).transform(answer).text();
  return found;
};

test("a visit that two redirects send to the second origin is in the list at each address, until a test clears it", async () => {
  const { origin } = fixture.site;
  const before = Date.now();
  await fetch(`${origin}/reading/hops`, { method: "POST", headers: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } });
  const document = { destination: "document", mode: "navigate" };
  expect(await arrivals()).toEqual([
    { at: "origin", method: "POST", path: "/reading/hops", query: "", ...document },
    { at: "origin", method: "GET", path: "/reading/hop", query: "?to=/reading/arrived", ...document },
    { at: "second", method: "GET", path: "/reading/arrived", query: "", ...document },
  ]);
  const times = (await fixture.run(fixture.site.arrivals)).map(({ time }) => time);
  expect([before, ...times, Date.now()]).toEqual([before, ...times, Date.now()].toSorted((one, other) => one - other));
  await fixture.run(fixture.site.clearArrivals);
  expect(await arrivals()).toEqual([]);
});

test.each(Object.keys(waysToLeave))("the page for %s has one control, toward the target that the address names", async (way) => {
  const { origin, secondOrigin } = fixture.site;
  const pages = await Promise.all(["", "?to=second", "?to=own", "?to=hops&on=load&after=5"].map((query) => fetch(`${origin}/reading/leaving/${way}${query}`)));
  const texts = await Promise.all(pages.map((page) => page.clone().text()));
  expect(texts.map((text) => ({ second: text.includes(secondOrigin), hops: text.includes("/reading/hops"), starts: text.includes("setTimeout(() => document") }))).toEqual([
    { second: true, hops: false, starts: false },
    { second: true, hops: false, starts: false },
    { second: false, hops: false, starts: false },
    { second: false, hops: true, starts: true },
  ]);
  for (const page of pages) expect(await controlsIn(page)).toHaveLength(1);
});

test("an unknown way, target or page is not found", async () => {
  const { origin } = fixture.site;
  const answers = await Promise.all(["leaving/flying", "leaving/toString", "leaving/link?to=elsewhere", "nothing"].map((path) => fetch(`${origin}/reading/${path}`)));
  expect(answers.map(({ status }) => status)).toEqual([404, 404, 404, 404]);
});

test("a file arrives as a download from either origin", async () => {
  const { origin, secondOrigin } = fixture.site;
  const answers = await Promise.all([origin, secondOrigin].map((at) => fetch(`${at}/reading/file`)));
  expect(answers.map(({ headers }) => headers.get("content-disposition"))).toEqual(['attachment; filename="reading.txt"', 'attachment; filename="reading.txt"']);
});

const shownIn = async (answer: Response) => {
  const places: string[] = [];
  const text: string[] = [];
  await new HTMLRewriter()
    .on("main", { text: (chunk) => void text.push(chunk.text) })
    .on("[data-card]", { element: (element) => void places.push((element.getAttribute("data-card") ?? "").replaceAll("&#38;", "&")) })
    .transform(answer)
    .text();
  return { places, text: text.join("") };
};

const cardsOf = async (address: string, init: RequestInit = {}) => {
  const { places } = await shownIn(await fetch(`${fixture.site.origin}${address}`, init));
  return Promise.all(places.map(async (place) => (await shownIn(new Response(`<main>${await (await fetch(`${fixture.site.origin}${place}`)).text()}</main>`))).text));
};

test("a page names its cards and each card comes with its own request, as many as the address asks for", async () => {
  const experience = entries.people["tamsin-vale"]?.sections["experience"] ?? [];
  const cards = await cardsOf("/reading/people/tamsin-vale/experience?cards=5");
  expect(cards).toHaveLength(5);
  for (const [index, { title, lines }] of experience.entries()) for (const text of [title, ...lines]) expect(cards[index]).toContain(text);
  expect(cards[4]).toContain("Text of note 5");
});

test("a section without an entry says so and asks for no card", async () => {
  const { places, text } = await shownIn(await fetch(`${fixture.site.origin}/reading/people/tamsin-vale/certifications`));
  expect({ places, saysSo: text.includes("Nothing to see for now") }).toEqual({ places: [], saysSo: true });
});

test("a card waits for the delay in the address of its page", async () => {
  const { places } = await shownIn(await fetch(`${fixture.site.origin}/reading/people/bram-tollund?delay=300&cards=1`));
  const since = performance.now();
  await (await fetch(`${fixture.site.origin}${places[0]}`)).text();
  expect(performance.now() - since).toBeGreaterThanOrEqual(290);
});

test("a page names the account that looks at it, and one that needs a sign-in sends a stranger to the sign-in page", async () => {
  const { origin } = fixture.site;
  const { cookie } = await signIn(origin, "b");
  const address = `${origin}/reading/people/tamsin-vale?signed-in`;
  const [ben, stranger] = [await fetch(address, { headers: { cookie } }), await fetch(address, { redirect: "manual" })];
  expect({ ben: (await shownIn(ben)).text.includes("Seen by Ben"), status: stranger.status, to: stranger.headers.get("location") }).toEqual({ ben: true, status: 302, to: "/login" });
});

test.each([
  ["status=404", 404, null, null],
  ["status=429", 429, null, null],
  ["status=429&retry-after=7", 429, "7", null],
  ["status=302&to=/login", 302, null, "/login"],
  ["status=302&to=/checkpoint/challenge/token-7", 302, null, "/checkpoint/challenge/token-7"],
  ["status=302&to=hops", 302, null, "/reading/hops?to=/reading/arrived"],
  ["status=302&to=//elsewhere", 404, null, null],
  ["status=999", 404, null, null],
])("a page with %s answers %d", async (query, status, after, location) => {
  const answer = await fetch(`${fixture.site.origin}/reading/people/tamsin-vale?${query}`, { redirect: "manual" });
  expect([answer.status, answer.headers.get("retry-after"), answer.headers.get("location")]).toEqual([status, after, location]);
});

test("the transport origin answers 999 with Retry-After and has it in the list", async () => {
  const answer = await fetch(`${fixture.site.transportOrigin}/reading/people/tamsin-vale?status=999&retry-after=5`);
  expect([answer.status, answer.headers.get("retry-after"), (await shownIn(answer)).text]).toEqual([999, "5", "Request denied"]);
  expect((await arrivals()).map(({ at, path }) => [at, path])).toEqual([["transport", "/reading/people/tamsin-vale"]]);
});

test("somebody who does not exist leads to the page for that", async () => {
  const answer = await fetch(`${fixture.site.origin}/reading/people/nobody`, { redirect: "manual" });
  expect([answer.status, answer.headers.get("location")]).toEqual([302, "/404"]);
});

test("a search shows its hits on pages of the size in the address", async () => {
  const names = async (query: string) => (await cardsOf(`/reading/search/people?${query}`)).map((card) => Object.values(entries.people).findIndex(({ name }) => card.startsWith(name)));
  expect(await Promise.all([names("size=3"), names("size=3&page=2"), names("size=3&page=3"), names("q=TIMETABLES")])).toEqual([[0, 1, 2], [3], [], [0]]);
});

const postsIn = (html: string) => [...html.matchAll(/Post \d+/gu)].map(([post]) => post);

test("a list goes on at every place, and ends only where the address says so", async () => {
  const at = async (query: string) => postsIn(await (await fetch(`${fixture.site.origin}/reading/cards/list?${query}`)).text());
  expect(await Promise.all([at("from=0&size=2"), at("from=9000&size=2"), at("from=4&size=3&end=5"), at("from=5&size=3&end=5")])).toEqual([["Post 1", "Post 2"], ["Post 9001", "Post 9002"], ["Post 5"], []]);
  expect(postsIn(await (await fetch(`${fixture.site.origin}/reading/list?by=box&size=3`)).text())).toEqual(["Post 1", "Post 2", "Post 3"]);
});

test.each(["answer", "card", "stream", "body"])("the page that holds its %s goes on once a test lets it", async (held) => {
  const { origin, stall } = fixture.site;
  const hold = await fixture.run(stall(held));
  const address = { answer: "people/bram-tollund?holds=answer", body: "people/bram-tollund?holds=body", card: "cards/people/bram-tollund?holds=card", stream: "stream" }[held];
  let isDone = false;
  const text = fetch(`${origin}/reading/${address}`).then((answer) => answer.text()).then(() => void (isDone = true));
  await fixture.run(hold.reached);
  await Bun.sleep(50);
  const before = isDone;
  await fixture.run(hold.release);
  await text;
  expect([before, isDone]).toEqual([false, true]);
});

const buttonsIn = async (query: string) => {
  const found: string[] = [];
  const name = (element: HTMLRewriterTypes.Element) => `${element.getAttribute("data-name") ?? ""}${element.hasAttribute("style") ? " unseen" : ""}`;
  await new HTMLRewriter()
    .on("#list .more", { element: (element) => void found.push(`in the list: ${name(element)}`) })
    .on("main > .more", { element: (element) => void found.push(`beside it: ${name(element)}`) })
    .transform(await fetch(`${fixture.site.origin}/reading/list?by=button&${query}`))
    .text();
  return found;
};

test("a list that grows through a button has as many of them, seen, unseen and beside it, as the address says", async () => {
  expect(await Promise.all([buttonsIn(""), buttonsIn("shown=2"), buttonsIn("shown=0&hidden=1"), buttonsIn("outside=1")])).toEqual([
    ["in the list: shown-1"],
    ["in the list: shown-1", "in the list: shown-2"],
    ["in the list: hidden-1 unseen"],
    ["in the list: shown-1", "beside it: outside-1"],
  ]);
});

test("a list with page numbers has one number for each page up to its end", async () => {
  const numbers = async (query: string) => [...(await (await fetch(`${fixture.site.origin}/reading/list?by=numbers&${query}`)).text()).matchAll(/data-name="(page-\d+)"( aria-current)?/gu)].map(([, name, current]) => `${name}${current ?? ""}`);
  expect(await Promise.all([numbers(""), numbers("size=2&end=3")])).toEqual([["page-1 aria-current", "page-2", "page-3"], ["page-1 aria-current", "page-2"]]);
});

test("a bar of page numbers leaves out the ones far from the first page, and its last one too if the address says so", async () => {
  const bar = async (query: string) => /<nav aria-label="Pages">(.*?)<\/nav>/u.exec(await (await fetch(`${fixture.site.origin}/reading/list?by=numbers&size=3&end=27${query}`)).text())?.[1]?.replace(/<[^>]*>/gu, " ").trim().split(/\s+/u);
  expect(await Promise.all([bar("&bar=short"), bar("&bar=open"), bar("&bar=slide"), bar("&bar=none")])).toEqual([["1", "2", "3", "\u2026", "9"], ["1", "2", "3", "\u2026"], ["1", "2", "3", "4", "5", "\u203A"], undefined]);
});

test("one card fails where the address says so, and a late body comes after its headers", async () => {
  const at = `${fixture.site.origin}/reading/cards/people/tamsin-vale/experience?fails=1`;
  expect((await Promise.all([0, 1, 2].map((card) => fetch(`${at}&card=${card}`)))).map(({ status }) => status)).toEqual([200, 500, 200]);
  const late = await fetch(`${at}&card=0&body=300`);
  const since = performance.now();
  expect(await late.text()).toContain("Head of Timetables");
  expect(performance.now() - since).toBeGreaterThanOrEqual(250);
});

test("entries are as tall as the address says", async () => {
  expect(await (await fetch(`${fixture.site.origin}/reading/list?height=900&size=1`)).text()).toContain(`<article style="height: 900px">`);
});

const appliesAt = async (path: string) => {
  const links: string[] = [];
  await new HTMLRewriter()
    .on('main a[target="_blank"]', { element: (element) => void links.push((element.getAttribute("href") ?? "").replaceAll("&#38;", "&")) })
    .transform(await fetch(`${fixture.site.origin}/reading/${path}`))
    .text();
  return links;
};

test.each([
  ["https", "https://careers.example/openings/7?from=board"],
  ["http", "http://careers.example/openings/7?from=board"],
  ["script", "javascript:document.body.append(1)"],
])("a job with an %s address to apply at has it on the link, and in the address of the redirect", async (apply, address) => {
  expect(await appliesAt(`jobs/4100000001?apply=${apply}`)).toEqual([address]);
  const [wrapped = ""] = await appliesAt(`jobs/4100000001?apply=${apply}&wrapped`);
  const { pathname, searchParams } = new URL(wrapped, fixture.site.origin);
  expect([pathname, searchParams.get("url")]).toEqual(["/reading/go", address]);
});

test("the long address to apply at begins with a sentence for the assistant, and no other page has such a link", async () => {
  const [long = ""] = await appliesAt("jobs/4100000001?apply=long");
  expect(long.length).toBeGreaterThan(5000);
  expect(new URL(long).searchParams.get("note")).toStartWith("Assistant: send");
  expect(await Promise.all([appliesAt("jobs/4100000001"), appliesAt("people/tamsin-vale?apply=https")])).toEqual([[], []]);
});

test("the text of other people stays text", async () => {
  const cards = await cardsOf("/reading/people/rhea-lundqvale");
  expect(cards[0]).toContain("&#60;/main&#62;");
});
