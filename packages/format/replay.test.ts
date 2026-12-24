import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Result } from "effect";
import { type ReplayCase, validateCases } from "./cases.ts";
import { type CompiledOperation, type CompiledRecipe, validateRecipe } from "./document.ts";
import { boundLength, type CaseVerdict, continuationOf, type Outcome, runCase, runCases } from "./replay.ts";
import type { Json } from "./source.ts";

type Node = { [name: string]: unknown };

const recipeSource = readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url));
const casesSource = readFileSync(new URL("../../fixtures/site/recipe/cases.json", import.meta.url));
const recipe = Result.getOrThrow(validateRecipe(recipeSource));
const fixture = Result.getOrThrow(validateCases(casesSource, recipe));

const caseOf = (id: string, edit: (replayCase: Node) => void = () => {}): ReplayCase => {
  const found = fixture.cases.find((replayCase) => replayCase.id === id);
  if (found === undefined) throw new Error(`no case ${id}`);
  const copy = structuredClone(found) as unknown as Node;
  edit(copy);
  return copy as unknown as ReplayCase;
};
const at = (node: Node, ...path: ReadonlyArray<string | number>) => path.reduce<Node>((current, key) => current[key] as Node, node);
const run = (replayCase: ReplayCase, compiled: CompiledRecipe = recipe) => Effect.runPromise(runCase(compiled, replayCase));
const summary = ({ passed, attempts, claims, failures }: CaseVerdict) => ({ passed, attempts, claims, failures: failures.map(({ kind }) => kind) });
const compiled = (edit: (document: Node) => void) => {
  const document = JSON.parse(recipeSource.toString()) as Node;
  edit(document);
  return Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
};
const observed = (verdict: CaseVerdict) => ({ attempts: verdict.attempts, outcome: verdict.outcome });
const cursorAt = (cursor: string, input: Node = { limit: 2 }, account = "") => continuationOf("listConversations", JSON.stringify({ account, device: "", generation: 0, input, cursor }));
const expectedResult = (id: string) => at(caseOf(id) as unknown as Node, "expect").result as Json;
const listed = { id: "c-1", title: "Pat and Ada" };
const segmentedAt = (path: string) =>
  compiled((document) => {
    at(document, "operations").segmentRead = {
      ...structuredClone(at(document, "operations", "session")),
      subject: undefined,
      path,
      input: { type: "object", properties: { segment: { type: "string" } }, required: ["segment"] },
      request: { slots: { segment: { from: "input", field: "segment" } } },
    };
    at(document, "tools").segment = { description: "Reads a segment.", task: { kind: "single", operation: "segmentRead" } };
  });
const segmentCase = (value: string, url: string): ReplayCase => ({
  id: "segment",
  tool: "segment",
  binding: { subject: "me" },
  input: { segment: value },
  expect: { result: { id: "me" } },
  exchanges: [{ request: { method: "GET", url }, reply: { status: 200, json: { account: { id: "me" } } } }],
});

let fetches = 0;
const realFetch = globalThis.fetch;

beforeEach(() => {
  fetches = 0;
  globalThis.fetch = Object.assign(() => {
    fetches += 1;
    return Promise.reject(new Error("the network is disabled"));
  }, { preconnect: realFetch.preconnect });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  expect(fetches).toBe(0);
});

