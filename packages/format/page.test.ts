import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { landsOn } from "./page.ts";
import { partsOf } from "./parts.ts";
import { summarizeTool } from "./summary.ts";
import { type Edit, people, refusedAt } from "./test/people.ts";
import { toolSchemasOf } from "./tool-schema.ts";

const search = ["pages", "search"] as const;
const overview = ["pages", "overview"] as const;
const person = ["tools", "get_person", "task"] as const;
const finds = ["tools", "search_people", "task"] as const;

describe("an integration that reads pages", () => {
  test("is accepted with sections, a search, a pager and a page behind a press", () => {
    expect([...people().pages.keys()]).toEqual(["overview", "skills", "similarAll", "search", "tracked"]);
  });

  test.each<readonly [string, string, ReadonlyArray<Edit>]>([
    ["a selector with an escape", "/pages/overview/page/regions/main/select", [[[...overview, "page", "regions", "main", "select"], "main\\:x"]]],
    ["a selector of a left out part that does not close", "/pages/overview/page/regions/main/omit/0", [[[...overview, "page", "regions", "main", "omit"], ["aside["]]]],
    ["a page without a region", "/pages/skills/page/regions", [[["pages", "skills", "page", "regions"], {}]]],
    ["a link path of another site", "/pages/overview/page/links/0/path", [[[...overview, "page", "links", 0, "path"], "//other.example/{id}"]]],
    ["a link without an id", "/pages/overview/page/links/0/path", [[[...overview, "page", "links", 0, "path"], "/company/"]]],
    ["a landing path with an id", "/pages/overview/page/landing/0", [[[...overview, "page", "landing"], ["/in/{person}/"]]]],
    ["a landing path of another site", "/pages/skills/page/absent/0/landing", [[["pages", "skills", "page", "absent", 0, "landing"], "https://other.example/"]]],
    ["a needed request at another site", "/pages/skills/page/needed/0", [[["pages", "skills", "page", "needed"], ["//other.example/live"]]]],
    ["a needed request with a placeholder", "/pages/skills/page/needed/0", [[["pages", "skills", "page", "needed"], ["/live/{person}"]]]],
    ["a landing path with * in a part of a segment", "/pages/overview/page/landing/0", [[[...overview, "page", "landing"], ["/in/*.html"]]]],
    ["an address for nothing there with two *", "/pages/skills/page/absent/0/landing", [[["pages", "skills", "page", "absent", 0, "landing"], "/in/**"]]],
    ["a needed request with * in a part of a segment", "/pages/skills/page/needed/0", [[["pages", "skills", "page", "needed"], ["/live/*.json"]]]],
    ["a needed request with two *", "/pages/skills/page/needed/0", [[["pages", "skills", "page", "needed"], ["/live/**"]]]],
    ["body as the element to scroll", "/pages/skills/page/scroll", [[["pages", "skills", "page", "scroll"], " body"]]],
    ["body as the element around a list", "/pages/search/page/entries/within", [[[...search, "page", "entries", "within"], "body"]]],
    ["a page that is scrolled and has entries", "/pages/search/page/scroll", [[[...search, "page", "scroll"], "main"]]],
    ["an element to scroll that is no selector", "/pages/skills/page/scroll", [[["pages", "skills", "page", "scroll"], "div["]]],
    ["a list with a button and no element around both", "/pages/search/page/entries/within", [[[...search, "page", "entries", "within"], undefined]]],
    ["a limit that the input does not declare", "/pages/search/page/entries/limit", [[[...search, "page", "entries", "limit"], "count"]]],
    ["a load above the whole list", "/pages/search/page/entries/perLoad", [[[...search, "page", "entries", "perLoad"], 60]]],
    ["a paged page without entries", "/pages/tracked/page/entries", [[["pages", "tracked", "page", "entries"], undefined]]],
    ["a page number that stands in no address", "/pages/search/paging", [[[...search, "paging", "page"], "offset"]]],
    ["a kept filter that takes no input", "/pages/search/page/kept/0", [[[...search, "page", "kept"], ["start"]]]],
    ["a quiet time above its limit", "/pages/skills/page/quiet/forMs", [[["pages", "skills", "page", "quiet"], { forMs: 900, withinMs: 500 }]]],
    ["a cached page with a second input", "/pages/overview/cache/key", [[[...overview, "input", "properties", "language"], { type: "string" }]]],
    ["an input that the engine reserves", "/pages/overview/input/properties/sections", [[[...overview, "input", "properties", "sections"], { type: "string" }]]],
    ["a name that operations holds too", "/pages/me", [[["pages", "me"], people().document.pages?.["skills"]]]],
    ["an unknown class", "/pages/skills/class", [[["pages", "skills", "class"], "none"]]],
    ["the same class twice", "/pages/skills/furtherClasses/0", [[["pages", "skills", "furtherClasses"], ["reads"]]]],
    ["an unknown route", "/pages/skills/route", [[["pages", "skills", "route"], "none"]]],
    ["a filter without a code for a value", "/pages/search/request/slots/posted/map", [[[...search, "request", "slots", "posted", "map"], { day: "r86400" }]]],
  ])("is refused for %s", (_, pointer, edits) => {
    expect(refusedAt(...edits)).toContain(pointer);
  });
});

