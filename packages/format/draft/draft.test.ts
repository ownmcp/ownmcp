import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Result } from "effect";
import { checkLogo } from "../brand.ts";
import type { RecipeDocument } from "../document.ts";
import type { Json } from "../source.ts";
import { draftOf, type OperationParts, type ToolParts } from "./draft.ts";
import { outlineOf } from "./outline.ts";
import { unprovenConstants } from "./proven.ts";
import type { RecordedHop, TaskRecording } from "./recorded.ts";
import { probesIn, startedRecipe } from "./started.ts";
import { ownAccountIn, testedDraft } from "./tested.ts";
import { timelineOf, unevenIn } from "./timed.ts";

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

const visited = (id: string, address: string, requests: ReadonlyArray<RecordedHop>, end: TaskRecording["end"] = "done"): TaskRecording => ({ id, end, captures: [{ action: { kind: "navigate", address }, requests }] });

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
const signedOut = visited("signed-out", `${site}/inbox/c-1`, [answered(`${site}/api/conversations/c-1/messages`, { error: "signed-out" }, { status: 401 })], "failed");

const { listMessages, ...otherOperations } = recipe.operations;
const { list_messages: listTool, ...otherTools } = recipe.tools;
if (listMessages === undefined || listTool === undefined) throw new Error("The test site lists messages.");