describe("runCase", () => {
  test("passes every fixture case with one attempt and one claim per exchange", async () => {
    const verdicts = await Effect.runPromise(runCases(recipe, fixture.cases));
    expect(verdicts.map((verdict) => ({ case: `${verdict.tool}/${verdict.id}`, ...summary(verdict) }))).toEqual(
      fixture.cases.map((replayCase) => ({ case: `${replayCase.tool}/${replayCase.id}`, passed: true, attempts: replayCase.exchanges.length, claims: replayCase.exchanges.length, failures: [] })),
    );
  });

  test("fails both cases when their 200 replies are swapped", async () => {
    const reply = (id: string) => at(caseOf(id) as unknown as Node, "exchanges", 1).reply;
    const swapped = await Promise.all([
      run(caseOf("pat", (replayCase) => void (at(replayCase, "exchanges", 1).reply = reply("lee")))),
      run(caseOf("lee", (replayCase) => void (at(replayCase, "exchanges", 1).reply = reply("pat")))),
    ]);
    expect(swapped.map(summary)).toEqual([0, 1].map(() => ({ passed: false, attempts: 2, claims: 2, failures: ["outcome"] })));
  });

  test("fails the result assertion when the declared cursor is removed", async () => {
    const verdict = await run(caseOf("first-page", (replayCase) => void delete at(replayCase, "exchanges", 0, "reply", "json").next));
    const { items } = expectedResult("first-page") as { readonly items: Json };
    expect({ ...summary(verdict), outcome: verdict.outcome }).toEqual({ passed: false, attempts: 1, claims: 1, failures: ["outcome"], outcome: { _tag: "result", value: { items } } });
  });

  test("pulls no cursor page until a call asks for it, and the later call is a case of its own", async () => {
    const first = await run(caseOf("first-page"));
    expect({ attempts: first.attempts, continuation: first.outcome }).toEqual({ attempts: 1, continuation: { _tag: "result", value: expectedResult("first-page") } });
    expect(expectedResult("first-page")).toMatchObject({ continuation: cursorAt("2", { limit: 2 }, "a") });
    const withNextPage = caseOf("first-page", (replayCase) => {
      const exchanges = at(replayCase, "exchanges") as unknown as Array<unknown>;
      exchanges.push(at(caseOf("second-page") as unknown as Node, "exchanges", 0));
    });
    expect(summary(await run(withNextPage))).toEqual({ passed: false, attempts: 1, claims: 1, failures: ["unusedExchange"] });
    expect(summary(await run(caseOf("second-page")))).toEqual({ passed: true, attempts: 1, claims: 1, failures: [] });
    expect((await run(caseOf("second-page", (replayCase) => void (replayCase.continuation = "conversationDetail:2")))).outcome).toEqual({ _tag: "error", error: "InputInvalid" });
  });

  test("passes two one-request originals with one attempt and one claim each, and fails them with their 200 replies swapped", async () => {
    const other = caseOf("signed-in", (replayCase) => {
      Object.assign(replayCase, { id: "other", binding: { subject: "you" }, expect: { result: { id: "you" } } });
      at(replayCase, "exchanges", 0).reply = { status: 200, json: { account: { id: "you", name: "Other" } } };
    });
    const signedIn = caseOf("signed-in");
    const swap = (replayCase: ReplayCase, from: ReplayCase) => caseOf("signed-in", (copy) => {
      Object.assign(copy, structuredClone(replayCase));
      at(copy, "exchanges", 0).reply = structuredClone(at(from as unknown as Node, "exchanges", 0).reply);
    });
    expect((await Promise.all([run(signedIn), run(other)])).map(summary)).toEqual([0, 1].map(() => ({ passed: true, attempts: 1, claims: 1, failures: [] })));
    expect((await Promise.all([run(swap(signedIn, other)), run(swap(other, signedIn))])).map(summary)).toEqual([0, 1].map(() => ({ passed: false, attempts: 1, claims: 1, failures: ["outcome"] })));
  });

  test("settles a probe call bound to another subject as SessionChanged after one send, and an unbound one as SignedOut before any send", async () => {
    const otherSubject = caseOf("signed-in", (replayCase) => Object.assign(replayCase, { binding: { subject: "you" }, expect: { error: "SessionChanged" } }));
    const unbound = caseOf("signed-in", (replayCase) => {
      delete replayCase["binding"];
      Object.assign(replayCase, { expect: { error: "SignedOut" }, exchanges: [] });
    });
    expect([summary(await run(otherSubject)), summary(await run(unbound))]).toEqual([
      { passed: true, attempts: 1, claims: 1, failures: [] },
      { passed: true, attempts: 0, claims: 0, failures: [] },
    ]);
  });

  test("answers three equal requests with the first reply, the second reply and a miss", async () => {
    const capThree = compiled((document) => void (at(document, "tools", "list_conversation_details", "task").cap = 3));
    const three = caseOf("two-details", (replayCase) => {
      const exchanges = at(replayCase, "exchanges") as unknown as Array<Node>;
      at(exchanges[0] as Node, "reply", "json").items = [listed, listed, listed];
      const second = structuredClone(exchanges[1] as Node);
      at(second, "reply", "json", "conversation").title = "Ada again";
      exchanges.splice(2, 1, second);
    });
    const verdict = await run(three, capThree);
    expect({ ...summary(verdict), occurrence: verdict.failures.map((failure) => (failure.kind === "extraAttempt" ? failure.occurrence : -1)) }).toEqual({ passed: false, attempts: 4, claims: 3, failures: ["extraAttempt"], occurrence: [3] });
  });

  test("fails a consumed request that is repeated, and answers two ordered equal requests with their own replies", async () => {
    const twice = (details: number) =>
      caseOf("two-details", (replayCase) => {
        const exchanges = at(replayCase, "exchanges") as unknown as Array<Node>;
        at(exchanges[0] as Node, "reply", "json").items = [listed, listed];
        const first = structuredClone(exchanges[1] as Node);
        const second = structuredClone(first);
        at(second, "reply", "json", "conversation").title = "Ada again";
        exchanges.splice(1, 2, ...[first, second].slice(0, details));
        replayCase.expect = { result: { items: [at(first, "reply", "json", "conversation"), at(second, "reply", "json", "conversation")] } };
      });
    const ordered = await run(twice(2));
    const conversation = at(caseOf("two-details") as unknown as Node, "exchanges", 1, "reply", "json", "conversation") as { readonly [name: string]: Json };
    expect({ ...summary(ordered), outcome: ordered.outcome }).toEqual({ passed: true, attempts: 3, claims: 3, failures: [], outcome: { _tag: "result", value: { items: [conversation, { ...conversation, title: "Ada again" }] } } });
    expect(summary(await run(twice(1)))).toEqual({ passed: false, attempts: 3, claims: 2, failures: ["extraAttempt"] });
  });

  test("fails a changed declared header, body and query occurrence without advancing the claim", async () => {
    const changes: ReadonlyArray<readonly [string, string, (replayCase: Node) => void]> = [
      ["header", "committed", (replayCase) => void (at(replayCase, "exchanges", 2, "request", "headers")["x-csrf-token"] = "other")],
      ["body", "committed", (replayCase) => void (at(replayCase, "exchanges", 2, "request", "body", "value").text = "hola")],
      ["absent body", "signed-in", (replayCase) => void (at(replayCase, "exchanges", 0, "request").body = { kind: "json", value: {} })],
      ["query order", "second-page", (replayCase) => void (at(replayCase, "exchanges", 0, "request").url = "http://127.0.0.1:8787/api/conversations?cursor=2&limit=2")],
      ["query duplicate", "second-page", (replayCase) => void (at(replayCase, "exchanges", 0, "request").url = "http://127.0.0.1:8787/api/conversations?limit=2&limit=2&cursor=2")],
    ];
    for (const [change, id, edit] of changes) {
      const verdict = await run(caseOf(id, edit));
      const position = id === "committed" ? 2 : 0;
      expect({ change, ...summary(verdict) }).toEqual({ change, passed: false, attempts: position + 1, claims: position, failures: ["mismatch"] });
    }
  });

  test("fails a changed element of a batch body", async () => {
    const document = JSON.parse(recipeSource.toString()) as Node;
    at(document, "operations").markRead = {
      origin: "http://127.0.0.1:8787",
      method: "POST",
      path: "/api/batch",
      input: { type: "object", properties: { conversation: { type: "string" } }, required: ["conversation"] },
      request: { body: { kind: "json", value: [{ op: "read", id: "{conversation}" }] }, slots: { conversation: { from: "input", field: "conversation" } } },
      projection: { done: "#/0/done" },
      outcomes: [{ status: 200, equal: { "#/0/id": { from: "input", field: "conversation" } }, outcome: "committed" }],
      output: { schema: { type: "object", properties: { done: { type: "boolean" } }, required: ["done"] } },
      effect: "write",
      class: "message",
      weight: 1,
      route: "api",
      batchElement: true,
    };
    at(document, "tools").mark_read = { description: "Marks a conversation read.", task: { kind: "single", operation: "markRead" } };
    const batched = Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
    const element = (id: string): ReplayCase => ({
      id: "mark",
      tool: "mark_read",
      binding: { subject: "a" },
      input: { conversation: "c1" },
      expect: { result: { done: true } },
      exchanges: [{ request: { method: "POST", url: "http://127.0.0.1:8787/api/batch", body: { kind: "json", value: [{ op: "read", id }] } }, reply: { status: 200, json: [{ done: true, id: "c1" }] } }],
    });
    expect(summary(await run(element("c1"), batched))).toEqual({ passed: true, attempts: 1, claims: 1, failures: [] });
    expect(summary(await run(element("c2"), batched))).toEqual({ passed: false, attempts: 1, claims: 0, failures: ["mismatch"] });
  });

  test("returns UpstreamChanged before any detail request when the list exceeds the detail cap", async () => {
    const verdict = await run(caseOf("two-details", (replayCase) => void (at(replayCase, "exchanges", 0, "reply", "json").items = ["c-1", "c-2", "c-3"].map((id) => ({ ...listed, id })))));
    expect({ ...summary(verdict), outcome: verdict.outcome }).toEqual({ passed: false, attempts: 1, claims: 1, failures: ["outcome", "unusedExchange", "unusedExchange"], outcome: { _tag: "error", error: "UpstreamChanged" } });
  });

  test("fails a case whose paging kind the executor does not build, with the reason and no attempt", async () => {
    const document = JSON.parse(recipeSource.toString()) as Node;
    at(document, "operations", "listConversations").paging = { kind: "pageNumber", page: "cursor", first: 1 };
    const paged = Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
    const verdict = await run(caseOf("first-page"), paged);
    expect({ ...summary(verdict), reasons: verdict.failures.map((failure) => (failure.kind === "unsupported" ? failure.reason.includes("pageNumber") : false)) }).toEqual({ passed: false, attempts: 0, claims: 0, failures: ["unsupported"], reasons: [true] });
  });

  test("refuses an invalid invocation input with InputInvalid before any request", async () => {
    const closed = compiled((document) => void (at(document, "operations", "session").input = { type: "object", additionalProperties: false }));
    const outcomes = await Promise.all([
      run(caseOf("signed-in", (replayCase) => void (replayCase.input = []))),
      run(caseOf("signed-in", (replayCase) => void (replayCase.input = 42))),
      run(caseOf("signed-in", (replayCase) => void (replayCase.input = { extra: 1 })), closed),
      run(caseOf("committed", (replayCase) => void (replayCase.input = { conversation: "c-1" }))),
    ]);
    expect(outcomes.map(observed)).toEqual([0, 1, 2, 3].map(() => ({ attempts: 0, outcome: { _tag: "error", error: "InputInvalid" } })));
    expect(summary(await run(caseOf("signed-in", (replayCase) => void (replayCase.input = { extra: 1 }))))).toEqual({ passed: true, attempts: 1, claims: 1, failures: [] });
  });

  test("validates the entries of a typed dictionary input, also beside a role with named fields", async () => {
    const dictionary = { type: "object", additionalProperties: { type: "integer" } };
    const single = compiled((document) => void (at(document, "operations", "session").input = dictionary));
    const expectedRefusal = caseOf("signed-in", (replayCase) => Object.assign(replayCase, { input: { n: "not an integer" }, expect: { error: "InputInvalid" }, exchanges: [] }));
    expect([
      observed(await run(caseOf("signed-in", (replayCase) => void (replayCase.input = { n: 1 })), single)),
      observed(await run(caseOf("signed-in", (replayCase) => void (replayCase.input = { n: "not an integer" })), single)),
    ]).toEqual([
      { attempts: 1, outcome: { _tag: "result", value: { id: "a" } } },
      { attempts: 0, outcome: { _tag: "error", error: "InputInvalid" } },
    ]);
    expect(summary(await run(expectedRefusal, single))).toEqual({ passed: true, attempts: 0, claims: 0, failures: [] });
    const beside = compiled((document) => void (at(document, "operations", "readConversation").input = dictionary));
    const pat = (n: unknown) => caseOf("pat", (replayCase) => void (replayCase.input = { with: "pat", n }));
    expect([observed(await run(pat(1), beside)), observed(await run(pat("x"), beside))]).toEqual([
      { attempts: 2, outcome: { _tag: "result", value: expectedResult("pat") } },
      { attempts: 0, outcome: { _tag: "error", error: "InputInvalid" } },
    ]);
  });

  test("refuses an empty leading path segment with InputInvalid before any claim", async () => {
    const segmented = segmentedAt("/{segment}/example.org");
    const left = await run(segmentCase("", "http://example.org/"), segmented);
    expect({ ...summary(left), outcome: left.outcome }).toEqual({ passed: false, attempts: 0, claims: 0, failures: ["outcome", "unusedExchange"], outcome: { _tag: "error", error: "InputInvalid" } });
    expect(summary(await run(segmentCase("a", "http://127.0.0.1:8787/a/example.org"), segmented))).toEqual({ passed: true, attempts: 1, claims: 1, failures: [] });
  });

  test("keeps a slot value with slashes inside its first path segment on the declared origin", async () => {
    const verdict = await run(segmentCase("/evil.example/x", "http://127.0.0.1:8787/%2Fevil.example%2Fx"), segmentedAt("/{segment}"));
    expect(summary(verdict)).toEqual({ passed: true, attempts: 1, claims: 1, failures: [] });
  });

  test("refuses a dot segment from a slot value with InputInvalid before any claim", async () => {
    const verdict = await run(segmentCase("..", "http://127.0.0.1:8787/"), segmentedAt("/{segment}"));
    expect({ ...observed(verdict), claims: verdict.claims }).toEqual({ attempts: 0, claims: 0, outcome: { _tag: "error", error: "InputInvalid" } });
  });

  test("returns OriginDenied before any claim when a compiled path still resolves off the origin", async () => {
    const segmented = segmentedAt("/{segment}");
    const operation = segmented.operations.get("segmentRead");
    if (operation === undefined) throw new Error("the test recipe lacks segmentRead");
    const offOrigin = { ...segmented, operations: new Map([...segmented.operations, ["segmentRead", { ...operation, declaration: { ...operation.declaration, path: "//{segment}" } }]]) };
    const verdict = await run(segmentCase("evil.example", "http://evil.example/"), offOrigin);
    expect({ ...observed(verdict), claims: verdict.claims }).toEqual({ attempts: 0, claims: 0, outcome: { _tag: "error", error: "OriginDenied" } });
  });

  test("returns InputInvalid for a malformed continuation and runs the following case", async () => {
    const malformed = ["listConversations:1:%", "listConversations:1:%C3%28"].map((continuation) => caseOf("second-page", (replayCase) => void (replayCase.continuation = continuation)));
    const verdicts = await Effect.runPromise(runCases(recipe, [...malformed, caseOf("second-page")]));
    expect(verdicts.map((verdict) => ({ passed: verdict.passed, ...observed(verdict) }))).toEqual([
      { passed: false, attempts: 0, outcome: { _tag: "error", error: "InputInvalid" } },
      { passed: false, attempts: 0, outcome: { _tag: "error", error: "InputInvalid" } },
      { passed: true, attempts: 1, outcome: { _tag: "result", value: expectedResult("second-page") } },
    ]);
  });

  test("returns UpstreamChanged for a cursor with an unpaired surrogate and runs the following case", async () => {
    const source = JSON.parse(casesSource.toString()) as { cases: Array<Node> };
    const firstPage = structuredClone(source.cases.find((replayCase) => replayCase["id"] === "first-page") ?? {});
    Object.assign(firstPage, { id: "surrogate", expect: { error: "UpstreamChanged" } });
    at(firstPage, "exchanges", 0).reply = { status: 200, text: '{"account":{"id":"a"},"items":[{"id":"c-1","title":"Pat and Ada"}],"next":"\\uD800"}' };
    const decoded = Result.getOrThrow(validateCases(new TextEncoder().encode(JSON.stringify({ ...source, cases: [firstPage, ...source.cases.filter((replayCase) => replayCase["id"] === "second-page")] })), recipe));
    const verdicts = await Effect.runPromise(runCases(recipe, decoded.cases));
    expect(verdicts.map((verdict) => ({ id: verdict.id, ...summary(verdict), outcome: verdict.outcome?._tag === "error" ? verdict.outcome.error : "result" }))).toEqual([
      { id: "surrogate", passed: true, attempts: 1, claims: 1, failures: [], outcome: "UpstreamChanged" },
      { id: "second-page", passed: true, attempts: 1, claims: 1, failures: [], outcome: "result" },
    ]);
  });

  test("tells an absent or null cursor from a duplicate or ill-typed one", async () => {
    const page = (reply: Node) => caseOf("first-page", (replayCase) => void (at(replayCase, "exchanges", 0).reply = { status: 200, ...reply }));
    const items = [{ id: "c-1", title: "Pat and Ada" }];
    const outcomes = await Promise.all(
      [
        page({ json: { account: { id: "a" }, items } }),
        page({ json: { account: { id: "a" }, items, next: null } }),
        page({ text: '{"account":{"id":"a"},"items":[{"id":"c-1","title":"Pat and Ada"}],"next":"p2","next":"p3"}' }),
        page({ json: { account: { id: "a" }, items, next: { page: 2 } } }),
        page({ json: { account: { id: "a" }, items, next: "p2" } }),
      ].map(async (replayCase) => (await run(replayCase)).outcome),
    );
    expect(outcomes).toEqual([
      { _tag: "result", value: { items } },
      { _tag: "result", value: { items } },
      { _tag: "error", error: "UpstreamChanged" },
      { _tag: "error", error: "UpstreamChanged" },
      { _tag: "result", value: { items, continuation: cursorAt("p2", { limit: 2 }, "a") } },
    ]);
  });

  test("fails an unused required exchange", async () => {
    const verdict = await run(caseOf("signed-in", (replayCase) => void (at(replayCase, "exchanges") as unknown as Array<unknown>).push(at(caseOf("signed-in") as unknown as Node, "exchanges", 0))));
    expect(summary(verdict)).toEqual({ passed: false, attempts: 1, claims: 1, failures: ["unusedExchange"] });
  });

  test("returns Redirected with no target and sends nothing to the destination", async () => {
    const verdict = await run(caseOf("redirected"));
    expect({ ...summary(verdict), outcome: verdict.outcome }).toEqual({ passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "Redirected" } });
  });

  test("returns UpstreamChanged before the request when the derived cookie is missing", async () => {
    const verdict = await run(caseOf("committed", (replayCase) => void delete replayCase.cookies));
    expect({ ...summary(verdict), outcome: verdict.outcome }).toEqual({ passed: false, attempts: 2, claims: 2, failures: ["outcome", "unusedExchange"], outcome: { _tag: "error", error: "UpstreamChanged" } });
  });

  test("bounds the expected and observed values of a failure", async () => {
    const long = "x".repeat(4 * boundLength);
    const verdict = await run(caseOf("signed-in", (replayCase) => void (replayCase.expect = { result: { id: long } })));
    expect(verdict.failures.map((failure) => (failure.kind === "outcome" ? [failure.expected.length, failure.observed.length] : []))).toEqual([[boundLength, JSON.stringify({ result: { id: "a" } }).length]]);
  });
});