describe("a tool that reads pages", () => {
  test.each<readonly [string, string, ReadonlyArray<Edit>]>([
    ["a page that is not declared", "/tools/get_person/task/sections/skills/page", [[[...person, "sections", "skills", "page"], "none"]]],
    ["a page with two regions and none named", "/tools/get_person/task/sections/overview/region", [[[...person, "sections", "overview", "region"], undefined]]],
    ["a section on a paged page", "/tools/get_person/task/sections/skills/page", [[[...person, "sections", "skills", "page"], "tracked"]]],
    ["a default section that it lacks", "/tools/get_person/task/default/0", [[[...person, "default"], ["jobs"]]]],
    ["no default section", "/tools/get_person/task/default", [[[...person, "default"], []]]],
    ["a name that no page shows", "/tools/get_person/task/head/name", [[[...person, "head", "name"], "title"]]],
    ["a head named like a part of the answer", "/tools/get_person/task/head/as", [[[...person, "head", "as"], "sections"]]],
    ["a head from a field that may be missing", "/tools/get_me/task/head/id", [[["operations", "me", "output", "schema", "required"], ["id"]]]],
    ["a class that limits lacks", "/tools/get_me/task/class", [[["tools", "get_me", "task", "class"], "none"]]],
    ["a page that needs a lookup and a task without one", "/tools/search_people/task/lookup", [[[...finds, "lookup"], undefined]]],
    ["a lookup that no slot takes", "/tools/list_tracked/task/lookup", [[["tools", "list_tracked", "task", "lookup"], { operation: "member", when: "knows" }]]],
    ["a lookup by another field", "/tools/search_people/task/lookup/when", [[[...finds, "lookup", "when"], "words"]]],
    ["a lookup without the field of the slot", "/pages/search/request/slots/knows/field", [[[...search, "request", "slots", "knows", "field"], "id"]]],
    ["an address for a field that it lacks", "/tools/get_person/addresses/place", [[["tools", "get_person", "addresses"], { place: "people.example/in/{id}" }]]],
  ])("is refused for %s", (_, pointer, edits) => {
    expect(refusedAt(...edits)).toContain(pointer);
  });

  test("offers the sections with their descriptions, and takes the own person from the site", () => {
    const schemas = (tool: string, recipe = people()) => Result.getOrThrow(Result.flatMap(Result.fromNullishOr(recipe.document.tools[tool], () => []), (declared) => toolSchemasOf(recipe, tool, declared)));
    const offered = schemas("get_person").input.document;
    expect([offered["required"], Object.keys(offered["properties"] as object).toSorted(), schemas("get_me").input.document["required"]]).toEqual([["person"], ["person", "sections"], undefined]);
    expect(JSON.stringify(offered)).toContain("similar: Similar people.");
    expect(Object.keys(schemas("get_me").input.document["properties"] as object)).toEqual(["sections"]);
    expect(Object.keys(schemas("search_people").input.document["properties"] as object)).toEqual(expect.arrayContaining(["knows", "continuation", "words"]));
  });

  test("counts each page once, and the own profile in a class of its own", () => {
    const cost = (tool: string) => Result.getOrThrow(summarizeTool(people(), tool)).cost.classes;
    expect([cost("get_person"), cost("get_me")]).toEqual([{ reads: 2 }, { reads: 1, own: 1 }]);
  });
});

test("a part of the second task of a tool is listed at its place", () => {
  const second = { field: "words", task: { kind: "page", page: "search", lookup: { operation: "member", when: "knows" } } };
  const { document } = people([["tools", "list_tracked", "given"], second], [[...search, "page", "kept"], undefined]);
  expect(partsOf(document)).toContainEqual({ name: "page", pointer: "/tools/list_tracked/given/task" });
});

test("a second task whose result may hold more than the first is refused with the recipe", () => {
  expect(refusedAt([["operations", "older", "output", "schema", "properties", "items"], { type: "array", items: { type: ["string", "null"] } }])).toEqual(["/tools/get_messages/given/task"]);
});

describe("the path a page ends on", () => {
  const address = "https://people.example/in/test-person/details/skills/?a=b";

  test("is the path of its own address, where a closing slash makes no difference", () => {
    expect(["/in/test-person/details/skills/", "/in/test-person/details/skills", "/in/test-person/", "/in/other/details/skills/", "/login"].map((reached) => landsOn({}, address, reached))).toEqual([true, true, false, false, false]);
  });

  test("is one of the declared paths, where * stands for one segment with text", () => {
    expect(["/in/a/", "/in/", "/in//", "/in/a/b/", "/in/test-person/details/skills/"].map((reached) => landsOn({ landing: ["/in/*/"] }, address, reached))).toEqual([true, false, false, false, false]);
  });

  test("takes * in its own address as text", () => {
    expect([landsOn({}, "https://people.example/in/*/", "/in/*/"), landsOn({}, "https://people.example/in/*/", "/in/a/")]).toEqual([true, false]);
  });
});