const { entity } = listMessages.output;
const base: RecipeDocument = { ...recipe, operations: otherOperations, tools: otherTools };
const list = "GET http://127.0.0.1:8787/api/conversations/*/messages";
const parts = (set: Partial<OperationParts["set"]> = {}): ToolParts => ({
  name: "list_messages",
  tool: listTool,
  operations: { listMessages: { request: list, ...(entity === undefined ? {} : { entity }), set: { projection: "#/messages", class: "read", effect: "read", route: "api", ...(listMessages.evidence === undefined ? {} : { evidence: listMessages.evidence }), ...set } } },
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

  test("takes material from an interrupted recording and demands no case of it", async () => {
    const cut = visited("cut", `${site}/inbox/c-3`, [{ ...answered(`${site}/api/conversations/c-3/messages`, null), status: null, received: { state: "incomplete" } }], "interrupted");
    const empty = visited("empty", `${site}/inbox`, [], "interrupted");
    const { draft, tested } = await testedWith([first, cut, empty], parts());
    expect(draft.document.operations["listMessages"]?.path).toBe("/api/conversations/{conversation}/messages");
    expect(tested.recordings.slice(1)).toEqual([
      { recording: "cut", state: "interrupted", reasons: ["The recording lacks the full reply to listMessages."] },
      { recording: "empty", state: "interrupted", reasons: [] },
    ]);
    expect(tested.cases.map(({ id }) => id)).toEqual(["first-1"]);
  });

  test("is drafted from five recordings, each with another gap", async () => {
    const lost = threadOf("c-3").map((hop, index) => (index === 2 ? { ...hop, status: null, received: { state: "unavailable" } as const } : hop));
    const outage: TaskRecording = { ...visited("outage", `${site}/inbox/c-3`, [...lost, ...threadOf("c-3").slice(2)]), states: [{ kind: "offline", at: 2_000, until: 122_000 }] };
    const stopped = visited("stopped", `${site}/inbox/c-1`, threadOf("c-1").slice(0, 1), "interrupted");
    const { draft, tested } = await testedWith([stopped, outage, signedOut, second, first], parts());
    expect(draft.document.operations["listMessages"]).toEqual(listMessages);
    expect(tested.recordings.map(({ recording, state }) => [recording, state])).toEqual([["stopped", "interrupted"], ["outage", "passed"], ["signed-out", "passed"], ["second", "passed"], ["first", "passed"]]);
  });

  test("names a status that the recipe leaves without an error", async () => {
    const missing = visited("missing", `${site}/inbox/c-9`, [answered(`${site}/api/conversations/c-9/messages`, { error: "not-found" }, { status: 404 })], "failed");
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
    operations: { listConversations: { request: `GET ${site}/api/conversations`, entity: "conversation", set: { projection, input, class: "read", effect: "read", route: "api", ...(evidence === undefined ? {} : { evidence }) } } },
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

  test("is drafted without a constant that the recordings lack", async () => {
    const { draft } = await testedWith(recordings, listing(), people);
    const { posts: drafted } = draft.document.operations;
    if (drafted === undefined) throw new Error("The draft has the posts.");
    expect(unprovenConstants({ ...draft.document, operations: { posts: drafted } }, recordings)).toEqual([]);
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

  test("marks every request but a GET as changing, whatever the parts declare", () => {
    const saved = visited("saved", `${origin}/home`, [answered(`${origin}/api/likes`, {}, { method: "POST", sent: { post: "post-9" } })]);
    const given: ToolParts = { ...listing(), operations: { posts: { request: `POST ${origin}/api/likes`, set: { projection: "#", class: "read", route: "api", effect: "read" } } } };
    expect(draftOf(people, outlineOf([saved]), given).changing).toEqual(["posts"]);
    expect(draftOf(people, outlineOf(recordings), listing()).changing).toEqual([]);
  });

  test("marks a GET as changing when the parts say that it changes something", () => {
    const followed = visited("followed", `${origin}/home`, [answered(`${origin}/follow?id=person-31`, {})]);
    const given = (effect: "read" | "write"): ToolParts => ({ ...listing(), operations: { posts: { request: `GET ${origin}/follow`, set: { projection: "#", class: "read", route: "api", effect } } } });
    expect((["write", "read"] as const).map((effect) => draftOf(people, outlineOf([followed]), given(effect)).changing)).toEqual([["posts"], []]);
  });

  test("asks about a GET with an input until the parts say whether it changes something", () => {
    const asked = (set: Partial<OperationParts["set"]>) => draftOf(people, outlineOf(recordings), listing(set)).open;
    const once = visited("once", `${origin}/home`, [answered(`${origin}/api/graphql?queryId=posts.1a2b3c`, {})]);
    expect(asked({})).toEqual(["posts is a GET with an input. Set its effect to write if it changes something at the website, as a link for a vote does, and to read if it changes nothing."]);
    expect([asked({ effect: "read" }), asked({ effect: "write" }), draftOf(people, outlineOf([once, once]), listing()).open]).toEqual([[], [], []]);
  });

  test.each([
    ["presses once it is open", { press: "#all" }, undefined, ["people"]],
    ["presses a button for more", { entries: { select: "li", button: "#more", perLoad: 10, most: 50 } }, undefined, ["people"]],
    ["presses a number of its pages", {}, { kind: "pager", within: "nav" }, ["people"]],
    ["is only read", {}, undefined, []],
  ] as const)("marks a page that %s", (_, page, paging, changing) => {
    const document: RecipeDocument = { ...people, pages: { people: { origin, path: "/people/", input: { type: "object" }, page: { regions: { main: { select: "main", characters: 900 } }, ...page }, ...(paging === undefined ? {} : { paging }), class: "read", weight: 1, route: "api" } } };
    const tools = [{ kind: "page", page: "people" }, { kind: "sections", head: { as: "person", input: "person" }, sections: { all: { description: "All.", page: "people" } }, default: ["all"] }] as const;
    expect(tools.map((task) => draftOf(document, [], { name: "people", tool: { description: "Lists people.", task }, operations: {} }).changing)).toEqual([changing, changing].map((names) => [...names]));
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

  test("keeps the word before a cookie and names what a recipe has no form for", () => {
    const sentWith = (sent: Readonly<Record<string, string>>) => {
      const given: ToolParts = { ...listing(), operations: { posts: { request: `GET ${origin}/api/posts`, set: { projection: "#", class: "read", route: "api" } } } };
      const { document, open } = draftOf(people, outlineOf([visited("one", `${origin}/home`, [answered(`${origin}/api/posts`, {}, { headers: sent })])]), given);
      return { headers: document.operations["posts"]?.request?.headers, open };
    };
    expect(sentWith({ authorization: "Bearer [cookie:sid:raw]" })).toEqual({ headers: { authorization: "Bearer {authorization}" }, open: [] });
    expect(sentWith({ "x-token": "[cookie:sid:decode]" }).open).toEqual(["xToken of posts is the cookie sid with its percent signs decoded. A recipe has no form for that."]);
    expect(sentWith({ "x-device": "[redacted:header]" })).toEqual({ headers: undefined, open: ["The header x-device of posts is masked, so the test cannot tell whether the website needs it."] });
  });

  test("names a reply that the recording holds in part", async () => {
    const [full, cut] = recordings;
    if (full === undefined || cut === undefined) throw new Error("There are two recordings.");
    const partly: TaskRecording = { ...cut, captures: cut.captures.map((capture) => ({ ...capture, requests: capture.requests.map((hop) => ({ ...hop, received: { state: "outline" } })) })) };
    const { tested } = await testedWith([full, partly], listing(), people, "me-77");
    expect(tested.recordings).toEqual([{ recording: "one", state: "passed", cases: ["one-1"] }, { recording: "two", state: "failed", reasons: ["The recording lacks the full reply to posts."] }]);
  });

  test("drafts a value that is new in every form as a fresh id", () => {
    const ids = ["0f8fad5b-d9cb-469f-a165-70867728950e", "7c9e6679-7425-40de-944b-e07fc1f90ae7"];
    const saved = ids.map((id, index): TaskRecording =>
      visited(`saved-${index}`, `${origin}/home`, [{ ...answered(`${origin}/api/save`, {}, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } }), sent: { state: "complete", text: `kind=post&request=${id}` } }]),
    );
    const given: ToolParts = { ...listing(), operations: { save: { request: `POST ${origin}/api/save`, set: { projection: {}, class: "read", route: "api" } } } };
    expect(draftOf(people, outlineOf(saved), given).document.operations["save"]?.request).toEqual({ body: { kind: "form", fields: { kind: "post", request: "{request}" } }, slots: { request: { from: "unique", as: "uuid" } } });
  });

  test("drafts typed text inside a longer value as an input", () => {
    const searched = ["[typed:1]", "[typed:2]"].map((typed, index) => visited(`search-${index}`, `${origin}/home`, [answered(`${origin}/api/search?q=title:${typed}`, {})]));
    const given: ToolParts = { ...listing(), operations: { search: { request: `GET ${origin}/api/search`, set: { projection: "#", class: "read", route: "api" } } } };
    expect(draftOf(people, outlineOf(searched), given).document.operations["search"]?.request).toEqual({ query: [{ name: "q", value: "title:{q}" }], slots: { q: { from: "input", field: "q" } } });
  });

  test("names a masked value that is equal in every recording", () => {
    const masked = (person: string, id: string) => visited(id, `${origin}/people/${person}`, [answered(`${origin}/api/posts?person=${person}&layout=[value:qwrtz:4]`, {})]);
    const given: ToolParts = { ...listing(), operations: { posts: { request: `GET ${origin}/api/posts`, set: { projection: "#", class: "read", effect: "read", route: "api" } } } };
    expect(draftOf(people, outlineOf([masked("person-31", "one"), masked("person-45", "two")]), given).open).toEqual(["layout of posts is masked and equal in every recording. Allow this field in the app and record once more."]);
  });

  test.each([
    ["an address", "sam@people.example", "user:sam@people.example", ""],
    ["a number", "4711", 4711, ""],
    ["a name of a field", "me-77", { "urn:me-77": true }, ".urn:me-77"],
    ["a name with its account", "urn:li:person:me-77", "(urn:li:person:me-77,1)", ""],
    ["an encoded id", "sam@people.example", "sam%40people.example", ""],
    ["the second place", "me-77", "xme-77,me-77", ""],
  ])("finds the own id that is %s", (_, subject, value, below) => {
    const given: ToolParts = { ...listing(), operations: { posts: { request: `GET ${origin}/api/graphql`, set: { projection: "#", class: "read", route: "api", request: { body: { kind: "json", value: { author: value } } } } } } };
    expect(ownAccountIn(draftOf(people, outlineOf(recordings), given), subject)).toEqual([`posts carries the id of the recording account as a constant in request.body.value.author${below}.`]);
  });

  test("finds the id of the recording account in a constant", () => {
    const own = [visited("own", `${origin}/home`, [answered(`${origin}/api/posts?author=urn:li:person:me-77`, { items: [] })])];
    const given: ToolParts = { ...listing(), operations: { posts: { request: `GET ${origin}/api/posts`, choose: { author: "constant" }, set: { projection: "#/items", class: "read", route: "api" } } } };
    expect(ownAccountIn(draftOf(people, outlineOf(own, "me-77"), given, "me-77"), "me-77")).toEqual(["posts carries the id of the recording account as a constant in request.query.0.value."]);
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
    end: "done",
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
      liveConversation: { request: `GET ${site}/api/conversations/*`, entity: "conversation", set: { projection: liveConversation.projection, class: "read", effect: "read", route: "api", cache: { maxAge: 0 } } },
      composeToken: { request: `GET ${site}/api/compose`, set: { projection: composeToken.projection, class: "read", effect: "read", route: "api" } },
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

describe("a list with numbered pages", () => {
  const origin = "https://shop.example";
  const rows = (first: number, count: number) => Array.from({ length: count }, (_, index) => ({ id: `row-${first + index}` }));
  const pageOf = (query: string, first: number, count: number, extra: Readonly<Record<string, Json>> = {}) => answered(`${origin}/api/orders${query}`, { orders: rows(first, count), ...extra });
  const open: RecipeDocument = {
    ...recipe,
    id: "shop",
    operations: { probe: { origin, method: "GET", path: "/api/status", input: { type: "object" }, projection: "#", output: { schema: { type: "object" } }, effect: "read", class: "read", weight: 1, route: "api" } },
    tools: {},
    auth: { kind: "anonymous", probe: "probe" },
  };
  const orders: ToolParts = {
    name: "list_orders",
    tool: { description: "Lists the orders.", task: { kind: "listPaged", list: "orders" } },
    operations: { orders: { request: `GET ${origin}/api/orders`, set: { projection: "#/orders", class: "read", route: "api" } } },
  };
  const draftedFrom = async (...pages: ReadonlyArray<RecordedHop>) => {
    const { draft, tested } = await testedWith([visited("orders", `${origin}/orders`, pages)], orders, open);
    return { paging: draft.document.operations["orders"]?.paging, query: draft.document.operations["orders"]?.request?.query, slots: draft.document.operations["orders"]?.request?.slots, open: draft.open, states: tested.recordings.map(({ state }) => state), pages: tested.cases.map(({ then = [] }) => then.length + 1) };
  };

  test("is drafted with the offset that grows by the entries that came", async () => {
    expect(await draftedFrom(pageOf("?start=0&count=4&sort=new", 0, 4), pageOf("?start=4&count=4&sort=new", 4, 4), pageOf("?start=8&count=4&sort=new", 8, 0))).toEqual({
      paging: { kind: "offsetCount", offset: "start", count: "count", size: 4, advance: "rows" },
      query: [{ name: "start", value: "{start}" }, { name: "count", value: "{count}" }, { name: "sort", value: "new" }],
      slots: undefined,
      open: [],
      states: ["passed"],
      pages: [3],
    });
  });

  test("keeps the offset on a website that sends half of the size asked for", async () => {
    expect(await draftedFrom(pageOf("?start=0&count=4", 0, 2), pageOf("?start=2&count=4", 2, 2), pageOf("?start=4&count=4", 4, 0))).toMatchObject({ paging: { kind: "offsetCount", size: 4, advance: "rows" }, open: [], states: ["passed"] });
  });

  test.each([0, 1])("is drafted with the number of its page, from page %i on", async (first) => {
    expect(await draftedFrom(pageOf(`?page=${first}&size=2`, 0, 2, { last: first + 1 }), pageOf(`?page=${first + 1}&size=2`, 2, 1, { last: first + 1 }), pageOf(`?page=${first + 2}&size=2`, 3, 0))).toMatchObject({
      paging: { kind: "pageNumber", page: "page", first },
      query: [{ name: "page", value: "{page}" }, { name: "size", value: "2" }],
      open: [],
      states: ["passed"],
      pages: [3],
    });
  });

  test("takes the number from the reply when the reply names it as the next one", async () => {
    expect(await draftedFrom(pageOf("?page=1", 0, 2, { nextPage: 2 }), pageOf("?page=2", 2, 1, { nextPage: null }))).toMatchObject({ paging: { kind: "cursor", next: "#/nextPage", slot: "page" } });
  });

  test("grows by the size on a website that counts hidden entries, in the first recording or a later one", async () => {
    const full = [pageOf("?start=0&count=4", 0, 4), pageOf("?start=4&count=4", 4, 4)];
    const hidden = [pageOf("?start=0&count=4", 0, 4), pageOf("?start=4&count=4", 4, 3), pageOf("?start=8&count=4", 7, 1), pageOf("?start=12&count=4", 8, 0)];
    const recordings = [visited("full", `${origin}/orders`, full), visited("hidden", `${origin}/orders`, hidden)];
    const { draft, tested } = await testedWith(recordings, orders, open);
    expect(draft.document.operations["orders"]?.paging).toEqual({ kind: "offsetCount", offset: "start", count: "count", size: 4, advance: "size" });
    expect(tested.recordings.map(({ state }) => state)).toEqual(["passed", "passed"]);
  });

  test.each([
    ["the page numbers", ["", "?page=2", "?page=3"], { kind: "pageNumber", page: "page", first: 1, omitFirst: true }],
    ["the page numbers from 0", ["", "?page=1", "?page=2"], { kind: "pageNumber", page: "page", first: 0, omitFirst: true }],
    ["the offset", ["?count=2", "?count=2&start=2", "?count=2&start=4"], { kind: "offsetCount", offset: "start", count: "count", size: 2, advance: "rows", omitFirst: true }],
  ] as const)("leaves %s out of the first request, as the website does", async (_, [one, two, last], paging) => {
    expect(await draftedFrom(pageOf(one, 0, 2), pageOf(two, 2, 2), pageOf(last, 4, 0))).toMatchObject({ paging, open: [], states: ["passed"], pages: [3] });
  });

  test("sends the number in the first request once a recording shows both forms, and passes both recordings", async () => {
    const bare = visited("bare", `${origin}/orders`, [pageOf("", 0, 2), pageOf("?page=2", 2, 2)]);
    const numbered = visited("numbered", `${origin}/orders`, [pageOf("?page=1", 0, 2), pageOf("?page=2", 2, 2)]);
    const { draft, tested } = await testedWith([bare, numbered], orders, open);
    expect(draft.document.operations["orders"]?.paging).toEqual({ kind: "pageNumber", page: "page", first: 1 });
    expect(tested.recordings).toEqual([{ recording: "bare", state: "passed", cases: [] }, { recording: "numbered", state: "passed", cases: ["numbered-1"] }]);
    expect(tested.cases.map(({ id }) => id)).toEqual(["numbered-1"]);
    const wrong = visited("wrong", `${origin}/orders`, [pageOf("?sort=new", 0, 2)]);
    expect((await testedWith([bare, numbered, wrong], { ...orders, operations: { orders: { request: `GET ${origin}/api/orders`, set: { projection: "#/orders", class: "read", route: "api", request: { query: [{ name: "page", value: "{page}" }] } } } } }, open)).tested.recordings.at(-1)).toMatchObject({ state: "failed" });
  });

  test.each([
    ["another person", "?person=1", "?person=2"],
    ["another search", "?page=1&words=red-1", "?page=2&words=blue-2"],
    ["the page before", "?page=3", "?page=2"],
  ])("takes %s for no next page", (_, one, two) => {
    expect(outlineOf([visited("orders", `${origin}/orders`, [pageOf(one, 0, 2), pageOf(two, 2, 2)])]).map(({ paging }) => paging)).toEqual([undefined]);
  });
});

describe("a value that only a live message holds", () => {
  const chat = "https://chat.example";
  const sent = (id: string, room: string): TaskRecording => ({
    id,
    end: "done",
    captures: [
      {
        at: 1_000,
        action: { kind: "navigate", address: `${chat}/home` },
        requests: [{ kind: "WebSocket", address: null, status: null }, { ...answered(`${chat}/api/rooms?room=${room}`, { rows: [] }), at: 3_000, until: 3_100 }],
        messages: [{ at: 2_000, received: { state: "complete", text: JSON.stringify({ room: { id: room } }) } }],
      },
    ],
  });
  const given: ToolParts = { name: "room", tool: { description: "Reads a room.", task: { kind: "single", operation: "room" } }, operations: { room: { request: `GET ${chat}/api/rooms`, set: { projection: "#/rows", class: "read", effect: "read", route: "api" } } } };

  const emptyList = "The list of room is empty in every recording, so its schema takes any object as an entry.";

  test("is an input with its reason, and the socket is no request of the draft", () => {
    const outline = outlineOf([sent("one", "room-81"), sent("two", "room-92")]);
    expect(outline.map(({ id }) => id)).toEqual([`GET ${chat}/api/rooms`]);
    const draft = draftOf(recipe, outline, given);
    expect(draft.document.operations["room"]?.request?.slots).toEqual({ room: { from: "input", field: "room" } });
    expect(draft.open).toEqual(["room of room comes from a live message, and a recipe reads no live message. It is drafted as an input.", emptyList]);
  });

  test("stays unexplained when the message came after the request", () => {
    const late = [sent("one", "room-81"), sent("two", "room-92")].map((recording) => ({ ...recording, captures: recording.captures.map((capture) => ({ ...capture, messages: (capture.messages ?? []).map((message) => ({ ...message, at: 9_000 })) })) }));
    expect(draftOf(recipe, outlineOf(late), given).open).toEqual(["room of room differs between the recordings and appears in no address, typed text or earlier reply. It is drafted as an input.", emptyList]);
  });
});

describe("the times of a recording", () => {
  const read = (id: string, conversation: string, at: number, requests: ReadonlyArray<RecordedHop>, states: NonNullable<TaskRecording["states"]> = []): TaskRecording => ({
    id,
    end: "done",
    captures: [{ at, action: { kind: "navigate", address: `${site}/inbox/${conversation}` }, requests }],
    states,
  });
  const thread = (conversation: string) => answered(`${site}/api/conversations/${conversation}/messages`, { account: "a", messages: messages(conversation, 1, 2, false), next: null, end: true });
  const quick = read("quick", "c-1", 1_000, [{ ...thread("c-1"), at: 1_200, until: 2_000 }]);
  const lost: RecordedHop = { ...thread("c-3"), status: null, received: { state: "unavailable" }, at: 10_200, until: 10_300 };
  const late = { ...thread("c-3"), at: 130_500, until: 131_000 };
  const offline = { kind: "offline", at: 10_250, until: 130_250 } as const;
  const given = parts({ paging: { kind: "nextLink", next: "#/next", values: ["after"] } });

  test("name two minutes without internet and leave them out of the recipe", async () => {
    const recordings = [quick, read("outage", "c-3", 10_000, [lost, late], [offline])];
    const { draft, tested } = await testedWith(recordings, given);
    expect(unevenIn(draft, recordings)).toEqual(["listMessages took 1 s in quick and 121 s in outage. The internet was gone for 120 s of it."]);
    expect(tested.recordings.map(({ state }) => state)).toEqual(["passed", "passed"]);
    const steady = await testedWith([quick, read("outage", "c-3", 10_000, [{ ...thread("c-3"), at: 10_200, until: 11_000 }])], given);
    expect(draft.document).toEqual(steady.draft.document);
  });

  test("say that nothing explains a slow answer", async () => {
    const recordings = [quick, read("late", "c-3", 10_000, [late], [{ kind: "offline", at: 1_000, until: 2_000 }])];
    expect(unevenIn((await testedWith(recordings, given)).draft, recordings)).toEqual(["listMessages took 1 s in quick and 121 s in late. Nothing in the recording explains it."]);
  });

  test("name the seconds that the website took to answer", async () => {
    const recordings = [quick, read("slow", "c-3", 10_000, [{ ...thread("c-3"), at: 10_200, until: 40_200 }])];
    expect(unevenIn((await testedWith(recordings, given)).draft, recordings)).toEqual(["listMessages took 1 s in quick and 30 s in slow. The website took 30 s to answer."]);
  });

  test.each([
    ["the share alone", 300, 1_500],
    ["the seconds alone", 10_000, 13_000],
  ])("stay out while only %s is large", async (_, short, long) => {
    const recordings = [read("one", "c-1", 0, [{ ...thread("c-1"), at: 0, until: short }]), read("two", "c-3", 0, [{ ...thread("c-3"), at: 0, until: long }])];
    expect(unevenIn((await testedWith(recordings, given)).draft, recordings)).toEqual([]);
  });

  test("keep a lost change as a request that nobody may repeat", async () => {
    const sent = answered(`${site}/api/likes`, { ok: true }, { method: "POST", sent: { post: "post-9" } });
    const liking: ToolParts = { name: "like", tool: { description: "Likes a post.", task: { kind: "single", operation: "like" } }, operations: { like: { request: `POST ${site}/api/likes`, set: { projection: "#", class: "read", route: "api", effect: "read" } } } };
    const { tested } = await testedWith([read("twice", "c-1", 0, [{ ...sent, status: null, received: { state: "unavailable" } }, sent])], liking);
    expect(tested.recordings.map(({ state }) => state)).toEqual(["failed"]);
  });

  test("show steps and states in one order", () => {
    expect(timelineOf(read("outage", "c-3", 10_000, [lost, late], [{ kind: "waiting", at: 131_500, until: 140_000, reason: "The list fills slowly." }, offline]))).toEqual([
      { at: 10_000, until: 131_000, step: "navigate" },
      { at: 10_250, until: 130_250, state: "offline" },
      { at: 131_500, until: 140_000, state: "waiting", reason: "The list fills slowly." },
    ]);
  });
});

describe("a website without a recipe", () => {
  const origin = "https://trains.example";
  const station = (id: string, name: string) => visited(id, `${origin}/stations/${name}`, [answered(`${origin}/api/me`, { user: { id: "rider-5" } }, { headers: { "x-csrf": "[cookie:sid:raw]" } }), answered(`${origin}/api/notices`, { notices: [] }), answered(`${origin}/api/stations/${name}/trains`, { trains: [{ line: "S1" }] })]);
  const recordings = [station("one", "north-1"), station("two", "south-2")];
  const given: ToolParts = {
    name: "trains_list",
    tool: { description: "Lists the next trains of a station.", task: { kind: "single", operation: "trains" } },
    operations: { trains: { request: `GET ${origin}/api/stations/*/trains`, set: { projection: { trains: "#/trains" }, class: "read", route: "api" } } },
  };
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4Z"/></svg>';
  const me = `GET ${origin}/api/me`;

  test("starts with the request that names the account and with the look of its page", async () => {
    const outline = outlineOf(recordings, "rider-5");
    expect(probesIn(outline, "rider-5")).toEqual([me]);
    const started = startedRecipe(outline, { id: "trains", name: "Trains", probe: me, recordings: [...recordings, { ...visited("look", origin, [], "interrupted"), look: { icon, themeColor: "#123ABC" } }] }, "rider-5");
    if (started === undefined) throw new Error("The recipe starts.");
    expect(started).toMatchObject({ logo: icon, document: { brandColor: "#123ABC", auth: { kind: "browserSession", derived: { sid: { cookie: "sid", transform: "raw" } } }, operations: { probe: { subject: "#/user/id" } } } });
    const { tested } = await testedWith(recordings, given, started.document, "rider-5");
    expect(tested.recordings.map(({ state }) => state)).toEqual(["passed", "passed"]);
  });

  test("starts without an account and with a neutral look", async () => {
    const status = (id: string, name: string): TaskRecording => visited(id, `${origin}/stations/${name}`, [answered(`${origin}/api/status`, { open: true }), answered(`${origin}/api/stations/${name}/trains`, { trains: [{ line: "S1" }] })]);
    const open = [status("one", "north-1"), status("two", "south-2")];
    const outline = outlineOf(open);
    expect(probesIn(outline)).toEqual([`GET ${origin}/api/status`]);
    const started = startedRecipe(outline, { id: "trains", name: "Trains", probe: `GET ${origin}/api/status`, recordings: open.map((recording) => ({ ...recording, look: { icon: '<svg onload="x()"/>', themeColor: "red" } })) });
    if (started === undefined) throw new Error("The recipe starts.");
    expect(started.document.auth).toEqual({ kind: "anonymous", probe: "probe" });
    expect(started.document.brandColor).toMatch(/^#[0-9A-F]{6}$/u);
    expect(checkLogo(new TextEncoder().encode(started.logo))).toEqual([]);
    const draft = draftOf(started.document, outline, given);
    const tested = await Effect.runPromise(testedDraft(draft, given, open));
    expect(Result.isSuccess(tested) ? tested.success.recordings.map(({ state }) => state) : tested.failure).toEqual(["passed", "passed"]);
  });

  test("takes no request that differs between the recordings as the one that names the account", () => {
    expect(startedRecipe(outlineOf(recordings, "rider-5"), { id: "trains", name: "Trains", probe: `GET ${origin}/api/stations/*/trains`, recordings }, "rider-5")).toBeUndefined();
  });
});