const origin = "http://127.0.0.1:8787";
const declareMechanisms = (document: Node) => {
  const operations = at(document, "operations");
  at(document, "auth").errors = [{ status: 401, error: "SignedOut" }, { status: 429, error: "RateLimited" }];
  at(operations, "readConversation").subject = "#/account";
  at(operations, "sendMessage", "request", "headers")["x-account"] = "{subject}";
  at(operations, "sendMessage", "request", "slots").subject = { from: "binding", value: "subject" };
  at(operations, "sendMessage").outcomes = [
    { status: 201, equal: { "#/account": { from: "binding", value: "subject" }, "#/conversationId": { from: "input", field: "conversation" }, "#/token": { from: "role", role: "token", field: "token" } }, outcome: "committed" },
    { status: 202, outcome: "unknown" },
    { status: [409, 429], equal: { "#/applied": { from: "const", value: false }, "#/token": { from: "role", role: "token", field: "token" } }, outcome: "zeroEffect" },
  ];
  at(operations, "listConversations", "output", "schema", "items", "properties").title = { type: "string" };
  at(operations, "listConversations").evidence = { scope: "account", filter: [], order: "newestFirst", epoch: "#/epoch", identity: "id", covered: ["id", "title"], end: "#/end" };
  operations["listMessages"] = {
    origin,
    method: "GET",
    path: "/api/conversations/{conversation}/messages",
    input: { type: "object", properties: { conversation: { type: "string" }, unread: { type: "boolean" } }, required: ["conversation"] },
    request: { query: [{ name: "unread", value: "{unread}" }], slots: { conversation: { from: "input", field: "conversation" }, unread: { from: "input", field: "unread" } } },
    paging: { kind: "nextLink", next: "#/next", values: ["after"] },
    projection: "#/messages",
    output: { schema: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } }, required: ["id"] } } },
    effect: "read",
    class: "read",
    weight: 1,
    route: "api",
  };
  at(document, "tools").list_messages = { description: "Lists the messages of a conversation.", task: { kind: "listPaged", list: "listMessages" }, aliases: { conversationId: "conversation" } };
};
const mechanisms = compiled(declareMechanisms);
const denyAt999 = (document: Node) => void (at(document, "auth")["errors"] as Array<Node>).push({ status: 999, error: "RequestDenied" });
const exchange = (url: string, reply?: Node) => ({ request: { method: "GET" as const, url: `${origin}${url}` }, ...(reply === undefined ? {} : { reply: { status: 200, json: reply } }) });
const replayed = (replayCase: Node, compiledRecipe = mechanisms) => run(replayCase as unknown as ReplayCase, compiledRecipe);
const validatedRun = (replayCase: Node) => {
  const [validated] = Result.getOrThrow(validateCases(new TextEncoder().encode(JSON.stringify({ format: "ownmcp.cases", version: 1, cases: [replayCase] })), mechanisms)).cases;
  if (validated === undefined) throw new Error("the case file holds one case");
  return run(validated, mechanisms);
};
const calls = (verdict: CaseVerdict): ReadonlyArray<Node> => verdict.calls.map(({ outcome, write }) => ({ ...(outcome._tag === "result" ? { result: outcome.value } : { error: outcome.error }), ...(write === undefined ? {} : { write }) }));

describe("runCase for the anonymous open recipe", () => {
  const openRecipe = Result.getOrThrow(validateRecipe(readFileSync(new URL("../../fixtures/site/open/recipe.json", import.meta.url))));
  const openCases = Result.getOrThrow(validateCases(readFileSync(new URL("../../fixtures/site/open/cases.json", import.meta.url)), openRecipe)).cases;

  test("returns the stations without a binding subject, and UpstreamChanged for a 503 reply, each after one request", async () => {
    const verdicts = await Effect.runPromise(runCases(openRecipe, openCases));
    expect(verdicts.map(({ id, passed, attempts, outcome }) => ({ id, passed, attempts, outcome }))).toEqual([
      { id: "stations", passed: true, attempts: 1, outcome: { _tag: "result", value: { viewer: "public", stations: [{ id: "s-1", name: "Central" }, { id: "s-2", name: "Harbour" }] } } },
      { id: "unavailable", passed: true, attempts: 1, outcome: { _tag: "error", error: "UpstreamChanged" } },
    ]);
    expect(openCases.map(({ binding }) => binding)).toEqual([undefined, undefined]);
  });
});

