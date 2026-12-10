import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Result } from "effect";
import { type ReplayCase, validateCases } from "./cases.ts";
import { type CompiledRecipe, validateRecipe } from "./document.ts";
import { boundLength, type CaseVerdict, runCase, runCases } from "./replay.ts";
import type { Json } from "./source.ts";

type Node = { [name: string]: unknown };

const recipeSource = readFileSync(new URL("./fixture-recipe.json", import.meta.url));
const casesSource = readFileSync(new URL("./fixture-cases.json", import.meta.url));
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
const segmentedAt = (path: string) =>
  compiled((document) => {
    at(document, "operations").segmentRead = {
      ...structuredClone(at(document, "operations", "session")),
      path,
      input: { type: "object", properties: { segment: { type: "string" } }, required: ["segment"] },
      request: { slots: { segment: { from: "input", field: "segment" } } },
    };
    at(document, "tools").segment = { description: "Reads a segment.", task: { kind: "single", operation: "segmentRead" } };
  });
const segmentCase = (value: string, url: string): ReplayCase => ({
  id: "segment",
  tool: "segment",
  input: { segment: value },
  expect: { result: { id: "me" } },
  exchanges: [{ request: { method: "GET", url }, reply: { status: 200, json: { id: "me" } } }],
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
      run(caseOf("ada", (replayCase) => void (at(replayCase, "exchanges", 1).reply = reply("bob")))),
      run(caseOf("bob", (replayCase) => void (at(replayCase, "exchanges", 1).reply = reply("ada")))),
    ]);
    expect(swapped.map(summary)).toEqual([0, 1].map(() => ({ passed: false, attempts: 2, claims: 2, failures: ["outcome"] })));
  });

  test("fails the result assertion when the declared cursor is removed", async () => {
    const verdict = await run(caseOf("first-page", (replayCase) => void delete at(replayCase, "exchanges", 0, "reply", "json").next));
    expect({ ...summary(verdict), outcome: verdict.outcome }).toEqual({ passed: false, attempts: 1, claims: 1, failures: ["outcome"], outcome: { _tag: "result", value: { items: [{ id: "c1" }, { id: "c2" }] } } });
  });

  test("pulls no cursor page until a call asks for it, and the later call is a case of its own", async () => {
    const first = await run(caseOf("first-page"));
    expect({ attempts: first.attempts, continuation: first.outcome }).toEqual({ attempts: 1, continuation: { _tag: "result", value: { items: [{ id: "c1" }, { id: "c2" }], continuation: "listConversations:p2" } } });
    const withNextPage = caseOf("first-page", (replayCase) => {
      const exchanges = at(replayCase, "exchanges") as unknown as Array<unknown>;
      exchanges.push(at(caseOf("second-page") as unknown as Node, "exchanges", 0));
    });
    expect(summary(await run(withNextPage))).toEqual({ passed: false, attempts: 1, claims: 1, failures: ["unusedExchange"] });
    expect(summary(await run(caseOf("second-page")))).toEqual({ passed: true, attempts: 1, claims: 1, failures: [] });
    expect((await run(caseOf("second-page", (replayCase) => void (replayCase.continuation = "conversationDetail:p2")))).outcome).toEqual({ _tag: "error", error: "InputInvalid" });
  });

  test("passes two one-request originals with one attempt and one claim each, and fails them with their 200 replies swapped", async () => {
    const other = caseOf("signed-in", (replayCase) => {
      Object.assign(replayCase, { id: "other", expect: { result: { id: "you" } } });
      at(replayCase, "exchanges", 0).reply = { status: 200, json: { id: "you", name: "Other" } };
    });
    const signedIn = caseOf("signed-in");
    const swap = (replayCase: ReplayCase, from: ReplayCase) => caseOf("signed-in", (copy) => {
      Object.assign(copy, structuredClone(replayCase));
      at(copy, "exchanges", 0).reply = structuredClone(at(from as unknown as Node, "exchanges", 0).reply);
    });
    expect((await Promise.all([run(signedIn), run(other)])).map(summary)).toEqual([0, 1].map(() => ({ passed: true, attempts: 1, claims: 1, failures: [] })));
    expect((await Promise.all([run(swap(signedIn, other)), run(swap(other, signedIn))])).map(summary)).toEqual([0, 1].map(() => ({ passed: false, attempts: 1, claims: 1, failures: ["outcome"] })));
  });

  test("answers three equal requests with the first reply, the second reply and a miss", async () => {
    const capThree = compiled((document) => void (at(document, "tools", "list_conversation_details", "task").cap = 3));
    const three = caseOf("two-details", (replayCase) => {
      const exchanges = at(replayCase, "exchanges") as unknown as Array<Node>;
      at(exchanges[0] as Node, "reply", "json").items = [{ id: "c1" }, { id: "c1" }, { id: "c1" }];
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
        at(exchanges[0] as Node, "reply", "json").items = [{ id: "c1" }, { id: "c1" }];
        const first = structuredClone(exchanges[1] as Node);
        const second = structuredClone(first);
        at(second, "reply", "json", "conversation").title = "Ada again";
        exchanges.splice(1, 2, ...[first, second].slice(0, details));
        replayCase.expect = { result: [{ id: "c1", title: "Ada" }, { id: "c1", title: "Ada again" }] };
      });
    const ordered = await run(twice(2));
    expect({ ...summary(ordered), outcome: ordered.outcome }).toEqual({ passed: true, attempts: 3, claims: 3, failures: [], outcome: { _tag: "result", value: [{ id: "c1", title: "Ada" }, { id: "c1", title: "Ada again" }] } });
    expect(summary(await run(twice(1)))).toEqual({ passed: false, attempts: 3, claims: 2, failures: ["extraAttempt"] });
  });

  test("fails a changed declared header, body and query occurrence without advancing the claim", async () => {
    const changes: ReadonlyArray<readonly [string, string, (replayCase: Node) => void]> = [
      ["header", "hello", (replayCase) => void (at(replayCase, "exchanges", 2, "request", "headers")["x-csrf"] = "other")],
      ["body", "hello", (replayCase) => void (at(replayCase, "exchanges", 2, "request", "body", "value").text = "hola")],
      ["absent body", "signed-in", (replayCase) => void (at(replayCase, "exchanges", 0, "request").body = { kind: "json", value: {} })],
      ["query order", "second-page", (replayCase) => void (at(replayCase, "exchanges", 0, "request").url = "http://127.0.0.1:8787/api/conversations?cursor=p2&limit=2")],
      ["query duplicate", "second-page", (replayCase) => void (at(replayCase, "exchanges", 0, "request").url = "http://127.0.0.1:8787/api/conversations?limit=2&limit=2&cursor=p2")],
    ];
    for (const [change, id, edit] of changes) {
      const verdict = await run(caseOf(id, edit));
      const position = id === "hello" ? 2 : 0;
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
      input: { conversation: "c1" },
      expect: { result: { done: true } },
      exchanges: [{ request: { method: "POST", url: "http://127.0.0.1:8787/api/batch", body: { kind: "json", value: [{ op: "read", id }] } }, reply: { status: 200, json: [{ done: true }] } }],
    });
    expect(summary(await run(element("c1"), batched))).toEqual({ passed: true, attempts: 1, claims: 1, failures: [] });
    expect(summary(await run(element("c2"), batched))).toEqual({ passed: false, attempts: 1, claims: 0, failures: ["mismatch"] });
  });

  test("returns UpstreamChanged before any detail request when the list exceeds the detail cap", async () => {
    const verdict = await run(caseOf("two-details", (replayCase) => void (at(replayCase, "exchanges", 0, "reply", "json").items = [{ id: "c1" }, { id: "c2" }, { id: "c3" }])));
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
      run(caseOf("hello", (replayCase) => void (replayCase.input = { conversation: "c1" }))),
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
      { attempts: 1, outcome: { _tag: "result", value: { id: "me" } } },
      { attempts: 0, outcome: { _tag: "error", error: "InputInvalid" } },
    ]);
    expect(summary(await run(expectedRefusal, single))).toEqual({ passed: true, attempts: 0, claims: 0, failures: [] });
    const beside = compiled((document) => void (at(document, "operations", "readConversation").input = dictionary));
    const ada = (n: unknown) => caseOf("ada", (replayCase) => void (replayCase.input = { with: "ada", n }));
    expect([observed(await run(ada(1), beside)), observed(await run(ada("x"), beside))]).toEqual([
      { attempts: 2, outcome: { _tag: "result", value: { id: "c1", title: "Ada" } } },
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
    const malformed = ["listConversations:%", "listConversations:%C3%28"].map((continuation) => caseOf("second-page", (replayCase) => void (replayCase.continuation = continuation)));
    const verdicts = await Effect.runPromise(runCases(recipe, [...malformed, caseOf("second-page")]));
    expect(verdicts.map((verdict) => ({ passed: verdict.passed, ...observed(verdict) }))).toEqual([
      { passed: false, attempts: 0, outcome: { _tag: "error", error: "InputInvalid" } },
      { passed: false, attempts: 0, outcome: { _tag: "error", error: "InputInvalid" } },
      { passed: true, attempts: 1, outcome: { _tag: "result", value: { items: [{ id: "c3" }] } } },
    ]);
  });

  test("returns UpstreamChanged for a cursor with an unpaired surrogate and runs the following case", async () => {
    const source = JSON.parse(casesSource.toString()) as { cases: Array<Node> };
    const firstPage = structuredClone(source.cases.find((replayCase) => replayCase["id"] === "first-page") ?? {});
    Object.assign(firstPage, { id: "surrogate", expect: { error: "UpstreamChanged" } });
    at(firstPage, "exchanges", 0).reply = { status: 200, text: '{"items":[{"id":"c1"}],"next":"\\uD800"}' };
    const decoded = Result.getOrThrow(validateCases(new TextEncoder().encode(JSON.stringify({ ...source, cases: [firstPage, ...source.cases.filter((replayCase) => replayCase["id"] === "second-page")] })), recipe));
    const verdicts = await Effect.runPromise(runCases(recipe, decoded.cases));
    expect(verdicts.map((verdict) => ({ id: verdict.id, ...summary(verdict), outcome: verdict.outcome?._tag === "error" ? verdict.outcome.error : "result" }))).toEqual([
      { id: "surrogate", passed: true, attempts: 1, claims: 1, failures: [], outcome: "UpstreamChanged" },
      { id: "second-page", passed: true, attempts: 1, claims: 1, failures: [], outcome: "result" },
    ]);
  });

  test("tells an absent or null cursor from a duplicate or ill-typed one", async () => {
    const page = (reply: Node) => caseOf("first-page", (replayCase) => void (at(replayCase, "exchanges", 0).reply = { status: 200, ...reply }));
    const items = [{ id: "c1" }];
    const outcomes = await Promise.all(
      [
        page({ json: { items } }),
        page({ json: { items, next: null } }),
        page({ text: '{"items":[{"id":"c1"}],"next":"p2","next":"p3"}' }),
        page({ json: { items, next: { page: 2 } } }),
        page({ json: { items, next: "p2" } }),
      ].map(async (replayCase) => (await run(replayCase)).outcome),
    );
    expect(outcomes).toEqual([
      { _tag: "result", value: { items } },
      { _tag: "result", value: { items } },
      { _tag: "error", error: "UpstreamChanged" },
      { _tag: "error", error: "UpstreamChanged" },
      { _tag: "result", value: { items, continuation: "listConversations:p2" } },
    ]);
  });

  const linkedPages = compiled((document) => {
    const list = at(document, "operations", "listConversations");
    list.paging = { kind: "nextLink", next: "#/next" };
    at(list, "request").query = [{ name: "limit", value: "{limit}" }];
  });
  const firstPage = "http://127.0.0.1:8787/api/conversations?limit=2";
  const resumedAt = (link: string) => `listConversations:${encodeURIComponent(link)}`;
  const pageCase = (id: string, url: string, reply: Json, expect: ReplayCase["expect"], continuation?: string): ReplayCase => ({
    id,
    tool: "list_conversations",
    input: { limit: 2 },
    ...(continuation === undefined ? {} : { continuation }),
    expect,
    exchanges: [{ request: { method: "GET", url }, reply: { status: 200, json: reply } }],
  });

  test("follows a full next link as the continuation and requests exactly that link for the next page", async () => {
    const link = "http://127.0.0.1:8787/api/conversations?after=c2";
    const items = [{ id: "c1" }, { id: "c2" }];
    const verdicts = await Effect.runPromise(
      runCases(linkedPages, [
        pageCase("first", firstPage, { items, next: link }, { result: { items, continuation: resumedAt(link) } }),
        pageCase("last", link, { items: [{ id: "c3" }], next: null }, { result: { items: [{ id: "c3" }] } }, resumedAt(link)),
      ]),
    );
    expect(verdicts.map(summary)).toEqual([0, 1].map(() => ({ passed: true, attempts: 1, claims: 1, failures: [] })));
  });

  test("refuses a next link that leaves the origin or the path of its list, from the site and from the caller", async () => {
    const items = [{ id: "c1" }];
    const fromSite = await Promise.all(
      ["http://evil.example/api/conversations?after=c1", "http://127.0.0.1:8787/api/other?after=c1", "/api/conversations?after=c1"].map(async (next) =>
        observed(await run(pageCase("site", firstPage, { items, next }, { result: { items } }), linkedPages)),
      ),
    );
    const fromCaller = await Promise.all(
      ["http://evil.example/api/conversations?after=c1", "http://127.0.0.1:8787/api/other?after=c1"].map(async (link) =>
        observed(await run(pageCase("caller", link, { items, next: null }, { result: { items } }, resumedAt(link)), linkedPages)),
      ),
    );
    expect({ fromSite, fromCaller }).toEqual({
      fromSite: [
        { attempts: 1, outcome: { _tag: "error", error: "OriginDenied" } },
        { attempts: 1, outcome: { _tag: "error", error: "UpstreamChanged" } },
        { attempts: 1, outcome: { _tag: "error", error: "UpstreamChanged" } },
      ],
      fromCaller: [
        { attempts: 0, outcome: { _tag: "error", error: "OriginDenied" } },
        { attempts: 0, outcome: { _tag: "error", error: "InputInvalid" } },
      ],
    });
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
    const verdict = await run(caseOf("hello", (replayCase) => void delete replayCase.cookies));
    expect({ ...summary(verdict), outcome: verdict.outcome }).toEqual({ passed: false, attempts: 2, claims: 2, failures: ["outcome", "unusedExchange"], outcome: { _tag: "error", error: "UpstreamChanged" } });
  });

  test("bounds the expected and observed values of a failure", async () => {
    const long = "x".repeat(4 * boundLength);
    const verdict = await run(caseOf("signed-in", (replayCase) => void (replayCase.expect = { result: { id: long } })));
    expect(verdict.failures.map((failure) => (failure.kind === "outcome" ? [failure.expected.length, failure.observed.length] : []))).toEqual([[boundLength, JSON.stringify({ result: { id: "me" } }).length]]);
  });
});
