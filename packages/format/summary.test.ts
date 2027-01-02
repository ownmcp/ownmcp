import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result } from "effect";
import { type CompiledRecipe, validateRecipe } from "./document.ts";
import { spentClasses, summarizeTool } from "./summary.ts";
import { people } from "./test/people.ts";

type Node = { [name: string]: unknown };

const source = readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url));
const recipe = Result.getOrThrow(validateRecipe(source));

const variant = (edit: (document: Node) => void) => {
  const document = JSON.parse(source.toString()) as Node;
  edit(document);
  return Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
};
const nodeAt = (document: Node, ...path: ReadonlyArray<string>) => path.reduce((node, key) => node[key] as Node, document);
const withCap = (cap: number) =>
  variant((document) => {
    nodeAt(document, "tools", "list_conversation_details", "task").cap = cap;
  });
const summaryOf = (tool: string, policy?: unknown) => Result.getOrThrow(summarizeTool(recipe, tool, policy));
const failureOf = (result: ReturnType<typeof summarizeTool>) => Result.match(result, { onSuccess: () => undefined, onFailure: (failure) => failure });

describe("summarizeTool", () => {
  test("takes the word of a public recipe for a tool that reads, and looks at each request of a private one", () => {
    const effectOf = (held: CompiledRecipe, tool: string) => Result.getOrThrow(summarizeTool(held, tool)).effect;
    const own: CompiledRecipe = { ...recipe, isPrivate: true };
    expect(["whoami", "read_conversation", "send_message"].map((tool) => [effectOf(recipe, tool), effectOf(own, tool)])).toEqual([["read", "read"], ["read", "write"], ["write", "write"]]);
  });

  test("bounds a single read and one requested page at one send", () => {
    for (const tool of ["whoami", "list_conversations"]) expect({ tool, sends: summaryOf(tool).maxOriginRequests, handoffs: summaryOf(tool).maxHandoffs }).toEqual({ tool, sends: 1, handoffs: 1 });
  });

  test("bounds listThenDetail with the detail cap D at 1 + D", () => {
    const summary = summaryOf("list_conversation_details");
    expect(summary.roles.map(({ role, multiplicity, maxOriginRequests }) => ({ role, multiplicity, maxOriginRequests }))).toEqual([
      { role: "list", multiplicity: 1, maxOriginRequests: 1 },
      { role: "detail", multiplicity: 2, maxOriginRequests: 2 },
    ]);
    expect(summary.maxOriginRequests).toBe(3);
    expect(Result.map(summarizeTool(withCap(5), "list_conversation_details"), ({ maxOriginRequests }) => maxOriginRequests)).toEqual(Result.succeed(6));
  });

  test("bounds lookupThenRead at two sends, and at four with two retries of the read", () => {
    expect(summaryOf("read_conversation").maxOriginRequests).toBe(2);
    expect(summaryOf("read_conversation", { retries: { read: 2 } }).maxOriginRequests).toBe(4);
    expect(summaryOf("read_conversation", { retries: { read: 2 } }).maxHandoffs).toBe(4);
  });

  test("counts transport retries on the route in the origin bound and not in the handoffs", () => {
    const summary = summaryOf("read_conversation", { transportRetries: { api: 1 } });
    expect({ handoffs: summary.maxHandoffs, sends: summary.maxOriginRequests }).toEqual({ handoffs: 2, sends: 4 });
  });

  test("bounds the write at the live read, the token read and one mutation, with its weighted cost", () => {
    const summary = summaryOf("send_message");
    expect(summary.roles.map(({ role, operation, effect }) => ({ role, operation, effect }))).toEqual([
      { role: "live", operation: "liveConversation", effect: "read" },
      { role: "token", operation: "composeToken", effect: "read" },
      { role: "write", operation: "sendMessage", effect: "write" },
    ]);
    expect({ effect: summary.effect, sends: summary.maxOriginRequests, mutations: summary.maxMutationHandoffs, cost: summary.cost }).toEqual({
      effect: "write",
      sends: 4,
      mutations: 1,
      cost: { classes: { read: 2, message: 2 }, routes: { api: 2, send: 2 }, day: 4 },
    });
  });

  test("reserves two requests for a write without a policy and under a policy of 0, three under a policy of 2, and one for a read on the same route", () => {
    const shared = variant((document) => Object.assign(nodeAt(document, "operations", "composeToken"), { route: "send" }));
    const reserved = [{}, { transportRetries: { send: 0 } }, { transportRetries: { send: 2 } }].map((policy) => Result.getOrThrow(summarizeTool(recipe, "send_message", policy)).roles.find(({ role }) => role === "write")?.maxOriginRequests);
    const roles = Result.getOrThrow(summarizeTool(shared, "send_message")).roles.map(({ role, route, maxOriginRequests }) => [role, route, maxOriginRequests]);
    expect({ reserved, roles }).toEqual({ reserved: [2, 2, 3], roles: [["live", "api", 1], ["token", "send", 1], ["write", "send", 2]] });
  });

  test("refuses a dispatcher retry of a mutation and multiplies its origin requests by transport retries alone", () => {
    expect(failureOf(summarizeTool(recipe, "send_message", { retries: { write: 1 } }))).toEqual({ _tag: "MutationRetried", tool: "send_message", role: "write" });
    expect(failureOf(summarizeTool(recipe, "send_message", { retries: { write: 0, live: 1 } }))).toBeUndefined();
    const summary = summaryOf("send_message", { transportRetries: { api: 1, send: 1 } });
    expect({ mutations: summary.maxMutationHandoffs, sends: summary.maxOriginRequests }).toEqual({ mutations: 1, sends: 6 });
  });

  test("refuses a policy that holds no nonnegative safe integer", () => {
    for (const policy of [{ retries: { read: -1 } }, { retries: { read: 1.5 } }, { retries: { read: Number.POSITIVE_INFINITY } }, { retries: { read: 2 ** 53 } }, { transportRetries: { api: Number.NaN } }, { retries: { probe: 1 } }]) {
      expect({ policy, failure: failureOf(summarizeTool(recipe, "read_conversation", policy))?._tag }).toEqual({ policy, failure: "PolicyInvalid" });
    }
  });

  test("refuses a count above the safe integer range", () => {
    expect(failureOf(summarizeTool(withCap(Number.MAX_SAFE_INTEGER), "list_conversation_details", { retries: { detail: 2 } }))).toEqual({ _tag: "CountOverflow", tool: "list_conversation_details", role: "detail" });
    expect(Result.map(summarizeTool(withCap(Number.MAX_SAFE_INTEGER - 1), "list_conversation_details"), ({ maxOriginRequests }) => maxOriginRequests)).toEqual(Result.succeed(Number.MAX_SAFE_INTEGER));
  });

  test("keeps numeric costs for classes and routes named like Object.prototype members", () => {
    const named = variant((document) => {
      const limits = nodeAt(document, "limits");
      limits.classes = { constructor: { window: "utcDay", recommended: 500, maximum: 1000 }, toString: { window: "utcWeek", recommended: 20, maximum: 50 } };
      limits.routes = { constructor: { perMinute: 30 }, toString: { perMinute: 10 } };
      for (const [id, operation] of Object.entries(nodeAt(document, "operations"))) {
        const write = id === "sendMessage";
        Object.assign(operation as Node, { class: write ? "toString" : "constructor", route: write ? "toString" : "constructor" });
      }
    });
    const summary = Result.getOrThrow(summarizeTool(named, "send_message", { transportRetries: {} }));
    expect(summary.cost).toEqual({ classes: { constructor: 2, toString: 2 }, routes: { constructor: 2, toString: 2 }, day: 4 });
    expect(Result.getOrThrow(summarizeTool(named, "whoami", { transportRetries: { toString: 1 } })).maxOriginRequests).toBe(1);
  });

  test("names the reachable operations, normalized origins, methods and route templates", () => {
    const summary = summaryOf("read_conversation");
    expect({ operations: summary.operations, origins: summary.origins, methods: summary.methods, routeTemplates: summary.routeTemplates, effect: summary.effect }).toEqual({
      operations: ["findConversation", "readConversation"],
      origins: ["http://127.0.0.1:8787"],
      methods: ["POST", "GET"],
      routeTemplates: ["/api/conversations/search", "/api/conversations/{id}"],
      effect: "read",
    });
  });

  test("reserves the class weight of every role, so the write costs message 2, read 2, four route units and four day units", () => {
    const { cost } = summaryOf("send_message");
    expect({ message: cost.classes["message"], routes: cost.routes, day: cost.day, read: cost.classes["read"] }).toEqual({ message: 2, routes: { api: 2, send: 2 }, day: 4, read: 2 });
  });

  test("reserves D detail weights for the cap D, for caps 1, 2 and 3, and refuses the cap 0", () => {
    const reserved = [1, 2, 3].map((cap) => Result.map(summarizeTool(withCap(cap), "list_conversation_details"), ({ cost }) => cost));
    expect(reserved).toEqual([
      Result.succeed({ classes: { read: 2 }, routes: { api: 2 }, day: 2 }),
      Result.succeed({ classes: { read: 3 }, routes: { api: 3 }, day: 3 }),
      Result.succeed({ classes: { read: 4 }, routes: { api: 4 }, day: 4 }),
    ]);
    const document = JSON.parse(source.toString()) as Node;
    nodeAt(document, "tools", "list_conversation_details", "task").cap = 0;
    expect(Result.isFailure(validateRecipe(new TextEncoder().encode(JSON.stringify(document))))).toBe(true);
  });

  test("returns the unspent detail units: under the cap 3, details read 0, 1, 2 and 3 spend 1, 2, 3 and 4 read units", () => {
    const summary = Result.getOrThrow(summarizeTool(withCap(3), "list_conversation_details"));
    expect([0, 1, 2, 3].map((details) => spentClasses(summary, new Map([["list", 1], ["detail", details]])))).toEqual([{ read: 1 }, { read: 2 }, { read: 3 }, { read: 4 }]);
    expect(spentClasses(summary, new Map([["detail", 9]]))).toEqual({ read: 3 });
  });

  test("spends 3 detail weights for a cap of 20 that read 3 details", () => {
    const apart = variant((document) => {
      nodeAt(document, "limits", "classes").detail = { window: "utcDay", recommended: 100, maximum: 200 };
      Object.assign(nodeAt(document, "operations", "conversationDetail"), { class: "detail", weight: 1 });
      nodeAt(document, "tools", "list_conversation_details", "task").cap = 20;
    });
    const summary = Result.getOrThrow(summarizeTool(apart, "list_conversation_details"));
    expect({ reserved: summary.cost.classes, spent: spentClasses(summary, new Map([["list", 1], ["detail", 3]])) }).toEqual({ reserved: { read: 1, detail: 20 }, spent: { read: 1, detail: 3 } });
  });

  test("charges each logical role execution, so one operation bound in two roles costs two units", () => {
    const twice = variant((document) => void Object.assign(nodeAt(document, "tools", "read_conversation", "task"), { lookup: "findConversation", read: "findConversation" }));
    const summary = Result.getOrThrow(summarizeTool(twice, "read_conversation"));
    expect({ operations: summary.operations, classes: summary.cost.classes, sends: summary.maxOriginRequests }).toEqual({ operations: ["findConversation"], classes: { read: 2 }, sends: 2 });
  });

  test("charges no class units for dispatcher or transport retries, only route and day units", () => {
    const plain = summaryOf("list_conversation_details");
    const retried = summaryOf("list_conversation_details", { retries: { list: 1, detail: 2 }, transportRetries: { api: 1 } });
    expect({ plain: plain.cost, retried: retried.cost }).toEqual({
      plain: { classes: { read: 3 }, routes: { api: 3 }, day: 3 },
      retried: { classes: { read: 3 }, routes: { api: 16 }, day: 16 },
    });
    expect(spentClasses(retried, new Map([["list", 1], ["detail", 2]]))).toEqual({ read: 3 });
  });
});

describe("a tool with sections", () => {
  const summary = Result.getOrThrow(summarizeTool(people([["pages", "skills", "furtherClasses"], ["weekly"]]), "get_person"));

  test("has one role for each page, so each page is counted alone", () => {
    expect(summary.roles.map(({ role, operation }) => ({ role, operation }))).toEqual([{ role: "page:overview", operation: "overview" }, { role: "page:skills", operation: "skills" }]);
  });

  test("spends every class of a page that was loaded, and none of a page that was not", () => {
    expect([spentClasses(summary, new Map([["page:overview", 1]])), spentClasses(summary, new Map([["page:overview", 1], ["page:skills", 1]]))]).toEqual([{ reads: 1, weekly: 0 }, { reads: 2, weekly: 1 }]);
  });
});
