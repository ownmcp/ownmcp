import { afterEach, beforeEach, expect, test } from "bun:test";
import { startSite } from "./harness.ts";
import { waysToLeave } from "./reading.ts";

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
