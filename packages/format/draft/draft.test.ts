import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Result } from "effect";
import type { RecipeDocument } from "../document.ts";
import type { Json } from "../source.ts";
import { draftOf, type OperationParts, type ToolParts } from "./draft.ts";
import { outlineOf } from "./outline.ts";
import type { RecordedHop, TaskRecording } from "./recorded.ts";
import { ownAccountIn, testedDraft } from "./tested.ts";

const site = "http://127.0.0.1:8787";
const recipe = JSON.parse(readFileSync(new URL("../../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8")) as RecipeDocument;

const answered = (address: string, reply: Json, { status = 200, method = "GET", headers = {}, sent }: { readonly status?: number; readonly method?: string; readonly headers?: Readonly<Record<string, string>>; readonly sent?: Json } = {}): RecordedHop => ({
  method,
  address,
  status,
  headers: sent === undefined ? headers : { "content-type": "application/json", ...headers },
  sent: sent === undefined ? { state: "absent" } : { state: "complete", text: JSON.stringify(sent) },
  received: { state: "complete", text: JSON.stringify(reply) },
});

const visited = (id: string, address: string, requests: ReadonlyArray<RecordedHop>, isDone = true): TaskRecording => ({ id, isDone, captures: [{ action: { kind: "navigate", address }, requests }] });

const messages = (conversation: string, first: number, count: number, isAnonymous: boolean): ReadonlyArray<Json> =>
  Array.from({ length: count }, (_, index) => first + index).map((number) => ({
    id: `${conversation}-m${number}`,
    text: `Message ${number}`,
    sentAt: `2026-01-01T10:0${number}:00.000Z`,
    ...(isAnonymous && number > 1 ? {} : { author: { id: number === 2 ? "a" : "p-1", name: number === 3 ? null : "Pat" } }),
    direction: number === 2 ? "out" : isAnonymous && number === 3 ? null : "in",
  }));

const threadOf = (conversation: string, isAnonymous = false) => [
  answered(`${site}/session`, { account: { id: "a", name: "Ada" } }),
  answered(`${site}/api/conversations/${conversation}/messages`, { account: "a", messages: messages(conversation, 1, 2, isAnonymous), next: `messages?after=${conversation}-m2`, end: false }),
  answered(`${site}/api/conversations/${conversation}/messages?after=${conversation}-m2`, { account: "a", messages: messages(conversation, 3, 1, isAnonymous), next: null, end: true }),
];

const first = visited("first", `${site}/inbox/c-1`, threadOf("c-1"));
const second = visited("second", `${site}/inbox/c-3`, threadOf("c-3", true));
const signedOut = visited("signed-out", `${site}/inbox/c-1`, [answered(`${site}/api/conversations/c-1/messages`, { error: "signed-out" }, { status: 401 })], false);

const { listMessages, ...otherOperations } = recipe.operations;
const { list_messages: listTool, ...otherTools } = recipe.tools;
if (listMessages === undefined || listTool === undefined) throw new Error("The test site lists messages.");

const { entity } = listMessages.output;
const base: RecipeDocument = { ...recipe, operations: otherOperations, tools: otherTools };
const list = "GET http://127.0.0.1:8787/api/conversations/*/messages";
const parts = (set: Partial<OperationParts["set"]> = {}): ToolParts => ({
  name: "list_messages",
  tool: listTool,
  operations: { listMessages: { request: list, ...(entity === undefined ? {} : { entity }), set: { projection: "#/messages", class: "read", route: "api", ...(listMessages.evidence === undefined ? {} : { evidence: listMessages.evidence }), ...set } } },
});

const testedWith = async (recordings: ReadonlyArray<TaskRecording>, given: ToolParts, document = base, subject = "a") => {
  const draft = draftOf(document, outlineOf(recordings, subject), given, subject);
  const tested = await Effect.runPromise(testedDraft(draft, given, recordings, subject));
  if (Result.isFailure(tested)) throw new Error(JSON.stringify(tested.failure));
  return { draft, tested: tested.success };
};

describe("the message list of the test site", () => {
  const recordings = [first, second, signedOut];

  test("is drafted from two recordings and a failed one", async () => {
    const { draft, tested } = await testedWith(recordings, parts());
    expect(draft.document.operations["listMessages"]).toEqual(listMessages);
    expect(draft.open).toEqual([]);
    expect(tested.recordings).toEqual([
      { recording: "first", state: "passed", cases: ["first-1"] },
      { recording: "second", state: "passed", cases: ["second-1"] },
      { recording: "signed-out", state: "passed", cases: ["signed-out-1"] },
    ]);
    expect(tested.cases.map(({ input, expect: expected }) => ({ input, isError: "error" in expected ? expected.error : false }))).toEqual([
      { input: { conversation: "c-1" }, isError: false },
      { input: { conversation: "c-3" }, isError: false },
      { input: { conversation: "c-1" }, isError: "SignedOut" },
    ]);
    expect(tested.unshown).toEqual([]);
  });

  test("names a second page that no recording shows", async () => {
    const short = visited("short", `${site}/inbox/c-1`, threadOf("c-1").slice(0, 2));
    const { tested } = await testedWith([short], parts({ paging: { kind: "nextLink", next: "#/next", values: ["after"] } }));
    expect(tested.unshown).toEqual(["No recording shows a second page of listMessages."]);
  });

  test("names a recording that no request of the tool uses", async () => {
    const other = visited("other", `${site}/people`, [answered(`${site}/api/people`, { people: [] })]);
    const { tested } = await testedWith([first, second, other], parts());
    expect(tested.recordings.at(-1)).toEqual({ recording: "other", state: "unused" });
  });

  test("fails on the other conversation when the input is a constant", async () => {
    const { tested } = await testedWith([first, second], parts({ path: "/api/conversations/c-1/messages", input: { type: "object" }, request: {}, evidence: { scope: "account", filter: [], order: "oldestFirst", identity: "id", covered: ["id"], end: "#/end" } }));
    expect(tested.recordings.map(({ state }) => state)).toEqual(["passed", "failed"]);
  });

  test("names a status that the recipe leaves without an error", async () => {
    const missing = visited("missing", `${site}/inbox/c-9`, [answered(`${site}/api/conversations/c-9/messages`, { error: "not-found" }, { status: 404 })], false);
    const { tested } = await testedWith([first, second, missing], parts());
    expect(tested.recordings.at(-1)).toEqual({ recording: "missing", state: "failed", reasons: ["The website answered with status 404, and the recipe names no error for it."] });
  });
});

describe("the conversation list of the test site", () => {
  const { listConversations, ...operations } = recipe.operations;
  const { list_conversations: conversationsTool, ...tools } = recipe.tools;
  if (listConversations === undefined || conversationsTool === undefined) throw new Error("The test site lists conversations.");
  const conversation = (number: number) => ({ id: `c-${number}`, title: `Conversation ${number}` });
  const pageOf = (query: string, items: ReadonlyArray<Json>, next: string | null) => answered(`${site}/api/conversations?${query}`, { account: { id: "a" }, items, next, end: next === null, epoch: 1 });
  const recordings = [
    visited("two", `${site}/inbox`, [pageOf("limit=2", [conversation(1), conversation(2)], "after-2"), pageOf("limit=2&cursor=after-2", [conversation(3)], null)]),
    visited("three", `${site}/inbox`, [pageOf("limit=3", [conversation(1), conversation(2), conversation(3)], null)]),
  ];
  const { evidence, projection, input } = listConversations;
  const given: ToolParts = {
    name: "list_conversations",
    tool: conversationsTool,
    operations: { listConversations: { request: `GET ${site}/api/conversations`, entity: "conversation", set: { projection, input, class: "read", route: "api", ...(evidence === undefined ? {} : { evidence }) } } },
  };

  test("is drafted with its cursor and with the value that differs as an input", async () => {
    const { draft, tested } = await testedWith(recordings, given, { ...recipe, operations, tools });
    expect(draft.document.operations["listConversations"]).toEqual(listConversations);
    expect(draft.open).toEqual(["limit of listConversations differs between the recordings and appears in no address, typed text or earlier reply. It is drafted as an input."]);
    expect(tested.recordings.map(({ state }) => state)).toEqual(["passed", "passed"]);
    expect(tested.cases.map((replayCase) => replayCase.input)).toEqual([{ limit: 2 }, { limit: 3 }]);
  });
});

describe("a request with a cookie header and nested values", () => {
  const origin = "https://people.example";
  const address = (person: string, start: number) => `${origin}/api/graphql?variables=(person:urn%3Ali%3Aperson%3A${person},start:${start},kinds:List(post,share))&queryId=posts.1a2b3c`;
  const headers = { "csrf-token": "[cookie:session:unquote]", "x-protocol": "2.0.0" };
  const posts = (person: string, token: string) => visited(token, `${origin}/people/${person}/posts`, [answered(address(person, 0), { viewer: "me-77", items: [{ id: `post-${token}` }] }, { headers })]);
  const recordings = [posts("person-31", "one"), posts("person-45", "two")];
  const people: RecipeDocument = {
    format: "ownmcp.recipe",
    version: 1,
    id: "people",
    name: "People",
    logo: recipe.logo,
    brandColor: recipe.brandColor,
    operations: { viewer: { origin, method: "GET", path: "/api/me", input: { type: "object" }, projection: { id: "#/viewer" }, output: { schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }, effect: "read", class: "read", weight: 1, route: "api", subject: "#/viewer" } },
    tools: { whoami: { description: "Names the account.", task: { kind: "single", operation: "viewer" } } },
    auth: { kind: "browserSession", probe: "viewer" },
    limits: recipe.limits,
  };
  const listing = (set: Partial<OperationParts["set"]> = {}): ToolParts => ({
    name: "list_posts",
    tool: { description: "Lists the posts of a person.", task: { kind: "single", operation: "posts" } },
    operations: { posts: { request: `GET ${origin}/api/graphql`, set: { projection: { items: "#/items" }, class: "read", route: "api", ...set } } },
  });

  test("is drafted with the cookie, the constants and the person from the address", async () => {
    const { draft, tested } = await testedWith(recordings, listing(), people, "me-77");
    expect(draft.document.operations["posts"]).toMatchObject({
      path: "/api/graphql",
      request: {
        query: [{ name: "variables", tuple: { person: "urn:li:person:{person}", start: "0", kinds: ["post", "share"] } }, { name: "queryId", value: "posts.1a2b3c" }],
        headers: { "csrf-token": "{csrfToken}", "x-protocol": "2.0.0" },
        slots: { person: { from: "input", field: "person" }, csrfToken: { from: "auth", value: "session" } },
      },
      subject: "#/viewer",
    });
    expect(draft.document.auth.derived).toEqual({ session: { cookie: "session", transform: "unquote" } });
    expect(tested.recordings.map(({ state }) => state)).toEqual(["passed", "passed"]);
    expect(tested.cases[0]).toMatchObject({ input: { person: "person-31" }, cookies: { session: '"standin1"' } });
  });

  test("fails without the cookie header", async () => {
    const { draft } = await testedWith(recordings, listing(), people, "me-77");
    const request = draft.document.operations["posts"]?.request;
    const { person } = request?.slots ?? {};
    if (person === undefined) throw new Error("The draft takes a person.");
    const { tested } = await testedWith(recordings, listing({ request: { ...request, headers: { "x-protocol": "2.0.0" }, slots: { person } } }), people, "me-77");
    expect(tested.recordings.map(({ state }) => state)).toEqual(["failed", "failed"]);
  });

  test("keeps two queries of the same address apart", () => {
    const other = visited("other", `${origin}/people/person-31`, [answered(`${origin}/api/graphql?variables=(person:person-31)&queryId=profile.9f8e7d`, {})]);
    expect(outlineOf([...recordings, other]).map(({ id, occurrences }) => [id, occurrences.length])).toEqual([
      [`GET ${origin}/api/graphql`, 2],
      [`GET ${origin}/api/graphql (2)`, 1],
    ]);
  });

  test("drafts a value that is new in every form as a fresh id", () => {
    const ids = ["0f8fad5b-d9cb-469f-a165-70867728950e", "7c9e6679-7425-40de-944b-e07fc1f90ae7"];
    const saved = ids.map((id, index): TaskRecording =>
      visited(`saved-${index}`, `${origin}/home`, [{ ...answered(`${origin}/api/save`, {}, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } }), sent: { state: "complete", text: `kind=post&request=${id}` } }]),
    );
    const given: ToolParts = { ...listing(), operations: { save: { request: `POST ${origin}/api/save`, set: { projection: {}, class: "read", route: "api" } } } };
    expect(draftOf(people, outlineOf(saved), given).document.operations["save"]?.request).toEqual({ body: { kind: "form", fields: { kind: "post", request: "{request}" } }, slots: { request: { from: "unique", as: "uuid" } } });
  });

  test("names a masked value that is equal in every recording", () => {
    const masked = (person: string, id: string) => visited(id, `${origin}/people/${person}`, [answered(`${origin}/api/posts?person=${person}&layout=[value:qwrtz:4]`, {})]);
    const given: ToolParts = { ...listing(), operations: { posts: { request: `GET ${origin}/api/posts`, set: { projection: "#", class: "read", route: "api" } } } };
    expect(draftOf(people, outlineOf([masked("person-31", "one"), masked("person-45", "two")]), given).open).toEqual(["layout of posts is masked and equal in every recording. Allow this field in the app and record once more."]);
  });

  test("finds the id of the recording account in a constant", () => {
    const own = [visited("own", `${origin}/home`, [answered(`${origin}/api/posts?author=urn:li:person:me-77`, { items: [] })])];
    const given: ToolParts = { ...listing(), operations: { posts: { request: `GET ${origin}/api/posts`, choose: { author: "constant" }, set: { projection: "#/items", class: "read", route: "api" } } } };
    expect(ownAccountIn(draftOf(people, outlineOf(own, "me-77"), given, "me-77"), "me-77")).toEqual(["posts carries the id of the recording account as a constant in query.0.value."]);
    const bound: ToolParts = { ...given, operations: { posts: { request: `GET ${origin}/api/posts`, set: { projection: "#/items", class: "read", route: "api" } } } };
    expect(ownAccountIn(draftOf(people, outlineOf(own, "me-77"), bound, "me-77"), "me-77")).toEqual([]);
  });
});

