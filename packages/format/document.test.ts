import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Result, Schema } from "effect";
import { authorshipOf, RecipeDocument, validateRecipe } from "./document.ts";

type Node = { [name: string]: unknown };

const source = readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url));
const openSource = readFileSync(new URL("../../fixtures/site/open/recipe.json", import.meta.url));
const writeTools = (...roles: ReadonlyArray<string>) => ["send_message", "post_message"].flatMap((tool) => roles.map((role) => `/tools/${tool}/task/${role}`));
const encode = (text: string) => new TextEncoder().encode(text);

const messageFields = { id: { type: "string", minLength: 1 }, text: { type: "string" }, sentAt: { type: "string" }, author: { type: "object", properties: { id: { type: "string" }, name: { type: ["string", "null"] } }, required: ["id", "name"] }, direction: { type: ["string", "null"] } };

const editing = (base: Uint8Array) => (...edits: ReadonlyArray<readonly [ReadonlyArray<string>, unknown]>) => {
  const document = JSON.parse(new TextDecoder().decode(base)) as Node;
  for (const [path, value] of edits) {
    const parent = path.slice(0, -1).reduce((node, key) => node[key] as Node, document);
    const last = path.at(-1) ?? "";
    if (value === undefined) delete parent[last];
    else parent[last] = structuredClone(value);
  }
  return encode(JSON.stringify(document));
};
const edited = editing(source);
const openEdited = editing(openSource);

const refusalsOf = (bytes: Uint8Array) => Result.match(validateRecipe(bytes), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ declaration, field, pointer }) => ({ declaration, field, pointer })) });
const pointersOf = (bytes: Uint8Array) => refusalsOf(bytes).map(({ pointer }) => pointer);

