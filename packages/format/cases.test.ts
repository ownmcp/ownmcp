import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result } from "effect";
import { validateCases } from "./cases.ts";
import { validateRecipe } from "./document.ts";

type Node = { [name: string]: unknown };

const recipeSource = readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url));
const casesSource = readFileSync(new URL("../../fixtures/site/recipe/cases.json", import.meta.url), "utf8");
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const recipe = Result.getOrThrow(validateRecipe(recipeSource));

const fixture = JSON.parse(casesSource) as { cases: Array<Node> };
const caseOf = (tool: string, id: string) => fixture.cases.find((replayCase) => replayCase["tool"] === tool && replayCase["id"] === id) ?? {};
const committed = caseOf("send_message", "committed");
const untyped = { ...committed, expect: { result: { id: "c-1-m4" } } };
const firstPage = caseOf("list_conversations", "first-page");
const pointersOf = (cases: ReadonlyArray<Node>) =>
  Result.match(validateCases(encode({ ...fixture, cases }), recipe), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer }) => pointer) });

describe("validateCases", () => {
  test("accepts the fixture cases of the fixture recipe", () => {
    expect(pointersOf(fixture.cases)).toEqual([]);
  });

  test("requires a typed write outcome from each call of a tool with a write", () => {
    expect(pointersOf([untyped])).toEqual(["/cases/0/expect/write"]);
    expect(pointersOf([committed])).toEqual([]);
    expect(pointersOf([{ ...firstPage, then: [{ tool: "send_message", expect: { result: { id: "c-1-m4" } } }] }])).toEqual(["/cases/0/then/0/expect/write"]);
  });

  test("accepts an absent reply, a binding and coverage, and refuses an unknown write state", () => {
    const absent = { ...committed, binding: { account: "a", device: "d", generation: 2, subject: "a" }, coverage: [], expect: { error: "OutcomeUnknown", write: "maybe_committed" } };
    const exchanges = (committed["exchanges"] as Array<Node>).map((exchange, index) => (index === 2 ? { request: exchange["request"] } : exchange));
    expect(pointersOf([{ ...absent, exchanges }])).toEqual([]);
    expect(pointersOf([{ ...absent, expect: { error: "OutcomeUnknown", write: "sent" } }])).not.toEqual([]);
  });

  test("admits a recorded reply with status 999 beside 100 to 599, and no other status", () => {
    const replying = (status: number) => ({
      ...committed,
      expect: { result: { id: "m1" }, write: "committed" },
      exchanges: (committed["exchanges"] as Array<Node>).map((exchange, index) => (index === 0 ? { ...exchange, reply: { ...(exchange["reply"] as Node), status } } : exchange)),
    });
    expect([99, 100, 599, 600, 998, 999, 1000].map((status) => pointersOf([replying(status)]).length === 0)).toEqual([false, true, true, false, false, true, false]);
  });

  test("refuses a recorded header that differs from another only in letter case", () => {
    const recorded = (side: "request" | "reply", headers: Node) => ({ ...committed, exchanges: (committed["exchanges"] as Array<Node>).map((exchange, index) => (index === 2 ? { ...exchange, [side]: { ...(exchange[side] as Node), headers } } : exchange)) });
    expect(pointersOf([recorded("request", { "x-csrf": "stale", "X-Csrf": "tok" })])).toEqual(["/cases/0/exchanges/2/request/headers/X-Csrf"]);
    expect(pointersOf([recorded("request", { "X-Csrf": "tok", "x-csrf": "stale" })])).toEqual(["/cases/0/exchanges/2/request/headers/x-csrf"]);
    expect(pointersOf([recorded("reply", { Location: "/login", location: "/checkpoint/challenge" })])).toEqual(["/cases/0/exchanges/2/reply/headers/location"]);
  });

  test("refuses a later call that names an undeclared tool or both follows and names a continuation", () => {
    expect(pointersOf([{ ...firstPage, then: [{ tool: "missing", expect: { result: {} } }] }])).toEqual(["/cases/0/then/0/tool"]);
    expect(pointersOf([{ ...firstPage, then: [{ follow: true, continuation: "listConversations:2", expect: { result: {} } }] }])).toEqual(["/cases/0/then/0/follow"]);
    expect(pointersOf([{ ...firstPage, then: [{ follow: true, expect: { result: {} } }] }])).toEqual([]);
  });
});
