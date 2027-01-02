import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { RecipeDocument } from "../document.ts";
import type { Json } from "../source.ts";
import { constantsOf, unprovenConstants, unprovenValues } from "./proven.ts";
import type { RecordedHop, TaskRecording } from "./recorded.ts";

const full = JSON.parse(readFileSync(new URL("../../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8")) as RecipeDocument;
const { sendMessage } = full.operations;
if (sendMessage === undefined) throw new Error("The test site sends messages.");

const site = "http://127.0.0.1:8787";
const sending = (path: string, request: Json): RecipeDocument => ({ ...full, pages: {}, presses: {}, operations: { send: { ...sendMessage, path, request } as typeof sendMessage } });
const recording = (hop: Partial<RecordedHop>): ReadonlyArray<TaskRecording> => [
  { id: "one", end: "done", captures: [{ action: { kind: "click" }, requests: [{ method: "POST", address: `${site}/api/send`, status: 200, headers: {}, sent: { state: "absent" }, received: { state: "absent" }, ...hop }] }] },
];
const unproven = (request: Json, hop: Partial<RecordedHop> = {}, path = "/api/send") => unprovenConstants(sending(path, request), recording(hop)).map(({ at, text }) => [at.replace("operations.send.", ""), text]);
const json = (value: Json) => ({ state: "complete", text: JSON.stringify(value) }) as const;
const mark = "[value:qwrtz:1]";

describe("a constant of a request", () => {
  test.each([
    ["a segment of the path", {}, "/api/folded%2Dpaper", "path", "folded%2Dpaper"],
    ["a value of the query", { query: [{ name: "of", value: "paper" }] }, undefined, "request.query.0.value", "paper"],
    ["a part of a structured value", { query: [{ name: "of", tuple: { kind: "paper" } }] }, undefined, "request.query.0.tuple.kind", "paper"],
    ["a header", { headers: { "x-kind": "paper" } }, undefined, "request.headers.x-kind", "paper"],
    ["the header with the cookies", { headers: { cookie: "sid=paper" } }, undefined, "request.headers.cookie", "sid=paper"],
    ["a text beside a slot", { headers: { authorization: "Bearer paper-{token}" } }, undefined, "request.headers.authorization", "Bearer paper-{token}"],
    ["a field of the body", { body: { kind: "json", value: { of: ["paper", 4711] } } }, undefined, "request.body.value.of.0", "paper"],
    ["a field of a form", { body: { kind: "form", fields: { of: "paper" } } }, undefined, "request.body.fields.of", "paper"],
    ["the value of a slot without an input", { slots: { of: { from: "input", field: "of", otherwise: "paper" } } }, undefined, "request.slots.of.otherwise", "paper"],
    ["the map of a slot", { slots: { of: { from: "input", field: "of", map: { new: "paper" } } } }, undefined, "request.slots.of.map.new", "paper"],
  ])("is named in %s when no recording shows it", (_, request, path, at, text) => {
    expect(unproven(request, { headers: { cookie: mark, authorization: `Bearer ${mark}`, "x-kind": mark }, sent: json({ of: [mark] }) }, path)).toContainEqual([at, text]);
  });

  test("passes when a recording shows it, also beside a slot and in an encoded path", () => {
    const request = {
      query: [{ name: "of", value: "{of}" }, { name: "kind", value: "folded paper" }, { name: "sort", tuple: { by: "date" } }],
      headers: { authorization: "Bearer {token}", "content-type": "application/json; charset=utf-8" },
      body: { kind: "json", value: { to: "urn:person:{id}", size: 20, isNew: true } },
    };
    const hop = {
      address: `${site}/api/folded-paper?of=1&kind=folded+paper&sort=(by:date)`,
      headers: { authorization: `Bearer ${mark}`, "content-type": "application/json; charset=utf-8" },
      sent: json({ to: "urn:person:48151623", size: 20, isNew: true }),
    };
    expect(unproven(request, hop, "/api/folded%2Dpaper")).toEqual([]);
  });

  test("is part of no longer word of a recording", () => {
    expect(unproven({ headers: { "x-kind": "paper" } }, { headers: { "x-kind": "paperclip" } })).toEqual([["request.headers.x-kind", "paper"]]);
  });

  test("is named when it is a part of a recorded value, or when only a reply shows it", () => {
    const request = { headers: { "x-kind": "paper" } };
    expect(unproven(request, { headers: { "x-kind": "folded paper" } })).toEqual([["request.headers.x-kind", "paper"]]);
    expect(unproven(request, { headers: { "x-kind": mark }, received: json({ kind: "paper" }) })).toEqual([["request.headers.x-kind", "paper"]]);
  });

  test.each([["paper-{of}", "folded paper-12"], ["{of}-paper", "12-paperclip"]])("is named as %s beside a slot when %s alone is recorded", (text, recorded) => {
    expect(unproven({ headers: { "x-kind": text } }, { headers: { "x-kind": recorded } })).toEqual([["request.headers.x-kind", text]]);
  });

  test("is found in the paths of a page and in the ones it needs", () => {
    const page = { regions: {}, landing: ["/area/*/paper"], needed: ["/area/reed"], absent: [{ landing: "/gone/ink" }], links: [{ kind: "person", select: "a", path: "/area/{id}/quill" }] };
    const recipe = { ...full, operations: {}, pages: { home: { origin: site, path: "/home", page } }, presses: { send: { origin: site, path: "/home", needed: ["/area/wax"] } } } as unknown as RecipeDocument;
    expect(unprovenConstants(recipe, recording({ address: `${site}/area/${mark}/home` })).map(({ at, text }) => [at, text])).toEqual([
      ["pages.home.page.landing.0", "paper"],
      ["pages.home.page.needed.0", "reed"],
      ["pages.home.page.absent.0.landing", "gone"],
      ["pages.home.page.absent.0.landing", "ink"],
      ["pages.home.page.links.0.path", "quill"],
      ["presses.send.needed.0", "wax"],
    ]);
  });

  test("is found in the proof of a press", () => {
    const proof = { path: "/shown/paper", query: [{ name: "of", value: "ink" }], shows: { select: "button" } };
    const recipe = { ...full, operations: {}, pages: {}, presses: { send: { origin: site, path: "/send", proof } } } as unknown as RecipeDocument;
    expect(constantsOf(recipe)).toEqual(expect.arrayContaining([{ at: "presses.send.proof.path", text: "paper" }, { at: "presses.send.proof.query.0.value", text: "ink" }]));
  });
});

describe("a value of a case", () => {
  const known = ["/api/conversations/{conversation}/messages", site, "limit", "Ines Example", "c-1", "standin1", "20"];
  const named = (at: string, text: string) => unprovenValues([{ at, text }], known).map(({ text: value }) => value);

  test.each([
    ["an address", "0.exchanges.0.request.url", `${site}/api/conversations/c-1/messages?limit=20`],
    ["a text of two stand-ins", "0.exchanges.0.reply.json.author", "Ines Example, c-1"],
    ["the class of an error", "0.expect.error", "SignedOut"],
    ["the error of a later call", "cases.0.then.1.expect.error", "SignedOut"],
    ["a status", "0.exchanges.0.reply.status", "403"],
  ])("passes as %s from stand-ins and constants", (_, at, text) => {
    expect(named(at, text)).toEqual([]);
  });

  test.each([
    ["an input", "0.input.conversation", "paper"],
    ["an address", "0.exchanges.0.request.url", `${site}/api/conversations/paper/messages`],
    ["a cookie", "0.cookies.sid", "paper"],
    ["a field of a reply that is called id", "0.exchanges.0.reply.json.id", "paper"],
    ["the id in a list of a reply", "0.exchanges.0.reply.json.items.3.id", "paper"],
    ["a result", "0.expect.result.error", "paper"],
    ["a text that joins two stand-ins", "0.expect.result.id", "c-120"],
    ["a text beside a stand-in", "0.exchanges.0.request.headers.authorization", "standin1 paper"],
  ])("is named as %s that nobody declared", (_, at, text) => {
    expect(named(at, text)).toEqual([text]);
  });
});
