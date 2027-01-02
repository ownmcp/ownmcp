import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Result } from "effect";
import { type ReplayCase, validateCases } from "./cases.ts";
import { checkClaims, validateClaims } from "./claims.ts";
import { validateRecipe } from "./document.ts";
import { canonicalJson } from "./json.ts";
import type { Json } from "./source.ts";

type Node = { [name: string]: unknown };

const fixture = (name: string) => readFileSync(new URL(`../../fixtures/site/recipe/${name}`, import.meta.url));
const recipe = Result.getOrThrow(validateRecipe(fixture("recipe.json")));
const { cases } = Result.getOrThrow(validateCases(fixture("cases.json"), recipe));
const found = cases.find(({ tool, id }) => tool === "get_conversation" && id === "found");
if (found === undefined) throw new Error("the fixture lacks the case found");

const sha256 = (value: Json) => new Bun.CryptoHasher("sha256").update(canonicalJson(value)).digest("hex");
const review = Date.parse("2027-03-12T00:00:00Z");
const assertion = { provider: "Example", surface: "REST", sourceRevision: "client 2.4.0", field: "GET /api/conversations", readAt: "2026-12-12T06:40:00Z", reviewBy: "2027-03-12T00:00:00Z" };
const entryOf = (replayCase: ReplayCase, change: Node = {}): Node => ({
  id: "ev-found",
  suite: "cases.json",
  case: `${replayCase.tool}/${replayCase.id}`,
  caseSha256: sha256(replayCase),
  expectation: { basis: "the published fields of a conversation", sha256: sha256([replayCase.expect]) },
  integrationRevision: "1",
  transformationRevision: "none",
  maintainer: "ada",
  source: { class: "publication", reference: "client 2.4.0" },
  assertions: [assertion],
  ...change,
});
const read = (...entries: ReadonlyArray<Node>) => validateClaims(new TextEncoder().encode(JSON.stringify({ format: "ownmcp.evidence", version: 1, entries })));
const statesAt = (now: number, held: ReadonlyArray<ReplayCase>, ...entries: ReadonlyArray<Node>) =>
  Effect.runPromise(checkClaims(recipe, held, Result.getOrThrow(read(...entries)), now)).then((report) => report.entries.map(({ state, reasons }) => ({ state, reasons })));

const renamed = (title: string) => JSON.parse(JSON.stringify(found).replaceAll("Pat and Ada", title)) as ReplayCase;

describe("evidence entries of replay cases", () => {
  test("are current until the millisecond before the earliest review and expired from that instant", async () => {
    const entry = entryOf(found, { assertions: [{ ...assertion, reviewBy: "2027-06-01T00:00:00Z" }, assertion] });
    expect([await statesAt(review - 1, [found], entry), await statesAt(review, [found], entry)]).toEqual([[{ state: "current", reasons: [] }], [{ state: "expired", reasons: [] }]]);
  });

  test("qualify the same case apart from each other, and never expire without a statement on a provider", async () => {
    const observed = entryOf(found, { id: "ev-observed", source: { class: "observation", reference: "a capture" }, assertions: [{ ...assertion, reviewBy: "2027-06-01T00:00:00Z" }] });
    const generated = entryOf(found, { id: "ev-generated", source: { class: "generated", reference: "the case builder" }, assertions: [] });
    expect((await statesAt(review, [found], entryOf(found), observed, generated)).map(({ state }) => state)).toEqual(["expired", "current", "current"]);
  });

  test("fail for a changed case, a changed expectation, a failing case and a missing case, each with its reason", async () => {
    const served = { ...found, exchanges: found.exchanges.map((exchange) => (!("request" in exchange) || exchange.reply === undefined ? exchange : { ...exchange, reply: { ...exchange.reply, headers: { "x-served-by": "b" } } })) };
    const other = renamed("Pat and Eve");
    const failing = { ...found, exchanges: other.exchanges };
    const failed = (reason: string) => [{ state: "failed" as const, reasons: [reason] }];
    expect({
      changed: await statesAt(0, [served], entryOf(found)),
      expectation: await statesAt(0, [other], entryOf(found, { caseSha256: sha256(other) })),
      failing: await statesAt(0, [failing], entryOf(failing)),
      missing: await statesAt(0, [], entryOf(found)),
    }).toEqual({
      changed: failed(`the case has the SHA-256 ${sha256(served)}`),
      expectation: failed(`the expectation has the SHA-256 ${sha256([other.expect])}`),
      failing: failed("the case fails in recipe test"),
      missing: failed("the recipe has no case get_conversation/found"),
    });
  });

  test("are refused for a repeated id, an observation without a statement, a time outside UTC and an unknown field", () => {
    const pointersOf = (...entries: ReadonlyArray<Node>) => Result.match(read(...entries), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer }) => pointer) });
    expect([
      pointersOf(entryOf(found)),
      pointersOf(entryOf(found), entryOf(found)),
      pointersOf(entryOf(found, { source: { class: "observation", reference: "a capture" }, assertions: [] })),
      pointersOf(entryOf(found, { assertions: [{ ...assertion, reviewBy: "2027-03-12T00:00:00+08:00" }] })),
      pointersOf(entryOf(found, { verdict: "passed" })),
    ]).toEqual([[], ["/entries/1/id"], ["/entries/0/assertions"], ["/entries/0/assertions/0/reviewBy"], ["/entries/0/verdict"]]);
  });
});
