import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { ReplayCase } from "./cases.ts";
import { runCase } from "./replay.ts";
import { caseOf, type Edit, people } from "./test/people.ts";
import { wantedEntries } from "./visit.ts";

const site = "https://people.example";
const run = (replayCase: ReplayCase, ...edits: ReadonlyArray<Edit>) => Effect.runPromise(runCase(people(...edits), replayCase));
const failuresOf = async (replayCase: ReplayCase, ...edits: ReadonlyArray<Edit>) => (await run(replayCase, ...edits)).failures;
const region = (text: string, more: { readonly cut?: true } = {}) => ({ text, links: [], ...more });
const read = (landing: string, regions: { readonly [name: string]: ReturnType<typeof region> }, more: { readonly fields?: { readonly [name: string]: string }; readonly entries?: number; readonly kept?: ReadonlyArray<string>; readonly unsettled?: true; readonly further?: true } = {}) => ({ landing, fields: {}, entries: 0, ...more, regions });
const overviewAt = (person: string) => ({ page: { url: `${site}/in/${person}/` }, read: read(`/in/${person}/`, { main: region("Engineer"), similar: region("Pat") }, { fields: { name: "Ada Test" } }) });
const me = { request: { method: "GET" as const, url: `${site}/api/me` }, reply: { status: 200, json: { id: "m-0", handle: "me-test" } } };
const shown = (text: string) => ({ text, links: [], ageSeconds: 0 });
const found = (query: string, entries = 3, kept: ReadonlyArray<string> = []) => ({ page: { url: `${site}/search/people/?${query}` }, read: read("/search/people/", { main: region("Found") }, { entries, kept }) });

describe("a tool with sections", () => {
  test("loads a page once for two sections, and lists what it did not read", async () => {
    const expected = { result: { person: { id: "ada", name: "Ada Test" }, sections: { overview: shown("Engineer"), similar: shown("Pat") }, notRead: [{ section: "skills", reason: "not_asked" }] } };
    expect(await failuresOf(caseOf("get_person", { person: "ada", sections: ["similar", "overview"] }, expected, [overviewAt("ada")]))).toEqual([]);
  });

  test("keeps the sections it read when a later page is missing or changed", async () => {
    const asked = { person: "ada", sections: ["overview", "skills"] };
    const partly = (reason: string) => ({ result: { person: { id: "ada", name: "Ada Test" }, sections: { overview: shown("Engineer") }, notRead: [{ section: "similar", reason: "not_asked" }, { section: "skills", reason }] } });
    const skills = { url: `${site}/in/ada/details/skills/` };
    expect([
      await failuresOf(caseOf("get_person", asked, partly("not_on_page"), [overviewAt("ada"), { page: skills, absent: true }])),
      await failuresOf(caseOf("get_person", asked, partly("page_changed"), [overviewAt("ada"), { page: skills, failed: "UpstreamChanged" }])),
      await failuresOf(caseOf("get_person", asked, { error: "SignedOut" }, [overviewAt("ada"), { page: skills, failed: "SignedOut" }])),
    ]).toEqual([[], [], []]);
  });

  test("keeps the sections it read when a later page gives no answer, and fails without any", async () => {
    const asked = { person: "ada", sections: ["overview", "skills"] };
    const skills = { page: { url: `${site}/in/ada/details/skills/` } };
    const partly = { result: { person: { id: "ada", name: "Ada Test" }, sections: { overview: shown("Engineer") }, notRead: [{ section: "similar", reason: "not_asked" }, { section: "skills", reason: "time" }] } };
    expect([
      await failuresOf(caseOf("get_person", asked, partly, [overviewAt("ada"), { ...skills, failed: "NetworkUnavailable" }])),
      await failuresOf(caseOf("get_person", asked, partly, [overviewAt("ada"), { ...skills, failed: "SessionUnavailable" }])),
      await failuresOf(caseOf("get_person", { person: "ada", sections: ["skills"] }, { error: "NetworkUnavailable" }, [{ ...skills, failed: "NetworkUnavailable" }])),
    ]).toEqual([[], [], []]);
  });

  test("leaves out a section whose page is missing or leads elsewhere, and fails without the page of the person or without any", async () => {
    const skills = { page: { url: `${site}/in/ada/details/skills/` } };
    const both = { person: "ada", sections: ["overview", "skills"] };
    const partly = (reason: string) => ({ result: { person: { id: "ada", name: "Ada Test" }, sections: { overview: shown("Engineer") }, notRead: [{ section: "similar", reason: "not_asked" }, { section: "skills", reason }] } });
    expect([
      await failuresOf(caseOf("get_person", both, partly("not_on_page"), [overviewAt("ada"), { ...skills, failed: "NotFound" }])),
      await failuresOf(caseOf("get_person", both, partly("page_changed"), [overviewAt("ada"), { ...skills, failed: "Redirected" }])),
      await failuresOf(caseOf("get_person", both, { error: "NotFound" }, [{ page: overviewAt("ada").page, failed: "NotFound" }])),
      await failuresOf(caseOf("get_person", { person: "ada", sections: ["skills"] }, { error: "NotFound" }, [{ ...skills, failed: "NotFound" }])),
      await failuresOf(caseOf("get_person", { person: "ada", sections: ["skills"] }, { error: "UpstreamChanged" }, [{ ...skills, failed: "UpstreamChanged" }])),
    ]).toEqual([[], [], [], [], []]);
  });

  test("loads at most six pages, and the rest says call_limit", async () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const overview = people().document.pages?.["overview"];
    const edits = names.flatMap((name): ReadonlyArray<Edit> => [
      [["pages", `page_${name}`], { ...overview, path: `/in/{person}/${name}/`, page: { regions: { main: { select: "main", characters: 100 } } } }],
      [["tools", "get_person", "task", "sections", name], { description: `Part ${name}.`, page: `page_${name}` }],
    ]);
    const pages = names.slice(0, 6).map((name) => ({ page: { url: `${site}/in/ada/${name}/` }, read: read(`/in/ada/${name}/`, { main: region(name) }) }));
    const unread = [...["overview", "similar", "skills"].map((section) => ({ section, reason: "not_asked" })), { section: "g", reason: "call_limit" }];
    expect(await failuresOf(caseOf("get_person", { person: "ada", sections: names }, { result: { person: { id: "ada" }, sections: Object.fromEntries(names.slice(0, 6).map((name) => [name, shown(name)])), notRead: unread } }, pages), ...edits)).toEqual([]);
  });

  test("takes the own person from the site and reads a page of that person", async () => {
    const head = { id: "m-0", handle: "me-test" };
    expect([
      await failuresOf(caseOf("get_me", {}, { result: { person: head, sections: {}, notRead: [{ section: "overview", reason: "not_asked" }] } }, [me])),
      await failuresOf(caseOf("get_me", { sections: ["overview"] }, { result: { person: head, sections: { overview: shown("Engineer") }, notRead: [] } }, [me, overviewAt("me-test")])),
    ]).toEqual([[], []]);
  });

  test("takes an address of the site for the id, and refuses another address without a request", async () => {
    const expected = { result: { person: { id: "ada", name: "Ada Test" }, sections: { overview: shown("Engineer") }, notRead: [{ section: "similar", reason: "not_asked" }, { section: "skills", reason: "not_asked" }] } };
    for (const person of ["ada", "https://www.people.example/in/ada/?from=mail", "people.example/in/ada"]) expect(await failuresOf(caseOf("get_person", { person }, expected, [overviewAt("ada")]))).toEqual([]);
    for (const person of ["https://other.example/in/ada", "https://people.example.other.example/in/ada", "people.example/company/ada", "in/ada"]) expect(await failuresOf(caseOf("get_person", { person }, { error: "InputInvalid" }, []))).toEqual([]);
  });

  test("refuses a section that it lacks", async () => {
    expect(await failuresOf(caseOf("get_person", { person: "ada", sections: ["jobs"] }, { error: "InputInvalid" }, []))).toEqual([]);
  });
});