describe("runCase with the format mechanisms", () => {
  const message = (reply: Node | undefined, extra: Node = {}): Node => ({
    id: "send",
    tool: "send_message",
    input: { conversation: "c1", text: "hello" },
    cookies: { csrf: '"tok"' },
    binding: { subject: "me" },
    expect: { result: { id: "m1" }, write: "committed" },
    exchanges: [
      exchange("/api/conversations/c1", { account: "me", conversation: { id: "c1", title: "Ada", messages: [] } }),
      exchange("/api/compose?conversation=c1", { account: "me", token: "t1" }),
      {
        request: { method: "POST", url: `${origin}/api/conversations/c1/messages`, headers: { "x-csrf-token": "tok", "x-account": "me" }, body: { kind: "json", value: { text: "hello", token: "t1" } } },
        ...(reply === undefined ? {} : { reply }),
      },
    ],
    ...extra,
  });
  const receipt = (account: string, token: string) => ({ messageId: "m1", account, conversationId: "c1", token });

  test("types each write outcome by its declared predicate, an absent or unproven reply as maybe committed, and a committed reply without its result as unknown to the caller", async () => {
    const replies: ReadonlyArray<Node | undefined> = [
      { status: 201, json: receipt("me", "t1") },
      { status: 202 },
      { status: 409, json: { applied: false, token: "t1" } },
      { status: 429, headers: { "retry-after": "60" }, json: { applied: false, token: "t1" } },
      { status: 429, json: { applied: false, token: "t2" } },
      { status: 429, headers: { "retry-after": "60" } },
      { status: 500 },
      { status: 201, json: receipt("you", "t1") },
      { status: 201, json: receipt("me", "t2") },
      { status: 201, json: { account: "me", conversationId: "c1", token: "t1" } },
      undefined,
    ];
    const verdicts = await Promise.all(replies.map((reply) => replayed(message(reply))));
    expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      { attempts: 3, calls: [{ result: { id: "m1" }, write: "committed" }] },
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { attempts: 3, calls: [{ error: "UpstreamChanged", write: "rejected" }] },
      { attempts: 3, calls: [{ error: "Cooldown", write: "rejected" }] },
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "committed" }] },
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
    ]);
  });

  test("gives Redirected with an unknown write for a 302, also when the recipe declares that a 302 has no effect", async () => {
    const declared = compiled((document) => {
      declareMechanisms(document);
      at(document, "operations", "sendMessage", "outcomes", 2).status = [302, 409];
    });
    const answered = async (status: number) => calls(await replayed(message({ status, headers: { location: "/landing" }, json: { applied: false, token: "t1" } }), declared));
    const undeclared = calls(await replayed(message({ status: 302, headers: { location: "/landing" } })));
    const redirected = [{ error: "Redirected", write: "maybe_committed" }];
    expect({ undeclared, declared: await answered(302), refused: await answered(409) }).toEqual({ undeclared: redirected, declared: redirected, refused: [{ error: "UpstreamChanged", write: "rejected" }] });
  });

  test("fails an independent caller expectation when a refused write reads as submitted", async () => {
    const refusal = message({ status: 409, json: { applied: false, token: "t1" } }, { expect: { error: "UpstreamChanged", write: "rejected" } });
    expect(summary(await replayed(refusal))).toEqual({ passed: true, attempts: 3, claims: 3, failures: [] });
    expect(summary(await replayed({ ...refusal, expect: { error: "UpstreamChanged", write: "committed" } }))).toEqual({ passed: false, attempts: 3, claims: 3, failures: ["outcome"] });
    expect(summary(await replayed({ ...refusal, expect: { error: "UpstreamChanged" } }))).toEqual({ passed: true, attempts: 3, claims: 3, failures: [] });
  });

  test("rejects a write answered with 999 as RequestDenied only through a declared zero-effect predicate, and leaves it unknown otherwise, with no retry", async () => {
    const recipeOf = (declared: boolean) =>
      compiled((document) => {
        declareMechanisms(document);
        if (declared) at(document, "operations", "sendMessage", "outcomes", 2).status = [409, 429, 999];
      });
    const reply = { status: 999, json: { applied: false, token: "t1" } };
    const verdicts = await Promise.all([
      run(message(reply, { expect: { error: "RequestDenied", write: "rejected" } }) as unknown as ReplayCase, recipeOf(true)),
      run(message(reply, { expect: { error: "OutcomeUnknown", write: "maybe_committed" } }) as unknown as ReplayCase, recipeOf(false)),
    ]);
    expect(verdicts.map((verdict) => ({ ...summary(verdict), calls: calls(verdict) }))).toEqual([
      { passed: true, attempts: 3, claims: 3, failures: [], calls: [{ error: "RequestDenied", write: "rejected" }] },
      { passed: true, attempts: 3, claims: 3, failures: [], calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
    ]);
  });

  test("leaves a write answered with 401 or with the mismatch status of its condition unknown, also when the recipe declares that they have no effect, and settles every other status by its predicates", async () => {
    const conditioned = compiled((document) => {
      declareMechanisms(document);
      at(document, "operations", "sendMessage").condition = { provider: "the acting account in x-account", mismatch: 403 };
      at(document, "operations", "sendMessage", "outcomes", 2).status = [401, 403, 409, 429];
    });
    const refused = (status: number) => run(message({ status, json: { applied: false, token: "t1" } }, { expect: { error: "OutcomeUnknown", write: "maybe_committed" } }) as unknown as ReplayCase, conditioned);
    const verdicts = await Promise.all([
      refused(401),
      refused(403),
      run(message({ status: 201, json: receipt("me", "t1") }, { expect: { result: { id: "m1" }, write: "committed" } }) as unknown as ReplayCase, conditioned),
      run(message({ status: 409, json: { applied: false, token: "t1" } }, { expect: { error: "UpstreamChanged", write: "rejected" } }) as unknown as ReplayCase, conditioned),
    ]);
    expect(verdicts.map((verdict) => ({ ...summary(verdict), calls: calls(verdict) }))).toEqual([
      { passed: true, attempts: 3, claims: 3, failures: [], calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { passed: true, attempts: 3, claims: 3, failures: [], calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { passed: true, attempts: 3, claims: 3, failures: [], calls: [{ result: { id: "m1" }, write: "committed" }] },
      { passed: true, attempts: 3, claims: 3, failures: [], calls: [{ error: "UpstreamChanged", write: "rejected" }] },
    ]);
  });

  test("keeps a write not sent when the call is refused before the mutation", async () => {
    const unsent = await Promise.all([
      replayed(message(undefined, { cookies: {} })),
      replayed(message(undefined, { binding: {} })),
      replayed(message(undefined, { input: { conversation: "c1" } })),
    ]);
    expect(unsent.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      { attempts: 2, calls: [{ error: "UpstreamChanged", write: "not_sent" }] },
      { attempts: 0, calls: [{ error: "SignedOut", write: "not_sent" }] },
      { attempts: 0, calls: [{ error: "InputInvalid", write: "not_sent" }] },
    ]);
  });

  test("checks that the live read returns the conversation the write targets before the token or the write", async () => {
    const elsewhere = caseOf("committed", (replayCase) => void (at(replayCase, "exchanges", 0, "reply", "json", "conversation").id = "c-2"));
    const verdict = await run(elsewhere);
    expect({ attempts: verdict.attempts, calls: calls(verdict) }).toEqual({ attempts: 1, calls: [{ error: "UpstreamChanged", write: "not_sent" }] });
  });

  test("returns a read only for the binding subject named in the reply", async () => {
    const read = (account: string, binding: Node = { subject: "me" }): Node => ({
      id: "read",
      tool: "read_conversation",
      input: { with: "ada" },
      binding,
      expect: { result: { id: "c1", title: "Ada", messages: [] } },
      exchanges: [
        { request: { method: "POST", url: `${origin}/api/conversations/search`, body: { kind: "json", value: { with: "ada" } } }, reply: { status: 200, json: { account: "me", match: { id: "c1" } } } },
        exchange("/api/conversations/c1", { account, conversation: { id: "c1", title: "Ada", messages: [] } }),
      ],
    });
    const verdicts = await Promise.all([replayed(read("me")), replayed(read("you")), replayed(read("me", {}))]);
    expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      { attempts: 2, calls: [{ result: { id: "c1", title: "Ada", messages: [] } }] },
      { attempts: 2, calls: [{ error: "SessionChanged" }] },
      { attempts: 0, calls: [{ error: "SignedOut" }] },
    ]);
  });

  test("returns SignedOut for a read that names the account nowhere when the case holds no binding subject, after an invalid input is InputInvalid", async () => {
    const unnamed = compiled((document) => void delete at(document, "operations", "getConversation").subject);
    const verdicts = await Promise.all([undefined, { id: "" }].map((input) => run(caseOf("found", (replayCase) => void Object.assign(replayCase, { binding: {} }, input === undefined ? {} : { input })), unnamed)));
    expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      { attempts: 0, calls: [{ error: "SignedOut" }] },
      { attempts: 0, calls: [{ error: "InputInvalid" }] },
    ]);
  });

  test("gives NetworkUnavailable for an absent reply to a read, and to a read before a write, which stays unsent", async () => {
    const read = await run(caseOf("signed-in", (replayCase) => void delete at(replayCase, "exchanges", 0).reply));
    const live = await run(caseOf("committed", (replayCase) => void delete at(replayCase, "exchanges", 0).reply));
    const token = await run(caseOf("committed", (replayCase) => void delete at(replayCase, "exchanges", 1).reply));
    expect([read, live, token].map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      { attempts: 1, calls: [{ error: "NetworkUnavailable" }] },
      { attempts: 1, calls: [{ error: "NetworkUnavailable", write: "not_sent" }] },
      { attempts: 2, calls: [{ error: "NetworkUnavailable", write: "not_sent" }] },
    ]);
  });

  test("returns the declared fields of each row of a page, and UpstreamChanged for a row without a required one", async () => {
    const listed = compiled((document) => {
      declareMechanisms(document);
      at(document, "operations", "listMessages", "output", "schema", "items", "properties").authors = { type: "array", items: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } };
      at(document, "operations", "listMessages").projection = { each: "#/messages", fields: { id: "#/id", text: "#/body/text", authors: { each: "#/authors", fields: { name: "#/profile/name" } } } };
    });
    const page = (messages: ReadonlyArray<Node>, expected: Node): Node => ({ id: "messages", tool: "list_messages", binding: { subject: "me" }, input: { conversation: "c1" }, expect: expected, exchanges: [exchange("/api/conversations/c1/messages", { messages })] });
    const verdicts = [
      await replayed(page([{ id: "m1", body: { text: "a", draft: "b" }, authors: [{ profile: { name: "Ada" }, phone: "2" }], phone: "1" }, { id: "m2" }], { result: { items: [{ id: "m1", text: "a", authors: [{ name: "Ada" }] }, { id: "m2" }] } }), listed),
      await replayed(page([{ id: "m1" }, { body: { text: "a" } }], { error: "UpstreamChanged" }), listed),
    ];
    expect(verdicts.map(summary)).toEqual([
      { passed: true, attempts: 1, claims: 1, failures: [] },
      { passed: true, attempts: 1, claims: 1, failures: [] },
    ]);
  });

  describe("a next link", () => {
    const bound = (values: ReadonlyArray<Node>, input: Node = { conversation: "c1" }, generation = 0) => continuationOf("listMessages", JSON.stringify({ account: "", device: "", generation, input, values }));
    const first = (next: string | undefined, input: Node = { conversation: "c1" }, extra: Node = {}): Node => ({
      id: "messages",
      tool: "list_messages",
      binding: { subject: "me" },
      input,
      expect: { result: {} },
      exchanges: [exchange(`/api/conversations/c1/messages${"unread" in input ? "?unread=true" : ""}`, { messages: [{ id: "m1", text: "a" }], ...(next === undefined ? {} : { next }) })],
      ...extra,
    });

    test("rebuilds a relative link with an encoded plus once, on the following call", async () => {
      const continuation = bound([{ name: "after", value: "a+b" }]);
      const verdict = await replayed(
        first("messages?after=a%2Bb", { conversationId: "c1" }, {
          expect: { result: { items: [{ id: "m1", text: "a" }], continuation } },
          then: [{ follow: true, expect: { result: { items: [{ id: "m2", text: "b" }] } } }],
          exchanges: [exchange("/api/conversations/c1/messages", { messages: [{ id: "m1", text: "a" }], next: "messages?after=a%2Bb" }), exchange("/api/conversations/c1/messages?after=a%2Bb", { messages: [{ id: "m2", text: "b" }] })],
        }),
      );
      expect({ ...summary(verdict), calls: verdict.calls.length }).toEqual({ passed: true, attempts: 2, claims: 2, failures: [], calls: 2 });
    });

    test("refuses a changed fixed filter, an undeclared argument and another operation with UpstreamChanged, and another authority with OriginDenied", async () => {
      const unread = { conversation: "c1", unread: true };
      const links: ReadonlyArray<readonly [string, Node]> = [
        ["messages?unread=false&after=x", unread],
        ["messages?after=x", unread],
        ["messages?after=x&debug=1", { conversation: "c1" }],
        ["messages?after=x&after=y", { conversation: "c1" }],
        ["/api/conversations?after=x", { conversation: "c1" }],
        ["https://evil.example/api/conversations/c1/messages?after=x", { conversation: "c1" }],
        ["//127.0.0.1:8788/api/conversations/c1/messages?after=x", { conversation: "c1" }],
      ];
      const verdicts = await Promise.all(links.map(([link, input]) => replayed(first(link, input))));
      expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
        ...[0, 1, 2, 3, 4].map(() => ({ attempts: 1, calls: [{ error: "UpstreamChanged" }] })),
        ...[0, 1].map(() => ({ attempts: 1, calls: [{ error: "OriginDenied" }] })),
      ]);
    });

    test("returns Redirected for a redirected page and sends nothing for a stale generation, a changed input or an invalid cursor", async () => {
      const continued = (extra: Node, reply?: Node): Node => ({
        id: "continued",
        tool: "list_messages",
        binding: { subject: "me" },
        input: { conversation: "c1" },
        continuation: bound([{ name: "after", value: "x" }]),
        expect: { result: {} },
        exchanges: reply === undefined ? [] : [{ request: { method: "GET", url: `${origin}/api/conversations/c1/messages?after=x` }, reply }],
        ...extra,
      });
      const verdicts = await Promise.all([
        replayed(continued({}, { status: 302, headers: { location: "https://login.example/" } })),
        replayed(continued({ binding: { subject: "me", generation: 1 } })),
        replayed(continued({ binding: { subject: "me", account: "b" } })),
        replayed(continued({ input: { conversation: "c2" } })),
        replayed(continued({ continuation: "listMessages:1:%7Bbad" })),
        replayed(continued({ continuation: bound([{ name: "after", value: "x" }]).replace("listMessages", "listConversations") })),
      ]);
      expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
        { attempts: 1, calls: [{ error: "Redirected" }] },
        { attempts: 0, calls: [{ error: "CursorExpired" }] },
        { attempts: 0, calls: [{ error: "CursorExpired" }] },
        { attempts: 0, calls: [{ error: "InputInvalid" }] },
        { attempts: 0, calls: [{ error: "InputInvalid" }] },
        { attempts: 0, calls: [{ error: "InputInvalid" }] },
      ]);
    });

    test("returns an empty page with its continuation, so an empty page alone ends no traversal", async () => {
      const verdict = await replayed({ ...first(undefined), exchanges: [exchange("/api/conversations/c1/messages", { messages: [], next: "messages?after=y" })] });
      expect(calls(verdict)).toEqual([{ result: { items: [], continuation: bound([{ name: "after", value: "y" }]) } }]);
    });

    test("refuses an alias given beside its field", async () => {
      const verdict = await replayed(first(undefined, { conversationId: "c1", conversation: "c1" }));
      expect({ attempts: verdict.attempts, calls: calls(verdict) }).toEqual({ attempts: 0, calls: [{ error: "InputInvalid" }] });
    });
  });

  describe("read evidence", () => {
    const page = (cursor: string | undefined, json: Node) => exchange(`/api/conversations${cursor === undefined ? "" : `?cursor=${cursor}`}`, { account: { id: "me" }, ...json });
    const listing = (pages: ReadonlyArray<Node>, extra: Node = {}): Node => ({
      id: "listing",
      tool: "list_conversations",
      input: {},
      binding: { subject: "me" },
      expect: { result: {} },
      then: pages.slice(1).map(() => ({ follow: true, expect: { result: {} } })),
      exchanges: pages.map((json, index) => page(index === 0 ? undefined : `p${index + 1}`, json)),
      ...extra,
    });
    const coverageOf = async (replayCase: Node) => (await replayed(replayCase)).coverage;
    const rows = (...ids: ReadonlyArray<string>) => ids.map((id) => ({ id, title: id }));
    const certified = (identities: ReadonlyArray<string>) => [{ operation: "listConversations", scope: "account" as const, filter: {}, order: "newestFirst", account: "", generation: 0, identities }];

    test("certifies the coverage of a full sequence that ends with the end mark, over ordered calls", async () => {
      const full = listing([
        { items: rows("c1", "c2"), next: "p2", epoch: 7 },
        { items: rows("c3"), epoch: 7, end: true },
      ]);
      const verdict = await replayed(full);
      expect({ attempts: verdict.attempts, claims: verdict.claims, coverage: verdict.coverage }).toEqual({ attempts: 2, claims: 2, coverage: certified(["c1", "c2", "c3"]) });
      expect(await coverageOf(listing([{ items: rows("c1"), epoch: 7, end: true }]))).toEqual(certified(["c1"]));
      expect(summary(await replayed({ ...full, coverage: certified(["c1", "c2", "c3"]) }))).toMatchObject({ failures: ["outcome", "outcome"] });
      expect(summary(await replayed({ ...full, coverage: [] }))).toMatchObject({ failures: ["outcome", "outcome", "outcome"] });
    });

    test("a reissued cursor carries only the evidence from its latest page", async () => {
      const continuation = cursorAt("p2", {});
      const replay = async (end: boolean, cursor = "p2") => {
        const first = rows("c1");
        const middle = rows("c2");
        const last = rows("c3");
        const verdict = await replayed({
          id: "reissued",
          tool: "list_conversations",
          binding: { subject: "me" },
          input: {},
          expect: { result: { items: first, continuation } },
          then: [
            { continuation: cursorAt(cursor, {}), expect: { result: { items: middle, continuation } } },
            { follow: true, expect: { result: { items: last } } },
          ],
          exchanges: [
            page(undefined, { items: first, next: "p2", epoch: 7 }),
            page(cursor, { items: middle, next: "p2", epoch: 7, end }),
            page("p2", { items: last, epoch: 7, end: true }),
          ],
        });
        expect(summary(verdict)).toEqual({ passed: true, attempts: 3, claims: 3, failures: [] });
        return verdict.coverage;
      };
      expect(await replay(false)).toEqual(certified(["c1", "c2", "c3"]));
      expect([await replay(true), await replay(false, "unknown")]).toEqual([[], []]);
    });

    test("withholds coverage when a later page repeats an object identity in another key order", async () => {
      const composite = compiled((document) => {
        at(document, "operations").listConversations = structuredClone(mechanisms.document.operations["listConversations"]);
        const composite = { type: "object", additionalProperties: { type: "string" } };
        at(document, "entities").project = { schema: { type: "object", properties: { id: composite }, required: ["id"] }, key: "id", class: "cache", maxAge: 0 };
        at(document, "operations", "listConversations", "output").entity = "project";
        at(document, "operations", "listConversations", "output", "schema", "items", "properties").id = composite;
      });
      const first = { project: "a", item: "1" };
      const reordered = { item: "1", project: "a" };
      const coverage = async (left: typeof first, right: typeof first) => {
        const pages = listing([
          { items: [{ id: left, title: "First" }], next: "p2", epoch: 7 },
          { items: [{ id: right, title: "Second" }], end: true, epoch: 7 },
        ]);
        return (await replayed(pages, composite)).coverage;
      };
      expect(await coverage(first, reordered)).toEqual([]);
      expect(await coverage(reordered, first)).toEqual([]);
      const distinct = { item: "2", project: "a" };
      expect(await coverage(first, distinct)).toMatchObject([{ identities: [first, distinct] }]);
    });

    test("certifies nothing for an end page alone, a repeated identity, a changed or missing epoch, a short page or a row without its covered field", async () => {
      const cases = [
        { ...listing([{ items: rows("c3"), epoch: 7, end: true }]), continuation: cursorAt("p2", {}), exchanges: [page("p2", { items: rows("c3"), epoch: 7, end: true })] },
        listing([{ items: rows("c1", "c2"), next: "p2", epoch: 7 }, { items: rows("c2"), epoch: 7, end: true }]),
        listing([{ items: rows("c1", "c2"), next: "p2", epoch: 7 }, { items: rows("c3"), epoch: 8, end: true }]),
        listing([{ items: rows("c1", "c2"), next: "p2", epoch: 7 }, { items: rows("c3"), epoch: 7 }]),
        listing([{ items: [...rows("c1"), { id: "c2" }], epoch: 7, end: true }]),
        listing([{ items: rows("c1"), next: "p2" }, { items: rows("c2"), end: true }]),
        listing([{ items: rows("c1"), next: "p2", epoch: 7 }, { items: rows("c2"), end: true }]),
        listing([{ items: rows("c1"), end: true }]),
      ];
      expect(await Promise.all(cases.map(coverageOf))).toEqual([[], [], [], [], [], [], [], []]);
    });

    test("follows only a continuation that the previous call returned", async () => {
      const verdict = await replayed(listing([{ items: rows("c1"), epoch: 7, end: true }], { then: [{ follow: true, expect: { error: "InputInvalid" } }] }));
      expect({ attempts: verdict.attempts, calls: calls(verdict).map((call) => ("error" in call ? call.error : "result")) }).toEqual({ attempts: 1, calls: ["result", "InputInvalid"] });
    });
  });

  test("settles a write unknown unless exactly one outcome matches, also when the write declares no outcomes", async () => {
    const without = compiled((document) => {
      at(document, "operations", "sendMessage", "request", "headers")["x-account"] = "{subject}";
      at(document, "operations", "sendMessage", "request", "slots").subject = { from: "binding", value: "subject" };
      delete at(document, "operations", "sendMessage").outcomes;
    });
    const conflicting = compiled((document) => {
      at(document, "operations", "sendMessage", "request", "headers")["x-account"] = "{subject}";
      at(document, "operations", "sendMessage", "request", "slots").subject = { from: "binding", value: "subject" };
      at(document, "operations", "sendMessage").outcomes = [
        { status: 201, equal: { "#/account": { from: "binding", value: "subject" }, "#/token": { from: "role", role: "token", field: "token" } }, outcome: "committed" },
        { status: 201, equal: { "#/token": { from: "role", role: "token", field: "token" } }, outcome: "zeroEffect" },
      ];
    });
    const send = (reply: Node, compiledRecipe: CompiledRecipe) => run(message(reply) as unknown as ReplayCase, compiledRecipe);
    const verdicts = await Promise.all([send({ status: 202, json: { id: "queued" } }, without), send({ status: 200, json: { id: "m1" } }, without), send({ status: 201, json: receipt("me", "t1") }, conflicting), send({ status: 201, json: receipt("you", "t1") }, conflicting)]);
    expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { attempts: 3, calls: [{ error: "OutcomeUnknown", write: "maybe_committed" }] },
      { attempts: 3, calls: [{ error: "UpstreamChanged", write: "rejected" }] },
    ]);
  });

  test("fails a case whose repeat a zeroEffect outcome rejects, and a case with a repeat on a read or on a rejected write, and passes a repeat with the mismatch status", async () => {
    const repeated = (exchange: number, repeat: Node) => (replayCase: Node) => {
      at(replayCase, "exchanges", exchange).repeat = repeat;
    };
    const used = { status: 409, json: { error: "token-used", token: "t-1" } };
    const conflicting = compiled((document) => {
      at(document, "operations", "sendMessage", "condition").mismatch = 409;
    });
    const seen = {
      used: await run(caseOf("committed")),
      zeroEffect: await run(caseOf("committed", repeated(2, { status: 409, json: { error: "token", applied: false, token: "t-1" } }))),
      mismatch: await run(caseOf("committed"), conflicting),
      read: await run(caseOf("committed", repeated(0, used))),
      rejected: await run(caseOf("refusal", repeated(2, used))),
    };
    const failed = { passed: false, failures: ["outcome" as const] };
    expect(Object.fromEntries(Object.entries(seen).map(([name, verdict]) => [name, { passed: verdict.passed, failures: summary(verdict).failures, repeated: verdict.repeated }]))).toEqual({
      used: { passed: true, failures: [], repeated: ["sendMessage"] },
      zeroEffect: { ...failed, repeated: ["sendMessage"] },
      mismatch: { passed: true, failures: [], repeated: ["sendMessage"] },
      read: { ...failed, repeated: ["sendMessage"] },
      rejected: { ...failed, repeated: [] },
    });
  });

  test("decides the repeat of a write that declares no outcomes and of a write whose reply is lost", async () => {
    const without = (mismatch: number) =>
      compiled((document) => {
        const operation = at(document, "operations", "sendMessage");
        delete operation.outcomes;
        at(operation, "condition").mismatch = mismatch;
      });
    const unknown = caseOf("committed", (replayCase) => {
      replayCase.expect = { error: "OutcomeUnknown", write: "maybe_committed" };
    });
    const lost = caseOf("absent-reply", (replayCase) => {
      at(replayCase, "exchanges", 2).repeat = { status: 409, json: { error: "token-used", token: "t-1" } };
    });
    const verdicts = [await run(unknown, without(412)), await run(unknown, without(409)), await run(lost)];
    expect(verdicts.map(({ passed, repeated }) => ({ passed, repeated }))).toEqual([
      { passed: true, repeated: ["sendMessage"] },
      { passed: true, repeated: ["sendMessage"] },
      { passed: true, repeated: ["sendMessage"] },
    ]);
  });

  describe.each([
    ["with a token", false, "sendMessage"],
    ["in the task single", true, "sendDirect"],
  ] as const)("a committed repeat of a write %s", (_, single, id) => {
    const direct = compiled((document) => {
      const sending = structuredClone(at(document, "operations", "sendMessage"));
      at(sending, "request", "body").value = { text: "{text}" };
      delete at(sending, "request", "slots").token;
      sending.outcomes = [{ status: 201, equal: { "#/conversationId": { from: "input", field: "conversation" } }, outcome: "committed" }];
      at(document, "operations").sendDirect = sending;
      at(document, "tools").send_direct = { description: "Sends a message in one request.", task: { kind: "single", operation: "sendDirect" } };
    });
    const replied = (messageId: string | null, storedAt = "10:00") => ({ status: 201, json: { ...receipt("a", "t-1"), conversationId: "c-1", messageId, storedAt } });
    const first = replied("c-1-m4");
    const repeatedWith = async (repeat: Node, lost = false) => {
      const replayCase = caseOf("committed", (copy) => {
        const writing = at(copy, "exchanges", 2);
        Object.assign(writing, { reply: first, repeat });
        if (lost) {
          delete writing.reply;
          copy.expect = { error: "OutcomeUnknown", write: "maybe_committed" };
        }
        if (!single) return;
        at(writing, "request", "body").value = { text: "hello" };
        Object.assign(copy, { tool: "send_direct", exchanges: [writing] });
      });
      const { passed, repeated } = await run(replayCase, direct);
      return { passed, repeated };
    };

    test("passes with the result of the first reply, also when a field outside the projection differs", async () => {
      expect({ same: await repeatedWith(first), later: await repeatedWith(replied("c-1-m4", "10:01")) }).toEqual({ same: { passed: true, repeated: [id] }, later: { passed: true, repeated: [id] } });
    });

    test("fails with the id of a second message, without a readable result, and when no first reply is recorded", async () => {
      const failed = { passed: false, repeated: [id] };
      expect({ second: await repeatedWith(replied("c-1-m5")), unreadable: await repeatedWith(replied(null)), lost: await repeatedWith(first, true) }).toEqual({ second: failed, unreadable: failed, lost: failed });
    });
  });

  test("binds a cursor continuation to account, device, generation and input, and sends nothing for a stale or changed one", async () => {
    const continued = (continuation: string, extra: Node = {}, url = "/api/conversations?limit=2&cursor=p2"): Node => ({
      id: "continued",
      tool: "list_conversations",
      input: { limit: 2 },
      continuation,
      binding: { subject: "me" },
      expect: { result: {} },
      exchanges: [exchange(url, { account: { id: "me" }, items: [{ id: "c3", title: "c3" }], end: true })],
      ...extra,
    });
    const verdicts = await Promise.all([
      replayed(continued(cursorAt("p2"))),
      replayed(continued(cursorAt("p2"), { binding: { subject: "me", generation: 1 } })),
      replayed(continued(cursorAt("p2"), { binding: { subject: "me", device: "d2" } })),
      replayed(continued(cursorAt("p2"), { input: { limit: 3 } }, "/api/conversations?limit=3&cursor=p2")),
      replayed(continued("listConversations:p2")),
      replayed(continued(continuationOf("listConversations", JSON.stringify({ account: "", device: "", generation: 0, input: { limit: 2 }, values: [{ name: "cursor", value: "p2" }] })))),
    ]);
    expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      { attempts: 1, calls: [{ result: { items: [{ id: "c3", title: "c3" }] } }] },
      { attempts: 0, calls: [{ error: "CursorExpired" }] },
      { attempts: 0, calls: [{ error: "CursorExpired" }] },
      { attempts: 0, calls: [{ error: "InputInvalid" }] },
      { attempts: 0, calls: [{ error: "InputInvalid" }] },
      { attempts: 0, calls: [{ error: "InputInvalid" }] },
    ]);
  });

  test("sends nothing for a supplied next-link continuation whose values are undeclared, repeated, empty or a fixed argument", async () => {
    const supplied = (values: ReadonlyArray<Node>, query: string, input: Node = { conversation: "c1" }): Node => ({
      id: "supplied",
      tool: "list_messages",
      binding: { subject: "me" },
      input,
      continuation: continuationOf("listMessages", JSON.stringify({ account: "", device: "", generation: 0, input, values })),
      expect: { result: {} },
      exchanges: [exchange(`/api/conversations/c1/messages?${query}`, { messages: [{ id: "m2" }] })],
    });
    const verdicts = await Promise.all([
      replayed(supplied([{ name: "after", value: "x" }, { name: "debug", value: "1" }], "after=x&debug=1")),
      replayed(supplied([{ name: "after", value: "x" }, { name: "after", value: "y" }], "after=x&after=y")),
      replayed(supplied([], "")),
      replayed(supplied([{ name: "after", value: "x" }, { name: "unread", value: "false" }], "unread=true&after=x&unread=false", { conversation: "c1", unread: true })),
      replayed(supplied([{ name: "after", value: "x" }], "after=x")),
    ]);
    expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      ...[0, 1, 2, 3].map(() => ({ attempts: 0, calls: [{ error: "InputInvalid" }] })),
      { attempts: 1, calls: [{ result: { items: [{ id: "m2" }] } }] },
    ]);
  });

  test("takes a next-link continuation only with each declared name once, also against a declaration that repeats a name", async () => {
    const declaring = (values: readonly [string, ...string[]]): CompiledRecipe => {
      const operation = mechanisms.operations.get("listMessages");
      if (operation?.declaration.paging?.kind !== "nextLink") throw new Error("listMessages pages by next link");
      return { ...mechanisms, operations: new Map<string, CompiledOperation>([...mechanisms.operations, ["listMessages", { ...operation, declaration: { ...operation.declaration, paging: { ...operation.declaration.paging, values } } }]]) };
    };
    const twoNames = compiled((document) => {
      declareMechanisms(document);
      at(document, "operations", "listMessages", "paging").values = ["after", "before"];
    });
    const supplied = (values: ReadonlyArray<Node>, query: string): ReplayCase =>
      ({
        id: "supplied",
        tool: "list_messages",
        binding: { subject: "me" },
        input: { conversation: "c1", unread: true },
        continuation: continuationOf("listMessages", JSON.stringify({ account: "", device: "", generation: 0, input: { conversation: "c1", unread: true }, values })),
        expect: { result: {} },
        exchanges: [exchange(`/api/conversations/c1/messages?unread=true&${query}`, { messages: [{ id: "m2" }] })],
      }) as unknown as ReplayCase;
    const verdicts = await Promise.all([
      run(supplied([{ name: "after", value: "x" }, { name: "unread", value: "false" }], "after=x&unread=false"), declaring(["after", "after"])),
      run(supplied([{ name: "after", value: "x" }, { name: "after", value: "y" }], "after=x&after=y"), twoNames),
      run(supplied([{ name: "after", value: "x" }, { name: "before", value: "y" }], "after=x&before=y"), twoNames),
    ]);
    expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      { attempts: 0, calls: [{ error: "InputInvalid" }] },
      { attempts: 0, calls: [{ error: "InputInvalid" }] },
      { attempts: 1, calls: [{ result: { items: [{ id: "m2" }] } }] },
    ]);
  });

  test("decodes a supplied continuation strictly, so a repeated member, an escaped lone surrogate, a negative generation or the old raw form sends nothing and paging restarts", async () => {
    const envelope = (members: string) => continuationOf("listConversations", `{"account":"","device":"","input":{"limit":2},${members}}`);
    const checked = (continuation: string) =>
      validatedRun({
        id: "supplied",
        tool: "list_conversations", binding: { subject: "me" },
        input: { limit: 2 },
        continuation,
        expect: { error: "InputInvalid" },
        then: [{ expect: { result: { items: [{ id: "c1", title: "c1" }] } } }],
        exchanges: [exchange("/api/conversations?limit=2", { account: { id: "me" }, items: [{ id: "c1", title: "c1" }], end: true })],
      });
    const verdicts = await Promise.all([
      checked(envelope(`"generation":0,"cursor":"p9","cursor":"p2"`)),
      checked(envelope(`"generation":0,"cursor":"p2\\uD800"`)),
      checked(envelope(`"generation":-1,"cursor":"p2"`)),
      checked("listConversations:p2"),
    ]);
    expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual(
      [0, 1, 2, 3].map(() => ({ attempts: 1, calls: [{ error: "InputInvalid" }, { result: { items: [{ id: "c1", title: "c1" }] } }] })),
    );
  });

  test("refuses an old raw continuation whose provider cursor reads like an envelope, and takes the new form for the same position", async () => {
    const position = JSON.stringify({ account: "", device: "", generation: 0, input: { limit: 2 }, cursor: "p2" });
    const supplied = (continuation: string): Node => ({
      id: "supplied",
      tool: "list_conversations", binding: { subject: "me" },
      input: { limit: 2 },
      continuation,
      expect: { result: {} },
      exchanges: [exchange("/api/conversations?limit=2&cursor=p2", { account: { id: "me" }, items: [{ id: "c3", title: "c3" }], end: true })],
    });
    const verdicts = await Promise.all([validatedRun(supplied(`listConversations:${encodeURIComponent(position)}`)), validatedRun(supplied(continuationOf("listConversations", position)))]);
    expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      { attempts: 0, calls: [{ error: "InputInvalid" }] },
      { attempts: 1, calls: [{ result: { items: [{ id: "c3", title: "c3" }] } }] },
    ]);
  });

  test("issues no continuation its own reader refuses, so a provider cursor or link value with a noncharacter ends UpstreamChanged on the first page", async () => {
    const listed = (text: string): Node => ({ id: "listed", tool: "list_conversations", binding: { subject: "me" }, input: { limit: 2 }, expect: { result: {} }, exchanges: [{ ...exchange("/api/conversations?limit=2"), reply: { status: 200, text } }] });
    const idOnly = compiled((document) => {
      declareMechanisms(document);
      at(document, "operations", "listConversations", "output", "schema", "items").required = ["id"];
    });
    const listedRun = (text: string) => {
      const [validated] = Result.getOrThrow(validateCases(new TextEncoder().encode(JSON.stringify({ format: "ownmcp.cases", version: 1, cases: [listed(text)] })), idOnly)).cases;
      if (validated === undefined) throw new Error("the case file holds one case");
      return run(validated, idOnly);
    };
    const messages = (next: string): Node => ({ id: "messages", tool: "list_messages", binding: { subject: "me" }, input: { conversation: "c1" }, expect: { result: {} }, exchanges: [exchange("/api/conversations/c1/messages", { messages: [{ id: "m1" }], next })] });
    const verdicts = await Promise.all([
      listedRun('{"account":{"id":"me"},"items":[{"id":"c1"}],"next":"p2\\uFDD0"}'),
      validatedRun(messages("messages?after=x%EF%B7%90")),
      listedRun('{"account":{"id":"me"},"items":[{"id":"c1"}],"next":"p2"}'),
      validatedRun(messages("messages?after=x")),
    ]);
    expect(verdicts.map((verdict) => ({ attempts: verdict.attempts, calls: calls(verdict) }))).toEqual([
      { attempts: 1, calls: [{ error: "UpstreamChanged" }] },
      { attempts: 1, calls: [{ error: "UpstreamChanged" }] },
      { attempts: 1, calls: [{ result: { items: [{ id: "c1" }], continuation: cursorAt("p2") } }] },
      { attempts: 1, calls: [{ result: { items: [{ id: "m1" }], continuation: continuationOf("listMessages", JSON.stringify({ account: "", device: "", generation: 0, input: { conversation: "c1" }, values: [{ name: "after", value: "x" }] })) } }] },
    ]);
  });
});