describe("validateRecipe", () => {
  test("accepts the fixture recipe, normalizes origins and hints at a core type", () => {
    const recipe = Result.getOrThrow(validateRecipe(source));
    expect(recipe.operations.get("findConversation")?.origin).toBe("http://127.0.0.1:8787");
    expect(recipe.hints.map(({ declaration, pointer, core }) => ({ declaration, pointer, core }))).toEqual([{ declaration: "entities.message", pointer: "/entities/message", core: "Message" }]);
  });

  test("keeps the hint away from an entity mapped to core@1", () => {
    const named = editing(encode(source.toString().replaceAll('"id": { "type": "string" }', '"id": { "type": "string", "minLength": 1 }')));
    const mapped = named([["entities", "message", "core"], "Message"], [["entities", "message", "schema"], { type: "object", properties: messageFields, required: ["id", "sentAt", "text"] }]);
    expect(Result.getOrThrow(validateRecipe(mapped)).hints).toEqual([]);
  });

  test("accepts an entity mapped to core@1 with further fields of its own, and refuses a missing, an optional and a differently typed core field", () => {
    const mapped = (core: string, properties: Node, required: ReadonlyArray<string>) => {
      const recipe = validateRecipe(edited([["entities", "mapped"], { core, key: "id", class: "cache", maxAge: 0, schema: { type: "object", properties: { id: { type: "string", minLength: 1 }, ...properties }, required } }]));
      return Result.match(recipe, { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => [pointer, /at (\S+): /u.exec(reason)?.[1]]) });
    };
    const text = { type: "string" };
    const at = (place: string) => ["/entities/mapped/core", place];
    expect({
      person: mapped("Person", { name: text, headline: text }, ["id", "name"]),
      nameless: mapped("Person", { headline: text }, ["id"]),
      optional: mapped("Person", { name: text }, ["id"]),
      handle: mapped("Person", { name: text, handle: { type: "integer" } }, ["id", "name"]),
      message: mapped("Message", { text, sentAt: text, direction: text }, ["id", "sentAt", "text"]),
      numeric: mapped("Message", { text, sentAt: { type: "integer" } }, ["id", "sentAt", "text"]),
      attached: mapped("Post", { text, publishedAt: text, attachments: { type: "array", items: { type: "object", properties: { id: { type: "string", minLength: 1 }, mediaType: text, preview: text }, required: ["id", "mediaType"] } } }, ["id", "publishedAt", "text"]),
    }).toEqual({
      person: [],
      nameless: [at("/required")],
      optional: [at("/required")],
      handle: [at("/properties/handle/type")],
      message: [],
      numeric: [at("/properties/sentAt/type")],
      attached: [],
    });
  });

  test("accepts a recipe of 1,000,000 bytes and refuses a larger one by its size in bytes alone", () => {
    const sized = (size: number, text = source.toString()) => validateRecipe(encode(text.padEnd(size)));
    const reasons = (result: ReturnType<typeof validateRecipe>) => Result.match(result, { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => ({ pointer, reason })) });
    const above = [{ pointer: "", reason: "the recipe has 1000001 bytes, above the limit of 1000000 bytes" }];
    expect({ atLimit: reasons(sized(1_000_000)), above: reasons(sized(1_000_001)), aboveAndBroken: reasons(sized(1_000_000, "é")) }).toEqual({ atLimit: [], above, aboveAndBroken: above });
  });

  test("checks the source before decoding and names the place", () => {
    const text = source.toString().replace('"name": "Fixture site",', '"name": "Fixture site", "name": "Again",');
    expect(refusalsOf(encode(text))).toEqual([{ declaration: "recipe", field: "name", pointer: "/name" }]);
    expect(Result.match(validateRecipe(encode(text)), { onSuccess: () => "", onFailure: ([first]) => first.reason })).toMatch(/^duplicateName at line 5, column \d+$/u);
  });

  test("refuses another format version and a task kind or paging kind outside the closed sets", () => {
    expect(pointersOf(edited([["version"], 2]))).toEqual(["/version"]);
    const reasonsOf = (bytes: Uint8Array) => Result.match(validateRecipe(bytes), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => ({ pointer, reason })) });
    const [task] = reasonsOf(edited([["tools", "whoami", "task"], { kind: "fanOut", operation: "session" }]));
    expect(task?.pointer).toBe("/tools/whoami/task");
    for (const kind of ["single", "lookupThenRead", "listPaged", "listThenDetail", "tokenThenWrite"]) expect(task?.reason).toContain(`"${kind}"`);
    const [paging] = reasonsOf(edited([["operations", "listConversations", "paging"], { kind: "linkHeader", next: "#/next" }]));
    expect(paging?.pointer).toBe("/operations/listConversations/paging");
    for (const kind of ["cursor", "offsetCount", "pageNumber", "nextLink"]) expect(paging?.reason).toContain(`"${kind}"`);
  });

  test("refuses reserved events, an undeclared member and a transform outside the fixed list", () => {
    const refusals = Result.match(validateRecipe(edited([["events"], {}], [["operations", "session", "retries"], 2], [["auth", "derived", "csrf", "transform"], "trim"])), {
      onSuccess: () => [],
      onFailure: (failure) => failure.map(({ pointer, reason }) => ({ pointer, reason })),
    });
    expect(refusals.map(({ pointer }) => pointer).toSorted()).toEqual(["/auth/derived/csrf/transform", "/events", "/operations/session/retries"]);
    expect(refusals.find(({ pointer }) => pointer === "/events")?.reason).toBe("events is reserved in format version 1");
  });

  test("accepts a brandColor of six hex digits in either case and refuses every other spelling", () => {
    for (const colour of ["#aB12cD", "#000000", "#FFFFFF"]) expect(pointersOf(edited([["brandColor"], colour]))).toEqual([]);
    for (const colour of [undefined, "#abc", "#aabbccdd", "#gg0000", "aB12cD", "red", "rgb(0, 0, 0)"]) {
      expect({ colour, pointers: pointersOf(edited([["brandColor"], colour])) }).toEqual({ colour, pointers: ["/brandColor"] });
    }
  });

  test("refuses a cookie-derived slot outside a header", () => {
    const bytes = edited(
      [["operations", "sendMessage", "request", "headers"], { "x-account": "{subject}" }],
      [["operations", "sendMessage", "request", "body", "value"], { text: "{text}", token: "{token}", csrf: "{csrf}" }],
    );
    expect(refusalsOf(bytes)).toEqual([{ declaration: "operations.sendMessage.request", field: "csrf", pointer: "/operations/sendMessage/request/body/value/csrf" }]);
    expect(pointersOf(edited([["operations", "sendMessage", "path"], "/api/conversations/{csrf}/messages"]))).toEqual(["/operations/sendMessage/path", "/operations/sendMessage/request/slots/conversation"]);
  });

  test("refuses a tool name that starts like the actions of OwnMCP, and accepts one that only holds the word", () => {
    const { whoami } = (JSON.parse(source.toString()) as { tools: Node }).tools;
    const refusals = (name: string) => Result.match(validateRecipe(edited([["tools", name], whoami])), { onSuccess: () => [], onFailure: (found) => found.map(({ pointer, reason }) => ({ pointer, reason })) });
    expect([refusals("ownmcp_client_grant"), refusals("my_ownmcp_tool"), refusals("ownmcp")]).toEqual([
      [{ pointer: "/tools/ownmcp_client_grant", reason: "ownmcp_client_grant starts with ownmcp_, which is reserved for the actions of OwnMCP itself" }],
      [],
      [],
    ]);
  });

  test("refuses the reserved write controls as declared input names", () => {
    const input = { type: "object", properties: { conversation: { type: "string" }, text: { type: "string" }, intentId: { type: "string" }, repeatOf: { type: "string" } }, required: ["conversation", "text"] };
    expect(refusalsOf(edited([["operations", "sendMessage", "input"], input]))).toEqual([
      { declaration: "operations.sendMessage.input", field: "intentId", pointer: "/operations/sendMessage/input/properties/intentId" },
      { declaration: "operations.sendMessage.input", field: "repeatOf", pointer: "/operations/sendMessage/input/properties/repeatOf" },
    ]);
  });

  test("refuses fresh as a declared input name of a read, because a call carries fresh as a control", () => {
    const input = { type: "object", properties: { id: { type: "string" }, fresh: { type: "boolean" } }, required: ["id"] };
    expect(refusalsOf(edited([["operations", "getConversation", "input"], input]))).toEqual([{ declaration: "operations.getConversation.input", field: "fresh", pointer: "/operations/getConversation/input/properties/fresh" }]);
  });

  test("refuses references between operations, tools, entities, roles and limits that do not resolve", () => {
    expect(
      pointersOf(
        edited(
          [["tools", "whoami", "task", "operation"], "missing"],
          [["operations", "session", "class"], "bulk"],
          [["operations", "session", "route"], "web"],
          [["operations", "readConversation", "output", "entity"], "thread"],
          [["operations", "sendMessage", "request", "slots", "text"], { from: "input", field: "body" }],
          [["operations", "sendMessage", "request", "slots", "csrf"], { from: "auth", value: "xsrf" }],
          [["views", "post"], { html: "<p>{{ title }}</p>", bindings: { title: "#/title" } }],
        ),
      ),
    ).toEqual([
      "/operations/session/class",
      "/operations/session/route",
      "/operations/readConversation/output/entity",
      "/operations/sendMessage/request/slots/text/field",
      "/operations/sendMessage/request/slots/csrf/value",
      "/tools/whoami/task/operation",
      "/views/post",
    ]);
  });

  test("refuses script, an inline handler and a remote style in a view, a placeholder without a binding and a binding without a placeholder", () => {
    const viewed = (view: Node) => pointersOf(edited([["views", "conversation"], view]));
    const bindings = { title: "#/title" };
    expect({
      bound: viewed({ html: "<p>{{ title }}</p>", css: "p { color: var(--ink) }", bindings }),
      script: viewed({ html: "<script>alert(1)</script>" }),
      handler: viewed({ html: '<p onclick="alert(1)">{{ title }}</p>', bindings }),
      remote: viewed({ html: "<p>{{ title }}</p>", css: "p { background: url(https://example.com/a.png) }", bindings }),
      unbound: viewed({ html: "<p>{{ title }} {{ peer }}</p>", bindings }),
      unread: viewed({ html: "<p>{{ title }}</p>", bindings: { ...bindings, peer: "#/id" } }),
    }).toEqual({
      bound: [],
      script: ["/views/conversation/html"],
      handler: ["/views/conversation/html"],
      remote: ["/views/conversation/css"],
      unbound: ["/views/conversation/html"],
      unread: ["/views/conversation/bindings/peer"],
    });
  });

  test("refuses a view that shows a field the entity does not declare, and accepts an optional one", () => {
    const shown = (fragment: string) => refusalsOf(edited([["views", "conversation"], { html: "<p>{{ title }}</p>", bindings: { title: fragment } }]));
    const refused = [{ declaration: "views.conversation.bindings", field: "title", pointer: "/views/conversation/bindings/title" }];
    expect({ required: shown("#/id"), optional: shown("#/title"), undeclared: shown("#/subject"), below: shown("#/title/text") }).toEqual({ required: [], optional: [], undeclared: refused, below: refused });
  });

  test("refuses a field that an entity or its view reads and an operation returns with another type, at its place in that operation", () => {
    const returned = (id: string, place: ReadonlyArray<string>, schema: unknown) => pointersOf(edited([["operations", id, "output", "schema", ...place], schema]));
    const nullable = { type: ["string", "null"] };
    expect({
      described: returned("listMessages", ["items", "properties", "text"], { type: "string", description: "The text of the message." }),
      text: returned("listMessages", ["items", "properties", "text"], nullable),
      author: returned("listMessages", ["items", "properties", "author", "properties", "id"], { type: "integer" }),
      referenced: returned("getConversation", ["$defs", "Message", "properties", "direction"], { type: "integer" }),
      textAndView: returned("listConversations", ["items", "properties", "title"], nullable),
      legacy: returned("getConversation", ["properties", "legacyId"], { type: "integer" }),
      textForObject: returned("listMessages", ["items", "properties", "author"], { type: "string" }),
      listForObject: returned("listMessages", ["items", "properties", "author"], { type: "array", items: { type: "string" } }),
    }).toEqual({
      described: [],
      text: ["/operations/listMessages/output/schema/items/properties/text"],
      author: ["/operations/listMessages/output/schema/items/properties/author/properties/id"],
      referenced: ["/operations/getConversation/output/schema/$defs/Message/properties/direction"],
      textAndView: ["/operations/listConversations/output/schema/items/properties/title"],
      legacy: ["/operations/getConversation/output/schema/properties/legacyId"],
      textForObject: ["/operations/listMessages/output/schema/items/properties/author"],
      listForObject: ["/operations/listMessages/output/schema/items/properties/author"],
    });
  });

  test("accepts an operation whose every value of a field fits the entity, and refuses a wider or an undecided one", () => {
    const compared = (read: unknown, returned: unknown) =>
      pointersOf(
        edited(
          [["entities", "message", "schema", "properties", "note"], read],
          [["entities", "message", "authorName"], "#/note"],
          [["operations", "listMessages", "output", "schema", "items", "properties", "note"], returned],
        ),
      );
    const text = { type: "string" };
    const nullable = { type: ["string", "null"] };
    const listed = { type: "string", enum: ["in", "out"] };
    const filled = { type: "string", minLength: 1 };
    const refused = ["/operations/listMessages/output/schema/items/properties/note"];
    expect({
      neverNull: compared(nullable, text),
      listed: compared(text, listed),
      filled: compared(text, filled),
      sometimesNull: compared(text, nullable),
      unlisted: compared(listed, text),
      sometimesEmpty: compared(filled, text),
      undecided: compared({ type: "string", enum: ["", "a", "b", "z", "0"] }, { type: "string", maxLength: 1 }),
    }).toEqual({ neverNull: [], listed: [], filled: [], sometimesNull: refused, unlisted: refused, sometimesEmpty: refused, undecided: refused });
  });

  test("refuses a field that an entity or its view reads and no operation returns, and accepts one that a single operation leaves out", () => {
    const text = { type: "string" };
    const unsent = (entity: string, ...reading: ReadonlyArray<readonly [ReadonlyArray<string>, unknown]>) => pointersOf(edited([["entities", entity, "schema", "properties", "note"], text], ...reading));
    const unused = { schema: { type: "object", properties: { id: text, note: text }, required: ["id"] }, key: "id", class: "cache", maxAge: 0, text: ["#/note"] };
    expect({
      leftOut: pointersOf(edited([["operations", "listMessages", "output", "schema", "items", "properties", "author"], undefined])),
      unread: unsent("message"),
      author: unsent("message", [["entities", "message", "author"], "#/note"]),
      authorName: unsent("message", [["entities", "message", "authorName"], "#/note"]),
      direction: unsent("message", [["entities", "message", "direction", "at"], "#/note"]),
      text: unsent("message", [["entities", "message", "text"], ["#/text", "#/note"]]),
      legacy: unsent("message", [["entities", "message", "legacy"], "note"]),
      view: unsent("conversation", [["views", "conversation", "bindings", "title"], "#/note"]),
      unused: pointersOf(edited([["entities", "unused"], unused])),
    }).toEqual({
      leftOut: [],
      unread: [],
      author: ["/entities/message/author"],
      authorName: ["/entities/message/authorName"],
      direction: ["/entities/message/direction/at"],
      text: ["/entities/message/text/1"],
      legacy: ["/entities/message/legacy"],
      view: ["/views/conversation/bindings/title"],
      unused: [],
    });
  });

  test("refuses a role output read by a role that does not follow it, and a role with the wrong effect", () => {
    expect(refusalsOf(edited([["tools", "whoami", "task"], { kind: "single", operation: "readConversation" }]))).toEqual([
      { declaration: "tools.whoami.task", field: "operation", pointer: "/tools/whoami/task/operation" },
      { declaration: "tools.whoami.task", field: "operation", pointer: "/tools/whoami/task/operation" },
    ]);
    expect(pointersOf(edited([["operations", "readConversation", "request", "slots", "id", "field"], "title"]))).toEqual(["/tools/read_conversation/task/read"]);
    expect(pointersOf(edited([["tools", "read_conversation", "task"], { kind: "lookupThenRead", lookup: "readConversation", read: "findConversation" }]))).toEqual(["/tools/read_conversation/task/lookup"]);
    expect(pointersOf(edited([["tools", "send_message", "task"], { kind: "tokenThenWrite", live: "liveConversation", token: "sendMessage", write: "composeToken" }]))).toEqual([
      "/tools/send_message/task/token",
      "/tools/send_message/task/token",
      "/tools/send_message/task/token",
      "/tools/send_message/task/token",
      "/tools/send_message/task/write",
      "/tools/send_message/task/live",
    ]);
    expect(pointersOf(edited([["tools", "list_conversations", "task", "list"], "session"]))).toEqual(["/tools/list_conversations/task/list"]);
  });

  test("requires the live read of tokenThenWrite to return an entity that the write invalidates", () => {
    expect(pointersOf(edited([["tools", "send_message", "task", "live"], "session"]))).toEqual(["/tools/send_message/task/live"]);
    expect(pointersOf(edited([["operations", "sendMessage", "invalidates"], [{ entity: "message", key: "conversation" }]]))).toEqual(writeTools("live"));
    expect(pointersOf(edited([["tools", "send_message", "task", "live"], undefined]))).toEqual(["/tools/send_message/task/live"]);
  });

  test("binds the live read to the conversation the write invalidates through the same input in a path or query slot", () => {
    const live = (...edits: ReadonlyArray<readonly [ReadonlyArray<string>, unknown]>) => pointersOf(edited(...edits.map(([path, value]) => [["operations", "liveConversation", ...path], value] as const)));
    expect(live([["path"], "/api/conversations/other"], [["request"], undefined])).toEqual(writeTools("live"));
    expect(
      live(
        [["input"], { type: "object", properties: { otherConversation: { type: "string" } }, required: ["otherConversation"] }],
        [["path"], "/api/conversations/{other}"],
        [["request"], { slots: { other: { from: "input", field: "otherConversation" } } }],
      ),
    ).toEqual(writeTools("live"));
    expect(live([["path"], "/api/conversations/current"], [["request", "headers"], { "x-conversation": "{conversation}" }])).toEqual(writeTools("live"));
    expect(live([["input", "properties", "conversation"], { type: "string", minLength: 1 }])).toEqual(writeTools("token", "write", "live"));
    expect(live([["path"], "/api/conversation"], [["request", "query"], [{ name: "id", value: "{conversation}" }]])).toEqual([]);
  });

  test("requires the live read to bypass the mirror", () => {
    const reasons = (cache: unknown) =>
      Result.match(validateRecipe(edited([["operations", "liveConversation", "cache"], cache])), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => `${pointer} ${reason}`) });
    const bypass = writeTools("live").map((pointer) => `${pointer} the live read declares cache maxAge 0, so the mirror never answers it`);
    expect(reasons({ maxAge: 60 })).toEqual(bypass);
    expect(reasons(undefined)).toEqual(bypass);
  });

  test("refuses a cache on a read the mirror cannot answer: a lookup's read, a detail, and a single read whose slots take no entity key from the input", () => {
    const reasons = (...edits: ReadonlyArray<readonly [ReadonlyArray<string>, unknown]>) =>
      Result.match(validateRecipe(edited(...edits)), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => `${pointer} ${reason}`) });
    const cached = (id: string) => [["operations", id, "cache"], { maxAge: 60 }] as const;
    expect(reasons(cached("readConversation"))).toEqual(["/tools/read_conversation/task/read readConversation declares a cache, and the mirror answers only the operation of a single tool"]);
    expect(reasons(cached("conversationDetail"))).toEqual(["/tools/list_conversation_details/task/detail conversationDetail declares a cache, and the mirror answers only the operation of a single tool"]);
    const otherKey = [
      [["operations", "getConversation", "input"], { type: "object", properties: { other: { type: "string" } }, required: ["other"] }],
      [["operations", "getConversation", "request", "slots", "id"], { from: "input", field: "other" }],
    ] as const;
    expect(reasons(cached("getConversation"), ...otherKey)).toEqual(["/tools/get_conversation/task/operation getConversation is cached, so a request slot takes the key of its entity from the input"]);
    expect(reasons(cached("getConversation"), [["operations", "getConversation", "request", "headers"], { "x-conversation": "{id}" }], [["operations", "getConversation", "path"], "/api/conversations/current"])).toEqual([]);
    expect(
      reasons(cached("getConversation"), [["operations", "getConversation", "method"], "POST"], [["operations", "getConversation", "path"], "/api/conversations/lookup"], [["operations", "getConversation", "request", "body"], { kind: "json", value: { id: "{id}" } }]),
    ).toEqual([]);
    expect(reasons(cached("getConversation"), [["operations", "getConversation", "path"], "/api/conversation"], [["operations", "getConversation", "request", "query"], [{ name: "id", value: "{id}" }]])).toEqual([]);
    expect(reasons([["operations", "getConversation", "cache"], undefined], [["operations", "getConversation", "output", "entity"], undefined])).toEqual([]);
  });

  test("refuses a cache on a single read whose request takes an input field besides the entity key, because the key names no variant", () => {
    const reasons = (...edits: ReadonlyArray<readonly [ReadonlyArray<string>, unknown]>) =>
      Result.match(validateRecipe(edited(...edits)), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => `${pointer} ${reason}`) });
    const localized = [
      [["operations", "getConversation", "input"], { type: "object", properties: { id: { type: "string" }, locale: { type: "string" } }, required: ["id", "locale"] }],
      [["operations", "getConversation", "request", "query"], [{ name: "locale", value: "{locale}" }]],
      [["operations", "getConversation", "request", "slots", "locale"], { from: "input", field: "locale" }],
      [["tools", "get_conversation", "inputDependent"], ["title"]],
    ] as const;
    expect(reasons(...localized)).toEqual(["/tools/get_conversation/task/operation getConversation is cached, so its request takes no input field but the key id"]);
    expect(reasons(...localized, [["operations", "getConversation", "cache"], { maxAge: 0 }])).toEqual([]);
  });

  test("refuses two cached single tools that read one entity with different requests, and names both tools", () => {
    const document = JSON.parse(source.toString()) as Node;
    const operations = document["operations"] as Node;
    const english = operations["getConversation"] as Node;
    const localized = (locale: string): Node => ({ ...english, request: { ...(english["request"] as Node), query: [{ name: "locale", value: locale }] } });
    operations["getConversation"] = localized("en");
    operations["getConversationDe"] = localized("de");
    const tools = document["tools"] as Node;
    tools["get_conversation_de"] = { description: "Reads a conversation in German.", task: { kind: "single", operation: "getConversationDe" } };
    const reasons = (bytes: Uint8Array) => Result.match(validateRecipe(bytes), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => `${pointer} ${reason}`) });
    expect(reasons(encode(JSON.stringify(document)))).toEqual([
      "/tools/get_conversation_de/task/operation the cached tools get_conversation and get_conversation_de read the entity conversation with different requests, so one stored answer of conversation would serve both",
    ]);
    operations["getConversationDe"] = { ...localized("de"), cache: { maxAge: 0 } };
    expect(reasons(encode(JSON.stringify(document)))).toEqual([]);
  });

  test("accepts two cached single tools whose requests differ only in the spelling of the origin or the order of the slots", () => {
    const original = (JSON.parse(source.toString()) as Node)["operations"] as Node;
    const english = original["getConversation"] as Node;
    const twins = (first: Node, second: Node) => {
      const document = JSON.parse(source.toString()) as Node;
      const operations = document["operations"] as Node;
      operations["getConversation"] = { ...english, ...first };
      operations["getConversationTwin"] = { ...english, ...second };
      (document["tools"] as Node)["get_conversation_twin"] = { description: "Reads a conversation again.", task: { kind: "single", operation: "getConversationTwin" } };
      return Result.match(validateRecipe(encode(JSON.stringify(document))), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => `${pointer} ${reason}`) });
    };
    expect(twins({ origin: "http://127.0.0.1:8787" }, { origin: "http://127.0.0.1:8787/" })).toEqual([]);
    const slots = { id: { from: "input", field: "id" }, echo: { from: "input", field: "id" } };
    const query = [{ name: "id", value: "{echo}" }];
    expect(twins({ request: { query, slots } }, { request: { query, slots: { echo: slots.echo, id: slots.id } } })).toEqual([]);
  });

  test("refuses two cached single tools whose requests send the same form fields, JSON members or tuple members in another order", () => {
    const posting = (first: Node, second: Node) => {
      const document = JSON.parse(source.toString()) as Node;
      const operations = document["operations"] as Node;
      const english = operations["getConversation"] as Node;
      const post = (sent: Node): Node => ({ ...english, method: "POST", request: { ...(english["request"] as Node), ...sent } });
      operations["getConversation"] = post(first);
      operations["getConversationTwin"] = post(second);
      (document["tools"] as Node)["get_conversation_twin"] = { description: "Reads a conversation again.", task: { kind: "single", operation: "getConversationTwin" } };
      return Result.match(validateRecipe(encode(JSON.stringify(document))), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => `${pointer} ${reason}`) });
    };
    const refused = ["/tools/get_conversation_twin/task/operation the cached tools get_conversation and get_conversation_twin read the entity conversation with different requests, so one stored answer of conversation would serve both"];
    expect(posting({ body: { kind: "form", fields: { english: "en", german: "de" } } }, { body: { kind: "form", fields: { german: "de", english: "en" } } })).toEqual(refused);
    expect(posting({ body: { kind: "json", value: { $type: "localized", Language: "en" } } }, { body: { kind: "json", value: { Language: "en", $type: "localized" } } })).toEqual(refused);
    const tuple = (members: Node): Node => ({ query: [{ name: "variables", tuple: members }] });
    expect(posting(tuple({ count: "20", locale: "en" }), tuple({ locale: "en", count: "20" }))).toEqual(refused);
    expect(posting(tuple({ count: "20", locale: "en" }), tuple({ count: "20", locale: "en" }))).toEqual([]);
  });

  test("accepts every recipe document in the repository", () => {
    const root = join(import.meta.dir, "../..");
    const listed = Bun.spawnSync(["git", "ls-files", "*.json"], { cwd: root }).stdout.toString().split("\n").filter((file) => file.length > 0);
    const recipes = listed.filter((file) => {
      const parsed: unknown = JSON.parse(readFileSync(join(root, file), "utf8"));
      return typeof parsed === "object" && parsed !== null && "format" in parsed && parsed.format === "ownmcp.recipe";
    });
    expect(recipes).toEqual(expect.arrayContaining(["fixtures/site/recipe/recipe.json", "fixtures/site/open/recipe.json"]));
    expect(recipes.flatMap((file) => Result.match(validateRecipe(readFileSync(join(root, file))), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => `${file} ${pointer} ${reason}`) }))).toEqual([]);
  });

  test("compares keys and shared inputs without annotations and with required and enum as sets", () => {
    expect(pointersOf(edited([["entities", "conversation", "schema", "properties", "id"], { type: "string", description: "Stable conversation ID" }]))).toEqual([]);
    const shared = (schema: unknown, required: ReadonlyArray<string>) => ({ type: "object", properties: { with: schema, mode: { type: "string" } }, required });
    expect(
      pointersOf(
        edited(
          [["operations", "findConversation", "input"], shared({ type: "string", enum: ["a", "b"], title: "Who", examples: ["a"] }, ["with", "mode"])],
          [["operations", "readConversation", "input"], shared({ enum: ["b", "a"], type: "string", default: "a" }, ["mode", "with"])],
        ),
      ),
    ).toEqual([]);
  });

  test("validates a deeply shared reference DAG without expanding it", () => {
    const $defs = Object.fromEntries([
      ["D0", { type: "string" }],
      ...Array.from({ length: 25 }, (_, index) => [`D${index + 1}`, { type: "object", properties: { left: { $ref: `#/$defs/D${index}` }, right: { $ref: `#/$defs/D${index}` } } }]),
    ]);
    const output = { type: "object", properties: { id: { type: "string" }, payload: { $ref: "#/$defs/D25" } }, required: ["id"], $defs };
    const input = { type: "object", properties: { with: { type: "string" }, payload: { $ref: "#/$defs/D25" } }, required: ["with"], $defs };
    const started = performance.now();
    expect(
      pointersOf(
        edited(
          [["operations", "readConversation", "output", "schema"], output],
          [["operations", "readConversation", "rows"], undefined],
          [["operations", "findConversation", "input"], input],
          [["operations", "readConversation", "input"], { ...input, required: [] }],
        ),
      ),
    ).toEqual([]);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test("requires an output that names an entity to declare the entity key with its schema", () => {
    const output = (schema: unknown) => edited([["operations", "readConversation", "output", "schema"], schema], [["operations", "readConversation", "rows"], undefined]);
    expect(pointersOf(output({ type: "object", properties: { title: { type: "string" } }, required: ["title"] }))).toEqual(["/operations/readConversation/output/schema"]);
    expect(pointersOf(output({ type: "object", properties: { id: { type: "string" } } }))).toEqual(["/operations/readConversation/output/schema"]);
    expect(pointersOf(output({ type: "object", properties: { id: { type: "integer" } }, required: ["id"] }))).toEqual(["/operations/readConversation/output/schema"]);
    expect(pointersOf(output({ type: "object", properties: { id: { $ref: "#/$defs/Id" } }, required: ["id"], $defs: { Id: { type: "string" } } }))).toEqual([]);
    const list = (id: unknown) => edited([["operations", "listConversations", "output"], { schema: { type: "array", items: { type: "object", properties: { id, title: { type: "string" } }, required: ["id"] } }, entity: "conversation" }]);
    expect(pointersOf(list({ type: "string" }))).toEqual([]);
    expect(pointersOf(list({ type: "integer" }))).toEqual(["/operations/listConversations/output/schema"]);
    expect(pointersOf(list({ type: "string", minLength: 1 }))).toEqual(["/operations/listConversations/output/schema"]);
  });

  test("compares shared input fields after inlining local definitions and in canonical key order", () => {
    const inputs = (lookup: unknown, read: unknown) => edited([["operations", "findConversation", "input"], lookup], [["operations", "readConversation", "input"], read]);
    const withX = (type: string, order: "type first" | "description first") => ({
      type: "object",
      properties: { with: order === "type first" ? { type: "string", description: "who" } : { description: "who", type: "string" }, x: { $ref: "#/$defs/X" } },
      required: ["with"],
      $defs: { X: { type } },
    });
    expect(pointersOf(inputs(withX("string", "type first"), withX("string", "description first")))).toEqual([]);
    expect(pointersOf(inputs(withX("string", "type first"), withX("integer", "type first")))).toEqual(["/tools/read_conversation/task/read"]);
  });

  test("refuses a route template that can leave the declared origin", () => {
    const reasonsAt = (path: string) =>
      Result.match(validateRecipe(edited([["operations", "session", "path"], path])), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => `${pointer} ${reason}`) });
    for (const path of ["//other.example/api/me", "/api\\me", "/api?x=1", "/api#x", "api/me"]) {
      expect({ path, reasons: reasonsAt(path) }).toEqual({ path, reasons: ["/operations/session/path the route template starts with exactly one / and holds no backslash, ? or #"] });
    }
    expect(reasonsAt("/\t/other.example/api/me")).toEqual(["/operations/session/path the route template resolves outside the declared origin"]);
    expect(reasonsAt("/\t/[")).toEqual(["/operations/session/path the route template does not resolve against the declared origin"]);
    expect(reasonsAt("/api/me/{id}")).toEqual(["/operations/session/path the placeholder {id} names no declared slot"]);
    expect(pointersOf(edited([["operations", "readConversation", "path"], "/\t/{id}@127.0.0.1:8787/x"]))).toEqual(["/operations/readConversation/path"]);
  });

  test("accepts a slot in the first path segment, since a slot value stays one segment", () => {
    expect(pointersOf(edited([["operations", "readConversation", "path"], "/{id}"]))).toEqual([]);
  });

  test("sends an auth slot only to an origin whose auth entry declares it", () => {
    expect(pointersOf(edited([["operations", "sendMessage", "origin"], "HTTP://127.0.0.1:8787/"]))).toEqual([]);
    expect(pointersOf(edited([["operations", "sendMessage", "origin"], "http://127.0.0.1:8788"]))).toEqual([]);
    expect(pointersOf(edited([["operations", "sendMessage", "origin"], "https://evil.example"]))).toEqual(["/operations/sendMessage/request/slots/csrf"]);
    expect(pointersOf(edited([["operations", "sendMessage", "origin"], "http://127.0.0.1:8789"]))).toEqual(["/operations/sendMessage/request/slots/csrf"]);
  });

  test("refuses class and route names that Object.prototype carries unless limits declares them", () => {
    expect(pointersOf(edited([["operations", "session", "class"], "constructor"], [["operations", "session", "route"], "toString"]))).toEqual(["/operations/session/class", "/operations/session/route"]);
  });

  test("checks limit keys and windows", () => {
    expect(pointersOf(edited([["limits", "classes", "message", "window"], "utcMonth"]))).toEqual(["/limits/classes/message/window"]);
    expect(pointersOf(edited([["limits", "classes", "message", "recommended"], 60], [["operations", "sendMessage", "weight"], 51]))).toEqual(["/operations/sendMessage/weight", "/limits/classes/message/recommended"]);
  });

  test("accepts a label on a class and a route, and refuses an empty one and one that is no text at its pointer", () => {
    const labelled = (message: unknown, api: unknown) => pointersOf(edited([["limits", "classes", "message", "label"], message], [["limits", "routes", "api", "label"], api]));
    const places = ["/limits/classes/message/label", "/limits/routes/api/label"];
    expect({ words: labelled("Messages", "Anfragen für Beiträge"), empty: labelled("", ""), numbers: labelled(20, 30), nulls: labelled(null, null) }).toEqual({ words: [], empty: places, numbers: places, nulls: places });
  });

  test("passes each embedded schema through the author profile with its role and an absolute pointer", () => {
    const pattern = { type: "object", properties: { id: { type: "string", pattern: "^x" } }, required: ["id"] };
    expect(refusalsOf(edited([["operations", "session", "output", "schema"], pattern], [["operations", "session", "input"], { type: "string" }]))).toEqual([
      { declaration: "operations.session.input", field: "type", pointer: "/operations/session/input/type" },
      { declaration: "operations.session.output.schema", field: "pattern", pointer: "/operations/session/output/schema/properties/id/pattern" },
    ]);
  });

  test("refuses a selector without the leading # and a projection outside the output schema", () => {
    expect(pointersOf(edited([["operations", "findConversation", "projection"], { id: "/match/id", extra: "#/x" }]))).toEqual(["/operations/findConversation/projection/id", "/operations/findConversation/projection/extra"]);
    expect(pointersOf(edited([["operations", "findConversation", "projection"], {}]))).toEqual(["/operations/findConversation/projection"]);
    expect(pointersOf(edited([["operations", "listConversations", "paging", "next"], "#/%"]))).toEqual(["/operations/listConversations/paging/next"]);
  });

  test("accepts a list as the whole projection and below a field, and refuses each part the output schema does not declare", () => {
    const listed = (projection: unknown) => pointersOf(edited([["operations", "listConversations", "projection"], projection]));
    const message = { type: "object", properties: { id: { type: "string" }, authors: { $ref: "#/$defs/Authors" } }, required: ["id", "authors"] };
    const schema = { $defs: { Author: { type: "object", properties: { name: { type: "string" } }, required: ["name"] }, Authors: { type: "array", items: { $ref: "#/$defs/Author" } } }, type: "object", properties: { id: { type: "string" }, messages: { type: "array", items: message } }, required: ["id"] };
    const nested = (id: unknown, authors: unknown) => pointersOf(edited([["operations", "findConversation", "output", "schema"], schema], [["operations", "findConversation", "projection"], { id, messages: { each: "#/messages", fields: { id: "#/id", authors } } }]));
    const [whole, field] = ["/operations/listConversations/projection", "/operations/findConversation/projection"];
    expect({
      whole: listed({ each: "#/items", fields: { id: "#/id", title: "#/title" } }),
      undeclared: listed({ each: "#/items", fields: { id: "#/id", title: "#/title", secret: "#/secret" } }),
      unselected: listed({ each: "#/items", fields: { id: "#/id" } }),
      selectors: listed({ each: "/items", fields: { id: "#/id", title: "title" } }),
      nested: nested("#/id", { each: "#/authors", fields: { name: "#/name" } }),
      nestedField: nested("#/id", { each: "#/authors", fields: { name: "#/name", mail: "#/mail" } }),
      noArray: nested({ each: "#/id", fields: {} }, "#/authors"),
    }).toEqual({
      whole: [],
      undeclared: [`${whole}/fields/secret`],
      unselected: [`${whole}/fields`],
      selectors: [`${whole}/each`, `${whole}/fields/title`],
      nested: [],
      nestedField: [`${field}/messages/fields/authors/fields/mail`],
      noArray: [`${field}/id`],
    });
  });

  test("reads an object that names the output fields each and fields as a map of fields", () => {
    const text = { type: "string" };
    const mapped = (projection: unknown, fields: unknown, further: Node = {}) =>
      Result.map(
        validateRecipe(edited([["operations", "findConversation", "output", "schema"], { type: "object", properties: { each: text, fields, ...further }, required: ["each", "fields"] }], [["operations", "findConversation", "projection"], projection], [["operations", "readConversation", "request", "slots", "id", "field"], "each"])),
        ({ operations }) => {
          const compiled = operations.get("findConversation")?.projection;
          return compiled?._tag === "fields" ? compiled.fields.map(({ name }) => name) : compiled?._tag;
        },
      );
    const list = { type: "array", items: { type: "object", properties: { id: text }, required: ["id"] } };
    expect(mapped({ each: "#/a", fields: "#/b" }, text)).toEqual(Result.succeed(["each", "fields"]));
    expect(mapped({ each: "#/a", fields: { each: "#/b", fields: { id: "#/id" } } }, list)).toEqual(Result.succeed(["each", "fields"]));
    expect(mapped({ each: "#/a", fields: { each: "#/b", fields: { id: "#/id" } }, id: "#/id" }, list, { id: text })).toEqual(Result.succeed(["each", "fields", "id"]));
    expect(pointersOf(edited([["operations", "listConversations", "projection"], { each: "#/items", fields: { id: "#/id", title: "#/title" }, limit: "#/limit" }]))).not.toEqual([]);
  });

  test("projects to a JSON Schema document through the encoded side", () => {
    const projected = Schema.toJsonSchemaDocument(Schema.toEncoded(RecipeDocument));
    expect(JSON.stringify(projected)).toContain(JSON.stringify("^#[0-9A-Fa-f]{6}$"));
  });
});