describe("the sent message of the test site", () => {
  const sending = ["liveConversation", "composeToken", "sendMessage"];
  const { send_message: sendTool, ...tools } = recipe.tools;
  const { liveConversation, composeToken, sendMessage } = recipe.operations;
  if (sendTool === undefined || liveConversation === undefined || composeToken === undefined || sendMessage === undefined) throw new Error("The test site sends messages.");
  const without: RecipeDocument = { ...recipe, operations: Object.fromEntries(Object.entries(recipe.operations).filter(([name]) => !sending.includes(name))), tools };
  const { projection, outcomes, condition, input, invalidates } = sendMessage;
  const sent = (token: string, headers: Readonly<Record<string, string>>): TaskRecording => ({
    id: "sent",
    isDone: true,
    captures: [
      { action: { kind: "navigate", address: `${site}/inbox/c-1` }, requests: [answered(`${site}/api/conversations/c-1`, { account: "a", conversation: { id: "c-1", title: "Pat and Ada", messages: messages("c-1", 1, 2, false) } })] },
      { action: { kind: "type" }, requests: [answered(`${site}/api/compose?conversation=c-1`, { account: "a", token: "t-1" })] },
      { action: { kind: "click" }, requests: [answered(`${site}/api/conversations/c-1/messages`, { account: "a", conversationId: "c-1", messageId: "c-1-m3", token }, { status: 201, method: "POST", headers, sent: { text: "[typed:1]", token } })] },
    ],
  });
  const headers = { "x-csrf-token": "[cookie:csrf:unquote]", "x-account": "a" };
  const given: ToolParts = {
    name: "send_message",
    tool: sendTool,
    operations: {
      liveConversation: { request: `GET ${site}/api/conversations/*`, entity: "conversation", set: { projection: liveConversation.projection, class: "read", route: "api", cache: { maxAge: 0 } } },
      composeToken: { request: `GET ${site}/api/compose`, set: { projection: composeToken.projection, class: "read", route: "api" } },
      sendMessage: {
        request: `POST ${site}/api/conversations/*/messages`,
        fields: { xCsrfToken: "csrf", xAccount: "subject" },
        set: { projection, class: "message", route: "send", weight: 2, input, ...(invalidates === undefined ? {} : { invalidates }), ...(outcomes === undefined ? {} : { outcomes }), ...(condition === undefined ? {} : { condition }) },
      },
    },
  };

  test("is drafted with the typed text, the token of the reply before and the cookie", async () => {
    const { draft, tested } = await testedWith([sent("t-1", headers)], given, without);
    expect(draft.document.operations["composeToken"]).toEqual(composeToken);
    expect(draft.document.operations["sendMessage"]?.request).toEqual(sendMessage.request);
    expect(draft.document.auth).toEqual(recipe.auth);
    expect(tested.recordings).toEqual([{ recording: "sent", state: "passed", cases: ["sent-1"] }]);
    expect(tested.cases[0]).toMatchObject({ input: { conversation: "c-1", text: "standin2" }, expect: { result: { id: "c-1-m3" }, write: "committed" } });
    expect(tested.unshown).toEqual(["No recording shows the reply with status 202, which sendMessage counts as unknown.", "No recording shows the reply with status 409 or 429, which sendMessage counts as zeroEffect."]);
  });

  test("names a token that no earlier reply holds", async () => {
    const { draft } = await testedWith([sent("t-1", headers)], given, without);
    expect(draft.open).toEqual([]);
    const other = draftOf(without, outlineOf([sent("[value:qwrtz:9]", headers)], "a"), given, "a");
    expect(other.open).toEqual(["token of sendMessage is masked and equal in every recording. Allow this field in the app and record once more."]);
  });
});