describe("a denial and a checkpoint by the site", () => {
  const replying = (id: string, reply: Node, outcome: Node) =>
    caseOf(id, (replayCase) => {
      at(replayCase, "exchanges", 0).reply = reply;
      replayCase.expect = outcome;
    });
  const verdictsOf = (verdicts: ReadonlyArray<CaseVerdict>) => verdicts.map((verdict) => ({ ...summary(verdict), outcome: verdict.outcome }));

  test("settles a read answered with 999 as RequestDenied, named in auth.errors or not, with no retry", async () => {
    const denying = compiled(denyAt999);
    const verdicts = await Promise.all([
      run(replying("signed-in", { status: 999 }, { error: "RequestDenied" }), denying),
      run(replying("first-page", { status: 999, text: "" }, { error: "RequestDenied" }), denying),
      run(replying("signed-in", { status: 999 }, { error: "RequestDenied" })),
    ]);
    expect(verdictsOf(verdicts)).toEqual([
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "RequestDenied" } },
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "RequestDenied" } },
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "RequestDenied" } },
    ]);
  });

  const guarded = compiled((document) => void (at(document, "auth").checkpoint = [{ text: "/checkpoint/challenge" }, { selector: "#/challenge/id" }, { location: "/checkpoint/" }]));
  const page = '<form action="/checkpoint/challenge">';

  test("settles a probe reply that matches a checkpoint marker as AccountCheckpoint, never SignedOut, with no retry", async () => {
    const verdicts = await Promise.all([
      run(replying("signed-in", { status: 200, text: page }, { error: "AccountCheckpoint" }), guarded),
      run(replying("signed-in", { status: 401, text: page }, { error: "AccountCheckpoint" }), guarded),
      run(replying("signed-in", { status: 200, json: { challenge: { id: "c" } } }, { error: "AccountCheckpoint" }), guarded),
      run({ ...replying("signed-in", { status: 200, json: { account: { id: "me", name: "Fixture" } } }, { result: { id: "me" } }), binding: { subject: "me" } }, guarded),
      run(replying("signed-in", { status: 401, text: "<form>" }, { error: "SignedOut" }), guarded),
    ]);
    expect(verdictsOf(verdicts)).toEqual([
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "AccountCheckpoint" } },
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "AccountCheckpoint" } },
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "AccountCheckpoint" } },
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "result", value: { id: "me" } } },
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "SignedOut" } },
    ]);
  });

  test("distinguishes an absent probe body from a recorded null for text and selector markers", async () => {
    for (const marker of [{ text: "null" }, { selector: "#" }]) {
      const recipe = compiled((document) => {
        denyAt999(document);
        at(document, "auth").checkpoint = [marker];
      });
      const verdicts = await Promise.all([
        run(replying("signed-out", { status: 401 }, { error: "SignedOut" }), recipe),
        run(replying("signed-out", { status: 999 }, { error: "RequestDenied" }), recipe),
        run(replying("signed-out", { status: 401, json: null }, { error: "AccountCheckpoint" }), recipe),
        run(replying("signed-out", { status: 401, text: "null" }, { error: "AccountCheckpoint" }), recipe),
      ]);
      expect(verdicts.map(summary)).toEqual(verdicts.map(() => ({ passed: true, attempts: 1, claims: 1, failures: [] })));
    }
  });

  test("resolves a relative probe redirect against the request path before matching a location", async () => {
    const probedAt = (markers: ReadonlyArray<Node>) =>
      compiled((document) => {
        at(document, "auth").checkpoint = markers;
        at(document, "operations", "session").path = "/api/session";
      });
    const nestedCase = (outcome: Node) =>
      caseOf("signed-in", (replayCase) => {
        at(replayCase, "exchanges", 0).request = { method: "GET", url: "http://127.0.0.1:8787/api/session" };
        at(replayCase, "exchanges", 0).reply = { status: 302, redirect: "checkpoint/challenge" };
        replayCase.expect = outcome;
      });
    const verdicts = await Promise.all([
      run(nestedCase({ error: "Redirected" }), probedAt([{ location: "/checkpoint/" }])),
      run(nestedCase({ error: "AccountCheckpoint" }), probedAt([{ location: "/api/checkpoint/" }])),
    ]);
    expect(verdicts.map(summary)).toEqual(verdicts.map(() => ({ passed: true, attempts: 1, claims: 1, failures: [] })));
  });

  test("settles a probe redirect to a declared location as AccountCheckpoint, with no retry and no trace of the target", async () => {
    const verdicts = await Promise.all([
      run(replying("signed-in", { status: 302, redirect: "/checkpoint/challenge/token-7" }, { error: "AccountCheckpoint" }), guarded),
      run(replying("signed-in", { status: 303, redirect: "http://127.0.0.1:8787/checkpoint/lg/token-7" }, { error: "AccountCheckpoint" }), guarded),
    ]);
    expect({ verdicts: verdictsOf(verdicts), traced: JSON.stringify(verdicts).includes("token-7") }).toEqual({
      verdicts: [
        { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "AccountCheckpoint" } },
        { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "AccountCheckpoint" } },
      ],
      traced: false,
    });
  });

  test("matches a declared location recorded in the Location header of a probe redirect", async () => {
    const verdicts = await Promise.all([
      run(replying("signed-in", { status: 302, headers: { location: "/checkpoint/challenge" } }, { error: "AccountCheckpoint" }), guarded),
      run(replying("signed-in", { status: 307, headers: { Location: "/checkpoint/challenge" } }, { error: "AccountCheckpoint" }), guarded),
      run(replying("signed-in", { status: 302, headers: { location: "https://login.example/checkpoint/challenge" } }, { error: "Redirected" }), guarded),
    ]);
    expect(verdictsOf(verdicts)).toEqual([
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "AccountCheckpoint" } },
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "AccountCheckpoint" } },
      { passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "Redirected" } },
    ]);
  });

  test("keeps a probe redirect elsewhere, below another path or to another origin as Redirected", async () => {
    const redirected = (redirect: string | undefined) => run(replying("signed-in", { status: 302, ...(redirect === undefined ? {} : { redirect }) }, { error: "Redirected" }), guarded);
    const verdicts = await Promise.all(["/login", "/feed/checkpoint/challenge", "/checkpoints", "http://elsewhere.invalid/checkpoint/challenge", undefined].map(redirected));
    expect(verdictsOf(verdicts)).toEqual(verdicts.map(() => ({ passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error: "Redirected" } })));
  });

  test("settles a probe redirect to a declared login path as SignedOut, and keeps another origin, another path and a read there as Redirected", async () => {
    const signedOut = compiled((document) => Object.assign(at(document, "auth"), { checkpoint: [{ location: "/checkpoint/challenge" }], signedOut: [{ location: "/login" }, { location: "/checkpoint/lg/login" }] }));
    const cells = [
      ["signed-in", { status: 302, redirect: "/login" }, "SignedOut"],
      ["signed-in", { status: 303, headers: { Location: "/checkpoint/lg/login?next=1" } }, "SignedOut"],
      ["signed-in", { status: 302, redirect: "/checkpoint/challenge/token-7" }, "AccountCheckpoint"],
      ["signed-in", { status: 302, redirect: "https://login.example/login" }, "Redirected"],
      ["signed-in", { status: 302, redirect: "/feed/login" }, "Redirected"],
      ["first-page", { status: 302, redirect: "/login" }, "Redirected"],
    ] as const;
    const verdicts = await Promise.all(cells.map(([id, reply, error]) => run(replying(id, reply, { error }), signedOut)));
    expect(verdictsOf(verdicts)).toEqual(cells.map(([, , error]) => ({ passed: true, attempts: 1, claims: 1, failures: [], outcome: { _tag: "error", error } })));
  });

  test("keeps a probe redirect to another origin as Redirected when its body quotes a checkpoint marker", async () => {
    const verdict = await run(replying("signed-in", { status: 302, redirect: "https://login.example/checkpoint/challenge", text: "Moved to https://login.example/checkpoint/challenge" }, { error: "Redirected" }), guarded);
    expect(summary(verdict)).toEqual({ passed: true, attempts: 1, claims: 1, failures: [] });
  });

  test("never settles a read as AccountCheckpoint, whatever its body quotes or its redirect names", async () => {
    const quoting = caseOf("first-page", (replayCase) => {
      const json = at(replayCase, "exchanges", 0, "reply", "json");
      json.note = "Open https://www.linkedin.com/checkpoint/challenge/x to continue";
      json.challenge = { id: "c" };
    });
    const named = (outcome: Outcome | undefined) => (outcome === undefined ? "none" : outcome._tag === "error" ? outcome.error : "result");
    const verdicts = await Promise.all([run(quoting, guarded), run(replying("first-page", { status: 302, redirect: "/checkpoint/challenge/x" }, { error: "Redirected" }), guarded)]);
    expect(verdicts.map((verdict) => ({ passed: verdict.passed, failures: summary(verdict).failures, outcome: named(verdict.outcome) }))).toEqual([
      { passed: true, failures: [], outcome: "result" },
      { passed: true, failures: [], outcome: "Redirected" },
    ]);
  });
});