const transport = "http://127.0.0.1:8788";
const outcomes = [
  { status: 201, equal: { "#/account": { from: "binding", value: "subject" }, "#/conversationId": { from: "input", field: "conversation" }, "#/token": { from: "role", role: "token", field: "token" } }, outcome: "committed" },
  { status: 202, outcome: "unknown" },
  { status: [409, 429], equal: { "#/applied": { from: "const", value: false }, "#/token": { from: "role", role: "token", field: "token" } }, outcome: "zeroEffect" },
];
const listMessages = {
  origin: "http://127.0.0.1:8787",
  method: "GET",
  path: "/api/conversations/{conversation}/messages",
  input: { type: "object", properties: { conversation: { type: "string" }, unread: { type: "boolean" } }, required: ["conversation"] },
  request: { query: [{ name: "unread", value: "{unread}" }], slots: { conversation: { from: "input", field: "conversation" }, unread: { from: "input", field: "unread" } } },
  paging: { kind: "nextLink", next: "#/next", values: ["after"] },
  projection: "#/messages",
  output: { schema: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, legacyId: { type: "string" } }, required: ["id"] } }, entity: "message" },
  effect: "read",
  class: "read",
  weight: 1,
  route: "api",
  evidence: { scope: "thread", filter: ["conversation"], order: "oldestFirst", identity: "id", covered: ["id", "text"], end: "#/end" },
};
const mechanisms: ReadonlyArray<readonly [ReadonlyArray<string>, unknown]> = [
  [["auth", "origins"], { [transport]: { probe: "transportSession", derived: { csrf: { cookie: "transport_csrf", transform: "raw" } } } }],
  [["operations", "transportSession"], { origin: transport, method: "GET", path: "/session", input: { type: "object" }, projection: { id: "#/id" }, output: { schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }, effect: "read", class: "read", weight: 1, route: "api", subject: "#/id" }],
  [["operations", "readConversation", "subject"], "#/account"],
  [["operations", "readConversation", "output", "schema", "properties", "messages"], { type: "array", items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }],
  [["operations", "readConversation", "rows"], [{ pointer: "#/messages", entity: "message" }]],
  [["operations", "sendMessage", "request", "headers", "x-account"], "{subject}"],
  [["operations", "sendMessage", "request", "slots", "subject"], { from: "binding", value: "subject" }],
  [["operations", "sendMessage", "outcomes"], outcomes],
  [["operations", "listConversations", "evidence"], { scope: "account", filter: [], order: "newestFirst", epoch: "#/epoch", identity: "id", covered: ["id"], end: "#/end" }],
  [["operations", "listMessages"], listMessages],
  [["tools", "list_messages"], { description: "Lists the messages of a conversation.", task: { kind: "listPaged", list: "listMessages" }, aliases: { conversationId: "conversation" } }],
  [["entities", "message", "schema", "properties", "legacyId"], { type: "string" }],
  [["entities", "message", "schema", "properties", "author"], { type: "object", properties: { id: { type: "string" }, name: { type: ["string", "null"] } } }],
  [["entities", "message", "legacy"], "legacyId"],
  [["entities", "message", "direction"], { at: "#/direction", outgoing: "out", incoming: "in" }],
  [["entities", "message", "author"], "#/author/id"],
];
const withMechanisms = (...edits: ReadonlyArray<readonly [ReadonlyArray<string>, unknown]>) => pointersOf(edited(...mechanisms, ...edits));