describe("a tool that searches a page", () => {
  const result = (more: { readonly [name: string]: string | ReadonlyArray<string> } = {}) => ({ result: { ...shown("Found"), ...more } });

  test("writes each filter as the site expects it", async () => {
    const input = { words: "ai & data", place: 12, network: ["second", "first"], posted: "week", levels: [1, 2], remote: true };
    const query = "keywords=ai%20%26%20data&geo=%5B%2212%22%5D&network=%5B%22S%22%2C%22F%22%5D&since=r604800&level=1%2C2&remote=2&start=0";
    expect(await failuresOf(caseOf("search_people", input, result(), [found(query, 3, ["geo"])]))).toEqual([]);
  });

  test("leaves out a filter without a value and one whose value has no code", async () => {
    expect(await failuresOf(caseOf("search_people", { words: "ai", network: [], remote: false }, result(), [found("keywords=ai&start=0")]))).toEqual([]);
  });

  test("names the filters that the site dropped as the tool calls them", async () => {
    const member = { request: { method: "GET" as const, url: `${site}/api/people/pat` }, reply: { status: 200, json: { urn: "urn:person:p-7" } } };
    const query = "keywords=ai&geo=%5B%2212%22%5D&knows=%5B%22p-7%22%5D&start=0";
    const renamed: ReadonlyArray<Edit> = [
      [["pages", "search", "request", "query", 6, "name"], "connectionOf"],
      [["pages", "search", "page", "kept"], ["geo", "connectionOf"]],
    ];
    expect([
      await failuresOf(caseOf("search_people", { words: "ai", place: 12, knows: "pat" }, result({ ignoredFilters: ["place", "knows"] }), [member, found(query)])),
      await failuresOf(caseOf("search_people", { words: "ai", place: 12, knows: "pat" }, result(), [member, found(query, 3, ["geo", "knows"])])),
      await failuresOf(caseOf("search_people", { words: "ai", place: 12, knows: "pat" }, result({ ignoredFilters: ["place", "knows"] }), [member, found(query.replace("knows=", "connectionOf="))]), ...renamed),
    ]).toEqual([[], [], []]);
  });

  test("stops before the page when the lookup gives another kind of id", async () => {
    const member = { request: { method: "GET" as const, url: `${site}/api/people/pat` }, reply: { status: 200, json: { urn: "urn:company:7" } } };
    expect(await failuresOf(caseOf("search_people", { words: "ai", knows: "pat" }, { error: "UpstreamChanged" }, [member]))).toEqual([]);
  });

  test("goes on by address after a full page alone, and by the numbers below the list while they go further", async () => {
    const followed = async (tool: string, input: { readonly [name: string]: string }, exchanges: ReplayCase["exchanges"]) => {
      const verdict = await run(caseOf(tool, input, { result: null }, exchanges, { then: [{ follow: true, expect: { result: shown(tool) } }] }));
      return [verdict.attempts, verdict.outcome];
    };
    const tracked = (entries: number, further: boolean, number?: number) => ({ page: { url: `${site}/tracker/`, ...(number === undefined ? {} : { number }) }, read: read("/tracker/", { main: region("list_tracked") }, { entries, ...(further ? { further } : {}) }) });
    expect(await followed("list_tracked", {}, [tracked(9, true), tracked(10, false, 2)])).toEqual([2, { _tag: "result", value: shown("list_tracked") }]);
    expect(await failuresOf(caseOf("list_tracked", {}, { result: shown("list_tracked") }, [tracked(10, false)]))).toEqual([]);
    const verdict = await run(caseOf("search_people", { words: "ai" }, { result: null }, [found("keywords=ai&start=0", 10), found("keywords=ai&start=25", 4)], { then: [{ follow: true, expect: result() }] }));
    expect([verdict.attempts, verdict.outcome]).toEqual([2, { _tag: "result", value: shown("Found") }]);
  });

  test("answers an empty page as an empty text, and a changed page as an error", async () => {
    const page = { url: `${site}/search/people/?keywords=ai&start=0` };
    expect([
      await failuresOf(caseOf("search_people", { words: "ai" }, { result: shown("") }, [{ page, absent: true }])),
      await failuresOf(caseOf("search_people", { words: "ai" }, { error: "UpstreamChanged" }, [{ page, failed: "UpstreamChanged" }])),
    ]).toEqual([[], []]);
  });

  test("says when the page was still loading and when it holds more text", async () => {
    const exchange = { page: { url: `${site}/search/people/?keywords=ai&start=0` }, read: read("/search/people/", { main: region("Found", { cut: true }) }, { unsettled: true }) };
    expect(await failuresOf(caseOf("search_people", { words: "ai" }, { result: { text: "Found", links: [], cut: true, unsettled: true, ageSeconds: 0 } }, [exchange]))).toEqual([]);
  });

  test("wants the entries of the input, else the default, at most what the page allows, and the whole page of a list with pages", () => {
    const search = people([["pages", "search", "input", "properties", "limit", "default"], 15]).document.pages?.["search"];
    if (search === undefined) throw new Error("The example has no search.");
    const { paging, ...single } = search;
    const wanted = (page: Parameters<typeof wantedEntries>[0]) => [{ limit: 25 }, {}, { limit: 900 }, { limit: 5 }].map((input) => wantedEntries(page, input));
    expect([paging === undefined, wanted(single), wanted(search)]).toEqual([false, [25, 15, 50, 5], [0, 0, 0, 0]]);
  });
});

describe("a tool with two tasks", () => {
  const items = (...of: ReadonlyArray<string>) => ({ result: { items: of } });
  const get = (url: string, ...of: ReadonlyArray<string>) => ({ request: { method: "GET" as const, url: `${site}${url}` }, reply: { status: 200, json: { items: of } } });

  test("picks the second one if the call sets its field, and writes nested values", async () => {
    const older = "/api/messages/older?q=(conversation:c%2C1,page:(before:m-9,count:20),kinds:List(text,c%2C1))";
    expect([
      await failuresOf(caseOf("get_messages", { conversation: "c,1" }, items("new"), [get("/api/messages?conversation=c%2C1", "new")])),
      await failuresOf(caseOf("get_messages", { conversation: "c,1", before: "m-9" }, items("old"), [get(older, "old")])),
    ]).toEqual([[], []]);
  });

  test("refuses a field that belongs to the other task alone", async () => {
    const split: ReadonlyArray<Edit> = [[["operations", "list", "input", "properties", "unread"], { type: "boolean" }]];
    expect(await failuresOf(caseOf("get_messages", { conversation: "c-1", before: "m-9", unread: true }, { error: "InputInvalid" }, []), ...split)).toEqual([]);
  });
});