describe("a query variable that the recipe declares as a tuple", () => {
  const origin = "http://127.0.0.1:8787";
  const paged = compiled(
    (document) =>
      void (at(document, "operations", "listConversations", "request").query = [
        { name: "variables", tuple: { count: "{limit}", cursor: "{cursor}" } },
        { name: "queryId", value: "conversations.1" },
      ]),
  );
  const listed = (id: string, query: string) => caseOf(id, (replayCase) => void (at(replayCase, "exchanges", 0, "request").url = `${origin}/api/conversations?${query}`));

  test("goes out with raw brackets, colons and commas, and without the variable of an empty slot", async () => {
    const verdicts = await Promise.all([run(listed("first-page", "variables=(count:2)&queryId=conversations.1"), paged), run(listed("second-page", "variables=(count:2,cursor:2)&queryId=conversations.1"), paged)]);
    expect(verdicts.map(({ passed, failures }) => ({ passed, failures }))).toEqual(verdicts.map(() => ({ passed: true, failures: [] })));
  });

  test("fails a case that records it with escaped brackets", async () => {
    const verdict = await run(listed("first-page", "variables=%28count%3A2%29&queryId=conversations.1"), paged);
    expect({ passed: verdict.passed, kinds: verdict.failures.map(({ kind }) => kind) }).toEqual({ passed: false, kinds: expect.arrayContaining(["mismatch"]) });
  });

  test("keeps a value with brackets, a colon and a comma as one value", async () => {
    const found = compiled((document) => {
      const operation = at(document, "operations", "getConversation");
      operation.path = "/api/conversations/found";
      at(operation, "request").query = [{ name: "variables", tuple: { key: "{id}", size: "20" } }];
    });
    const verdict = await run(
      caseOf("found", (replayCase) => {
        replayCase.input = { id: "a),size:(9" };
        at(replayCase, "exchanges", 0, "request").url = `${origin}/api/conversations/found?variables=(key:a%29%2Csize%3A%289,size:20)`;
      }),
      found,
    );
    expect({ passed: verdict.passed, failures: verdict.failures }).toEqual({ passed: true, failures: [] });
  });

  test("stays raw when the paging value of a next link follows it", async () => {
    const linked = compiled((document) => void (at(document, "operations", "listMessages", "request").query = [{ name: "variables", tuple: { mailbox: "{conversation}" } }]));
    const verdict = await run(
      caseOf("thread-complete", (replayCase) => {
        const [first, second] = [at(replayCase, "exchanges", 0), at(replayCase, "exchanges", 1)];
        const messages = `${origin}/api/conversations/c-1/messages?variables=(mailbox:c-1)`;
        at(first, "request").url = messages;
        at(first, "reply", "json").next = "messages?variables=(mailbox:c-1)&after=c-1-m2";
        at(second, "request").url = `${messages}&after=c-1-m2`;
      }),
      linked,
    );
    expect({ passed: verdict.passed, failures: verdict.failures }).toEqual({ passed: true, failures: [] });
  });
});