describe("the format mechanisms", () => {
  test("accept a recipe that declares each of them, with one auth entry per origin", () => {
    expect(withMechanisms()).toEqual([]);
    const recipe = Result.getOrThrow(validateRecipe(edited(...mechanisms)));
    expect([...recipe.origins].map(([origin, { probe, derived }]) => ({ origin, probe, derived: Object.keys(derived) }))).toEqual([
      { origin: "http://127.0.0.1:8787", probe: "session", derived: ["csrf"] },
      { origin: transport, probe: "transportSession", derived: ["csrf"] },
    ]);
  });

  test("send a cookie slot only to an origin that declares its derived value, and refuse an undeclared port", () => {
    expect(withMechanisms([["operations", "sendMessage", "origin"], transport])).toEqual([]);
    expect(withMechanisms([["operations", "sendMessage", "origin"], "http://127.0.0.1:8789"])).toEqual(["/operations/sendMessage/request/slots/csrf"]);
    expect(withMechanisms([["auth", "origins", transport, "derived"], undefined], [["operations", "sendMessage", "origin"], transport])).toEqual(["/operations/sendMessage/request/slots/csrf", "/operations/transportWrite/request/slots/csrf"]);
    expect(withMechanisms([["auth", "origins", "HTTP://127.0.0.1:8787"], { probe: "session" }])).toEqual(["/auth/origins/HTTP:~1~1127.0.0.1:8787"]);
    expect(withMechanisms([["auth", "origins", transport, "probe"], "session"])).toEqual(["/auth/origins/http:~1~1127.0.0.1:8788/probe"]);
    expect(withMechanisms([["auth", "origins", transport, "probe"], "composeToken"])).toEqual(["/auth/origins/http:~1~1127.0.0.1:8788/probe"]);
    expect(withMechanisms([["auth", "origins", transport, "probe"], "sendMessage"])).toEqual(["/auth/origins/http:~1~1127.0.0.1:8788/probe", "/operations/sendMessage/request/slots/subject", "/operations/sendMessage/subject", "/operations/sendMessage/condition"]);
  });

  test("accept a tuple of slots and literals in a query, and refuse one with an undeclared slot, a cookie, a bracket in a name or a value beside it", () => {
    const queried = (entry: Node) => withMechanisms([["operations", "sendMessage", "request", "query"], [entry]]);
    const place = "/operations/sendMessage/request/query/0";
    const refused = (entry: Node) => queried(entry).some((pointer) => pointer.startsWith(place));
    expect({
      declared: queried({ name: "variables", tuple: { mailbox: "urn:{conversation}", count: "20" } }),
      undeclared: queried({ name: "variables", tuple: { mailbox: "{mailbox}" } }),
      cookie: queried({ name: "variables", tuple: { token: "{csrf}" } }),
      bracket: refused({ name: "variables", tuple: { "a)": "1" } }),
      both: refused({ name: "variables", value: "1", tuple: {} }),
    }).toEqual({ declared: [], undeclared: [`${place}/tuple/mailbox`], cookie: [`${place}/tuple/token`], bracket: true, both: true });
  });

  test("qualify the subject by a request condition or a reply pointer, and require it at each probe", () => {
    expect(withMechanisms([["operations", "readConversation", "subject"], "account"])).toEqual(["/operations/readConversation/subject"]);
    expect(withMechanisms([["operations", "session", "subject"], undefined])).toEqual(["/operations/session/subject"]);
    expect(withMechanisms([["operations", "transportSession", "subject"], undefined])).toEqual(["/operations/transportSession/subject"]);
    expect(withMechanisms([["operations", "session", "subject"], "account"])).toEqual(["/operations/session/subject"]);
    expect(withMechanisms([["operations", "session", "request"], { headers: { "x-account": "{subject}" }, slots: { subject: { from: "binding", value: "subject" } } }])).toEqual(["/operations/session/request/slots/subject"]);
  });

  test("refuse a request header that differs from another only in letter case", () => {
    expect(withMechanisms([["operations", "sendMessage", "request", "headers", "X-Account"], "a"])).toEqual(["/operations/sendMessage/request/headers/X-Account"]);
    expect(withMechanisms([["operations", "sendMessage", "request", "headers", "x-accounts"], "a"])).toEqual([]);
  });

  test("bind a write outcome to the reply status and to comparisons with the call", () => {
    expect(withMechanisms([["operations", "readConversation", "outcomes"], outcomes.slice(1, 2)])).toEqual(["/operations/readConversation/outcomes"]);
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "0", "status"], 409])).toEqual(["/operations/sendMessage/outcomes/0/status"]);
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "2", "equal"], { "#/applied": { from: "const", value: false } }])).toEqual(["/operations/sendMessage/outcomes/2/equal"]);
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "0", "equal"], {}])).toEqual(["/operations/sendMessage/outcomes/0/equal"]);
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "0", "equal", "#/conversationId"], { from: "input", field: "thread" }])).toEqual(["/operations/sendMessage/outcomes/0/equal/#~1conversationId/field"]);
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "0", "equal", "#/token"], { from: "role", role: "write", field: "token" }])).toEqual(writeTools("write"));
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "0", "equal", "#/token"], { from: "role", role: "token", field: "secret" }])).toEqual(writeTools("write"));
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "0", "equal", "account"], { from: "binding", value: "subject" }])).toEqual(["/operations/sendMessage/outcomes/0/equal/account"]);
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "1", "outcome"], "applied"])).toEqual(["/operations/sendMessage/outcomes/1/outcome"]);
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "3"], { ...outcomes[0], outcome: "zeroEffect" }])).toEqual(["/operations/sendMessage/outcomes/3"]);
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "3"], { ...outcomes[2], status: [429, 409, 429], outcome: "unknown" }])).toEqual(["/operations/sendMessage/outcomes/3"]);
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "3"], { ...outcomes[0], status: 200, outcome: "zeroEffect" }])).toEqual([]);
  });

  test("bind a provider condition to a write that carries the binding subject, with a mismatch status apart from its committed statuses", () => {
    const condition = { provider: "the acting account in x-account", mismatch: 403 };
    const conditioned = (operation: string, value: unknown) => withMechanisms([["operations", operation, "condition"], value]);
    expect([
      conditioned("sendMessage", condition),
      conditioned("sendMessage", { ...condition, mismatch: 999 }),
      conditioned("readConversation", condition),
      conditioned("session", condition),
      conditioned("transportSession", condition),
      conditioned("sendMessage", { ...condition, mismatch: 201 }),
      conditioned("sendMessage", { ...condition, provider: "" }),
      withMechanisms([["operations", "sendMessage", "request", "headers", "x-account"], undefined], [["operations", "sendMessage", "request", "slots", "subject"], undefined], [["operations", "sendMessage", "condition"], condition]),
    ]).toEqual([
      [],
      [],
      ["/operations/readConversation/condition"],
      ["/operations/session/condition"],
      ["/operations/transportSession/condition"],
      ["/operations/sendMessage/condition/mismatch"],
      ["/operations/sendMessage/condition/provider"],
      ["/operations/sendMessage/condition"],
    ]);
  });

  test("admit status 999 beside 100 to 599 in auth errors and write outcomes, and no other status", () => {
    const statuses = [99, 100, 599, 600, 998, 999, 1000];
    expect(statuses.map((status) => withMechanisms([["auth", "errors"], [{ status, error: "RequestDenied" }]]).length === 0)).toEqual([false, true, true, false, false, true, false]);
    expect(statuses.map((status) => withMechanisms([["operations", "sendMessage", "outcomes", "2", "status"], [409, status]]).length === 0)).toEqual([false, true, true, false, false, true, false]);
    expect(withMechanisms([["operations", "sendMessage", "outcomes", "0", "status"], 999])).toEqual(["/operations/sendMessage/outcomes/0/status"]);
  });

  test("accept a checkpoint marker as a fixed substring or a selector, and refuse an empty, unanchored or mixed marker", () => {
    const marked = (marker: unknown) => withMechanisms([["auth", "checkpoint"], [marker]]);
    const refusedMarkers = (marker: unknown) => [...new Set(marked(marker).map((pointer) => pointer.split("/").slice(0, 4).join("/")))];
    expect([{ text: "/checkpoint/challenge" }, { selector: "#/challenge/id" }, { text: "" }, { selector: "challenge" }, { text: "a", selector: "#/a" }, { pattern: "check.*" }].map(refusedMarkers)).toEqual([
      [],
      [],
      ["/auth/checkpoint/0"],
      ["/auth/checkpoint/0"],
      ["/auth/checkpoint/0"],
      ["/auth/checkpoint/0"],
    ]);
    expect(marked({ selector: "challenge" })).toEqual(["/auth/checkpoint/0/selector"]);
    expect([{ location: "/checkpoint/" }, { location: "" }, { location: "checkpoint/" }, { location: "/" }, { location: "/checkpoint/?next=1" }, { location: "/checkpoint/#a" }].map(marked)).toEqual([
      [],
      ["/auth/checkpoint/0/location"],
      ["/auth/checkpoint/0/location"],
      ["/auth/checkpoint/0/location"],
      ["/auth/checkpoint/0/location"],
      ["/auth/checkpoint/0/location"],
    ]);
    expect(withMechanisms([["auth", "checkpoint"], []])).toEqual(["/auth/checkpoint/0"]);
  });

  test("accept a signed-out marker as a path of the login page, and refuse any other marker and a path that a checkpoint marker shares", () => {
    const marked = (signedOut: unknown, checkpoint: unknown = [{ location: "/checkpoint/challenge" }, { text: "/login" }]) => withMechanisms([["auth", "signedOut"], signedOut], [["auth", "checkpoint"], checkpoint]);
    const at = (index: number) => `/auth/signedOut/${index}/location`;
    expect({
      login: marked([{ location: "/login" }, { location: "/checkpoint/lg/login" }]),
      empty: marked([]).length > 0,
      text: marked([{ text: "Sign in" }]).length > 0,
      query: marked([{ location: "/login?next=1" }]),
      above: marked([{ location: "/login" }, { location: "/checkpoint" }]),
      below: marked([{ location: "/checkpoint/lg/login" }], [{ location: "/checkpoint/" }]),
    }).toEqual({ login: [], empty: true, text: true, query: [at(0)], above: [at(1)], below: [at(0)] });
  });

  test("declare read evidence on a paged list of rows alone, and never cache a paged list", () => {
    const evidence = { scope: "account", filter: [], order: "newestFirst", identity: "id", covered: ["id"], end: "#/end" };
    const on = (field: string, value: unknown) => withMechanisms([["operations", "listConversations", "evidence", field], value]);
    expect(withMechanisms([["operations", "readConversation", "evidence"], evidence])).toEqual(["/operations/readConversation/evidence", "/operations/readConversation/evidence"]);
    expect(on("identity", "unread")).toEqual(["/operations/listConversations/evidence/identity"]);
    expect(on("covered", ["id", "unread"])).toEqual(["/operations/listConversations/evidence/covered/1"]);
    expect(on("filter", ["since"])).toEqual(["/operations/listConversations/evidence/filter/0"]);
    expect(on("scope", "thread")).toEqual(["/operations/listConversations/evidence/filter"]);
    expect(on("end", "end")).toEqual(["/operations/listConversations/evidence/end"]);
    expect(on("epoch", "epoch")).toEqual(["/operations/listConversations/evidence/epoch"]);
    expect(withMechanisms([["operations", "listConversations", "cache"], { maxAge: 60 }])).toEqual(["/operations/listConversations/cache"]);
  });

  test("refuse read evidence on a list that names no entity of its rows, at the output", () => {
    const unnamed = (id: string) => refusalsOf(edited([["operations", id, "output", "entity"], undefined]));
    expect({ fixture: refusalsOf(source), conversations: unnamed("listConversations"), messages: unnamed("listMessages") }).toEqual({
      fixture: [],
      conversations: [{ declaration: "operations.listConversations", field: "output", pointer: "/operations/listConversations/output" }],
      messages: [{ declaration: "operations.listMessages", field: "output", pointer: "/operations/listMessages/output" }],
    });
  });

  test("take only declared paging values from a next link, each name once, apart from the fixed query arguments", () => {
    expect(withMechanisms([["operations", "listMessages", "paging", "values"], ["unread"]])).toEqual(["/operations/listMessages/paging/values/0"]);
    expect(withMechanisms([["operations", "listMessages", "paging", "values"], ["after", "after"]])).toEqual(["/operations/listMessages/paging/values/1"]);
    expect(withMechanisms([["operations", "listMessages", "paging", "values"], ["after", "before"]])).toEqual([]);
    expect(withMechanisms([["operations", "listMessages", "paging", "next"], "next"])).toEqual(["/operations/listMessages/paging/next"]);
  });

  test("translate a tool alias to an input field, and refuse an alias named like a call control or a field", () => {
    const alias = (name: string, field: string) => withMechanisms([["tools", "list_messages", "aliases"], { [name]: field }]);
    expect(alias("intentId", "conversation")).toEqual(["/tools/list_messages/aliases/intentId"]);
    expect(alias("repeatOf", "conversation")).toEqual(["/tools/list_messages/aliases/repeatOf"]);
    expect(alias("fresh", "conversation")).toEqual(["/tools/list_messages/aliases/fresh"]);
    expect(alias("unread", "conversation")).toEqual(["/tools/list_messages/aliases/unread"]);
    expect(alias("conversationId", "thread")).toEqual(["/tools/list_messages/aliases/conversationId"]);
  });

  test("declare a legacy key apart from the entity key", () => {
    expect(withMechanisms([["entities", "message", "legacy"], "id"])).toEqual(["/entities/message/legacy"]);
    expect(withMechanisms([["entities", "message", "legacy"], "oldId"])).toEqual(["/entities/message/legacy"]);
  });

  test("declare the direction and author of an entity row by fields of its schema", () => {
    expect(withMechanisms([["entities", "message", "direction", "at"], "#/way"])).toEqual(["/entities/message/direction/at"]);
    expect(withMechanisms([["entities", "message", "direction", "incoming"], "out"])).toEqual(["/entities/message/direction"]);
    expect(withMechanisms([["entities", "message", "author"], "#/sender/id"])).toEqual(["/entities/message/author"]);
  });

  test("declare the indexed text of an entity row by string fields of its schema, and its author name by a field", () => {
    expect(withMechanisms([["entities", "message", "text"], ["#/text", "#/sentAt"]])).toEqual([]);
    expect(withMechanisms([["entities", "message", "text"], ["#/text", "#/missing"]])).toEqual(["/entities/message/text/1"]);
    expect(withMechanisms([["entities", "message", "text"], ["#/author"]])).toEqual(["/entities/message/text/0"]);
    expect(withMechanisms([["entities", "message", "authorName"], "#/author/nick"])).toEqual(["/entities/message/authorName"]);
  });

  test("keep a reported author name and give null for a missing one", () => {
    const recipe = Result.getOrThrow(validateRecipe(edited(...mechanisms)));
    const message = recipe.document.entities?.["message"];
    if (message === undefined) throw new Error("the recipe declares no message entity");
    const rows = [{ direction: "in", author: { id: "p-1", name: "Pat" } }, { direction: "in", author: { id: "p-1", name: null } }, { direction: "out" }];
    expect(rows.map((row) => authorshipOf(message, row, "me"))).toEqual([
      { direction: "incoming", author: "p-1", name: "Pat", isSelf: false },
      { direction: "incoming", author: "p-1", name: null, isSelf: false },
      { direction: "outgoing", author: "me", name: null, isSelf: true },
    ]);
  });

  test("derive the author reference and isSelf from proven direction or a verified identity match", () => {
    const recipe = Result.getOrThrow(validateRecipe(edited(...mechanisms)));
    const message = recipe.document.entities?.["message"];
    if (message === undefined) throw new Error("the recipe declares no message entity");
    const rows = [{ direction: "out" }, { direction: "in", author: { id: "ada" } }, { direction: "in" }, { author: { id: "me" } }, { author: { id: "ada" } }, {}, { direction: "sideways" }];
    expect(rows.map((row) => authorshipOf(message, row, "me"))).toEqual([
      { direction: "outgoing", author: "me", name: null, isSelf: true },
      { direction: "incoming", author: "ada", name: null, isSelf: false },
      { direction: "incoming", author: null, name: null, isSelf: false },
      { direction: null, author: "me", name: null, isSelf: true },
      { direction: null, author: "ada", name: null, isSelf: null },
      { direction: null, author: null, name: null, isSelf: null },
      { direction: null, author: null, name: null, isSelf: null },
    ]);
  });

  test("name row-bearing arrays by output pointers that the output schema declares as arrays", () => {
    const rows = (id: string, pointer: string) => withMechanisms([["operations", id, "rows"], [{ pointer, entity: "message" }]]);
    expect(rows("readConversation", "#/missing")).toEqual(["/operations/readConversation/rows/0/pointer"]);
    expect(rows("readConversation", "#/title")).toEqual(["/operations/readConversation/rows/0/pointer"]);
    expect(rows("readConversation", "messages")).toEqual(["/operations/readConversation/rows/0/pointer"]);
    expect(rows("listConversations", "#")).toEqual([]);
  });

  test("name the entity of each row-bearing array, whose rows declare its key", () => {
    const label = { schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] }, key: "name", class: "cache", maxAge: 0 };
    const rowsOf = (entity: string) => refusalsOf(edited([["entities", "label"], label], [["operations", "readConversation", "rows"], [{ pointer: "#/messages", entity }]]));
    expect({ message: rowsOf("message"), unknown: rowsOf("person"), unkeyed: rowsOf("label") }).toEqual({
      message: [],
      unknown: [{ declaration: "operations.readConversation.rows", field: "entity", pointer: "/operations/readConversation/rows/0/entity" }],
      unkeyed: [{ declaration: "operations.readConversation.rows", field: "entity", pointer: "/operations/readConversation/rows/0/entity" }],
    });
  });
});

