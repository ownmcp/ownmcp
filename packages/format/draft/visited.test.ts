import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result } from "effect";
import { type RecipeDocument, validateRecipe } from "../document.ts";
import { visitAddress } from "../visit.ts";
import type { TaskRecording } from "./recorded.ts";
import { type VisitedPage, visitedPages } from "./visited.ts";

const site = "https://jobs.example";
const recording = (id: string, ...addresses: ReadonlyArray<string>): TaskRecording => ({
  id,
  end: "done",
  captures: addresses.flatMap((address) => [
    { action: { kind: "navigate", address: `${site}${address}` }, requests: [{ method: "GET", address: `${site}/api/seen?of=${id}`, status: 200, headers: { "x-app": "1" }, sent: { state: "absent" }, received: { state: "complete", text: '{"rows":[1,2]}' } }] },
    { action: { kind: "scroll" }, requests: [] },
  ]),
});
const only = (...recordings: ReadonlyArray<TaskRecording>): VisitedPage => {
  const [page, ...more] = visitedPages(recordings);
  if (page === undefined || more.length > 0) throw new Error("The recordings show one page.");
  return page;
};
const rebuilt = ({ address, visits }: VisitedPage) => visits.map(({ input, ordinal }) => Result.getOrThrow(visitAddress(address, address.origin, input, ordinal)));

describe("the address of a page", () => {
  test("has an input for each part that differs between the recordings, and the others as they are", () => {
    const page = only(recording("one", "/search/paper?sort=new&place=Aachen"), recording("two", "/search/paper?sort=new&place=K%C3%B6ln"));
    expect(page.address).toEqual({
      origin: site,
      path: "/search/paper",
      input: { type: "object", properties: { place: { type: "string" } }, required: ["place"] },
      request: { query: [{ name: "sort", value: "new" }, { name: "place", value: "{place}" }], slots: { place: { from: "input", field: "place" } } },
    });
    expect(page.visits.map(({ recording: id, input }) => [id, input])).toEqual([["one", { place: "Aachen" }], ["two", { place: "Köln" }]]);
  });

  test("has an input in its path, and one that a recording leaves out is optional", () => {
    const page = only(recording("one", "/notes/p-17/lines"), recording("two", "/notes/p-4/lines?tab=work"), recording("three", "/notes/p-4/lines?tab=home"));
    expect(page.address).toMatchObject({ path: "/notes/{note}/lines", input: { properties: { note: {}, tab: {} }, required: ["note"] } });
    expect(rebuilt(page)).toEqual(page.visits.map(({ address }) => address));
    expect(page.open).toEqual([]);
  });

  test("names a recording whose address the recipe does not open", () => {
    const { open } = only(recording("one", "/notes/p-17"), recording("two", "/notes/p-4?tab=work"));
    expect(open).toEqual([`The recording one opened ${site}/notes/p-17. The recipe opens ${site}/notes/p-17?tab=work for it, which no recording shows.`]);
  });

  test("is one for each kind of page, without the requests that the page sends", () => {
    const pages = visitedPages([recording("one", "/people/p-17", "/people/p-17/posts"), recording("two", "/people/p-4", "/people/p-4/posts")]);
    expect(pages.map(({ id, visits }) => [id, visits.length])).toEqual([[`GET ${site}/people/*`, 2], [`GET ${site}/people/*/posts`, 2]]);
  });

  test.each([
    ["pages from 1", ["/jobs?of=ink&page=1", "/jobs?of=ink&page=2", "/jobs?of=ink&page=3"], { page: "page", first: 1 }],
    ["pages from 0", ["/jobs?of=ink&p=0", "/jobs?of=ink&p=1"], { page: "p", first: 0 }],
    ["rows", ["/jobs?of=ink&start=0", "/jobs?of=ink&start=25", "/jobs?of=ink&start=50"], { page: "start", first: 0, step: 25 }],
    ["rows from 1", ["/jobs?of=ink&from=1", "/jobs?of=ink&from=11"], { page: "from", first: 1, step: 10 }],
  ] as const)("counts %s", (_, addresses, paging) => {
    const page = only(recording("one", ...addresses), recording("two", addresses[0].replace("ink", "wax")));
    expect(page.address.paging).toEqual({ kind: "pageNumber", ...paging });
    expect(page.address.input).toMatchObject({ required: ["of"] });
    expect(Object.keys((page.address.input as { readonly properties: object }).properties)).toEqual(["of"]);
    expect(page.visits.map(({ ordinal }) => ordinal)).toEqual([...addresses.map((__, index) => index + 1), 1]);
    expect(rebuilt(page)).toEqual(page.visits.map(({ address }) => address));
    expect(page.open).toEqual([]);
  });

  test.each([
    ["/jobs?of=ink", "/jobs?of=ink&page=2", { first: 1 }, "page=1"],
    ["/jobs?of=ink", "/jobs?of=ink&start=25", { first: 0, step: 25 }, "start=0"],
  ])("says that no recording shows the first page with a number, from %s and %s", (first, second, paging, shown) => {
    const page = only(recording("one", first, second), recording("two", "/jobs?of=wax"));
    expect(page.address.paging).toMatchObject({ kind: "pageNumber", ...paging });
    expect(page.visits.map(({ ordinal }) => ordinal)).toEqual([1, 2, 1]);
    expect(page.open).toEqual(["ink", "wax"].map((of) => expect.stringContaining(`opens ${site}/jobs?of=${of}&${shown} `)));
  });

  test.each([
    ["an id", ["/jobs?of=4711", "/jobs?of=4712"]],
    ["a rating that goes up by one", ["/jobs?stars=1", "/jobs?stars=2"]],
    ["two fields at once", ["/jobs?page=1&of=ink", "/jobs?page=2&of=wax"]],
    ["a number in the path", ["/jobs/0", "/jobs/25"]],
    ["a field that is once a word", ["/jobs?page=1", "/jobs?page=2", "/jobs?page=last"]],
    ["numbers without one step", ["/jobs?start=0", "/jobs?start=25", "/jobs?start=40"]],
    ["pages that begin in the middle", ["/jobs?page=4", "/jobs?page=5"]],
  ])("takes %s for an input", (_, addresses) => {
    const page = only(recording("one", ...addresses));
    expect(page.address.paging).toBeUndefined();
    expect(rebuilt(page)).toEqual(page.visits.map(({ address }) => address));
  });

  test("has no page number if each recording opens one page alone", () => {
    expect(only(recording("one", "/jobs?page=1"), recording("two", "/jobs?page=2")).address.paging).toBeUndefined();
  });

  test("is one that a recipe may have", () => {
    const full = JSON.parse(readFileSync(new URL("../../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8")) as RecipeDocument;
    const [tool] = Object.values(full.tools);
    if (tool === undefined) throw new Error("The test site has tools.");
    const { address } = only(recording("one", "/notes/p-17/lines?sort=new&start=0", "/notes/p-17/lines?sort=new&start=20"), recording("two", "/notes/p-4/lines?sort=new&start=0"));
    const page = { regions: { posts: { select: "main", characters: 4_000 } }, entries: { select: "main li", perLoad: 20, most: 100 } };
    const document = { ...full, pages: { posts: { ...address, page, class: "read", weight: 1, route: "api" } }, tools: { ...full.tools, read_posts: { description: "Reads the posts of a person.", task: { kind: "page", page: "posts" } } } };
    const checked = validateRecipe(new TextEncoder().encode(JSON.stringify(document)));
    expect(Result.isFailure(checked) ? checked.failure : []).toEqual([]);
  });
});