describe("the anonymous account kind", () => {
  test("accepts the open fixture recipe with an anonymous probe that declares no subject", () => {
    const recipe = Result.getOrThrow(validateRecipe(openSource));
    expect({ kind: recipe.document.auth.kind, origins: [...recipe.origins].map(([origin, { probe }]) => ({ origin, probe })) }).toEqual({ kind: "anonymous", origins: [{ origin: "http://127.0.0.1:8787", probe: "status" }] });
  });

  test("refuses a subject on the probe of an anonymous recipe, and still requires it on the probe of a browserSession recipe", () => {
    expect(pointersOf(openEdited([["operations", "status", "subject"], "#/status"]))).toEqual(["/operations/status/subject"]);
    expect(pointersOf(edited([["operations", "session", "subject"], undefined]))).toEqual(["/operations/session/subject"]);
  });

  test("refuses an operation subject, a binding slot, a binding operand on a read, a condition, a write and a SignedOut error, each at its pointer", () => {
    const bound = { headers: { "x-account": "{who}" }, slots: { who: { from: "binding", value: "subject" } } };
    const condition = { provider: "the acting account in x-account", mismatch: 409 };
    const operand = [{ status: 200, equal: { "#/account": { from: "binding", value: "subject" } }, outcome: "unknown" }];
    const compared = [{ status: 200, equal: { "#/viewer": { from: "binding", value: "subject" } }, outcome: "committed" }];
    expect({
      subject: pointersOf(openEdited([["operations", "stations", "subject"], "#/viewer"])),
      slot: pointersOf(openEdited([["operations", "stations", "request"], bound])),
      operand: pointersOf(openEdited([["operations", "stations", "outcomes"], operand])),
      condition: pointersOf(openEdited([["operations", "stations", "condition"], condition])),
      write: pointersOf(openEdited([["operations", "stations", "effect"], "write"], [["operations", "stations", "outcomes"], compared])),
      signedOut: pointersOf(openEdited([["auth", "errors"], [{ status: 401, error: "SignedOut" }]])),
      kind: pointersOf(openEdited([["auth", "kind"], "guest"])),
    }).toEqual({
      subject: ["/operations/stations/subject"],
      slot: ["/operations/stations/request/slots/who"],
      operand: ["/operations/stations/outcomes", "/operations/stations/outcomes/0/equal/#~1account"],
      condition: ["/operations/stations/condition"],
      write: ["/operations/stations/effect", "/operations/stations/outcomes/0/equal/#~1viewer"],
      signedOut: ["/auth/errors/0/error"],
      kind: ["/auth"],
    });
  });

  test("refuses a subject on the probe of each anonymous origin", () => {
    const second = "http://127.0.0.1:8788";
    const probe = { ...JSON.parse(new TextDecoder().decode(openSource)).operations.status, origin: second };
    expect(pointersOf(openEdited([["operations", "secondStatus"], { ...probe, subject: "#/status" }], [["auth", "origins"], { [second]: { probe: "secondStatus" } }]))).toEqual(["/operations/secondStatus/subject"]);
    expect(pointersOf(openEdited([["operations", "secondStatus"], probe], [["auth", "origins"], { [second]: { probe: "secondStatus" } }]))).toEqual([]);
  });
});
