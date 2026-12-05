import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result, Schema } from "effect";
import { RecipeDocument, validateRecipe } from "./document.ts";

type Node = { [name: string]: unknown };

const source = readFileSync(new URL("./fixture-recipe.json", import.meta.url));
const encode = (text: string) => new TextEncoder().encode(text);

const edited = (...edits: ReadonlyArray<readonly [ReadonlyArray<string>, unknown]>) => {
  const document = JSON.parse(source.toString()) as Node;
  for (const [path, value] of edits) {
    const parent = path.slice(0, -1).reduce((node, key) => node[key] as Node, document);
    const last = path.at(-1) ?? "";
    if (value === undefined) delete parent[last];
    else parent[last] = value;
  }
  return encode(JSON.stringify(document));
};

const refusalsOf = (bytes: Uint8Array) => Result.match(validateRecipe(bytes), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ declaration, field, pointer }) => ({ declaration, field, pointer })) });
const pointersOf = (bytes: Uint8Array) => refusalsOf(bytes).map(({ pointer }) => pointer);

describe("validateRecipe", () => {
  test("accepts the fixture recipe, normalizes origins and hints at a core type", () => {
    const recipe = Result.getOrThrow(validateRecipe(source));
    expect(recipe.operations.get("findConversation")?.origin).toBe("http://127.0.0.1:8787");
    expect(recipe.hints.map(({ declaration, pointer, core }) => ({ declaration, pointer, core }))).toEqual([{ declaration: "entities.message", pointer: "/entities/message", core: "Message" }]);
  });

  test("keeps the hint away from an entity mapped to core@1", () => {
    expect(Result.getOrThrow(validateRecipe(edited([["entities", "message", "core"], "Message"]))).hints).toEqual([]);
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
      [["operations", "sendMessage", "request", "headers"], undefined],
      [["operations", "sendMessage", "request", "body", "value"], { text: "{text}", token: "{token}", csrf: "{csrf}" }],
    );
    expect(refusalsOf(bytes)).toEqual([{ declaration: "operations.sendMessage.request", field: "csrf", pointer: "/operations/sendMessage/request/body/value/csrf" }]);
    expect(pointersOf(edited([["operations", "sendMessage", "path"], "/api/conversations/{csrf}/messages"]))).toEqual(["/operations/sendMessage/path", "/operations/sendMessage/request/slots/conversation"]);
  });

  test("refuses the reserved write controls as declared input names", () => {
    const input = { type: "object", properties: { conversation: { type: "string" }, text: { type: "string" }, intentId: { type: "string" }, repeatOf: { type: "string" } }, required: ["conversation", "text"] };
    expect(refusalsOf(edited([["operations", "sendMessage", "input"], input]))).toEqual([
      { declaration: "operations.sendMessage.input", field: "intentId", pointer: "/operations/sendMessage/input/properties/intentId" },
      { declaration: "operations.sendMessage.input", field: "repeatOf", pointer: "/operations/sendMessage/input/properties/repeatOf" },
    ]);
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
          [["views", "post"], { html: "" }],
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

  test("refuses a role output read by a role that does not follow it, and a role with the wrong effect", () => {
    expect(refusalsOf(edited([["tools", "whoami", "task"], { kind: "single", operation: "readConversation" }]))).toEqual([{ declaration: "tools.whoami.task", field: "operation", pointer: "/tools/whoami/task/operation" }]);
    expect(pointersOf(edited([["operations", "readConversation", "request", "slots", "id", "field"], "title"]))).toEqual(["/tools/read_conversation/task/read"]);
    expect(pointersOf(edited([["tools", "read_conversation", "task"], { kind: "lookupThenRead", lookup: "readConversation", read: "findConversation" }]))).toEqual(["/tools/read_conversation/task/lookup"]);
    expect(pointersOf(edited([["tools", "send_message", "task"], { kind: "tokenThenWrite", live: "liveConversation", token: "sendMessage", write: "composeToken" }]))).toEqual([
      "/tools/send_message/task/token",
      "/tools/send_message/task/token",
      "/tools/send_message/task/write",
      "/tools/send_message/task/live",
    ]);
    expect(pointersOf(edited([["tools", "list_conversations", "task", "list"], "session"]))).toEqual(["/tools/list_conversations/task/list"]);
  });

  test("requires the live read of tokenThenWrite to return an entity that the write invalidates", () => {
    expect(pointersOf(edited([["tools", "send_message", "task", "live"], "session"]))).toEqual(["/tools/send_message/task/live"]);
    expect(pointersOf(edited([["operations", "sendMessage", "invalidates"], [{ entity: "message", key: "conversation" }]]))).toEqual(["/tools/send_message/task/live"]);
    expect(pointersOf(edited([["tools", "send_message", "task", "live"], undefined]))).toEqual(["/tools/send_message/task/live"]);
  });

  test("binds the live read to the conversation the write invalidates through the same input in a path or query slot", () => {
    const live = (...edits: ReadonlyArray<readonly [ReadonlyArray<string>, unknown]>) => pointersOf(edited(...edits.map(([path, value]) => [["operations", "liveConversation", ...path], value] as const)));
    expect(live([["path"], "/api/conversations/other"], [["request"], undefined])).toEqual(["/tools/send_message/task/live"]);
    expect(
      live(
        [["input"], { type: "object", properties: { otherConversation: { type: "string" } }, required: ["otherConversation"] }],
        [["path"], "/api/conversations/{other}"],
        [["request"], { slots: { other: { from: "input", field: "otherConversation" } } }],
      ),
    ).toEqual(["/tools/send_message/task/live"]);
    expect(live([["path"], "/api/conversations/current"], [["request", "headers"], { "x-conversation": "{conversation}" }])).toEqual(["/tools/send_message/task/live"]);
    expect(live([["input", "properties", "conversation"], { type: "string", minLength: 1 }])).toEqual(["/tools/send_message/task/write", "/tools/send_message/task/live"]);
    expect(live([["path"], "/api/conversation"], [["request", "query"], [{ name: "id", value: "{conversation}" }]])).toEqual([]);
  });

  test("requires the live read to bypass the mirror", () => {
    const reasons = (cache: unknown) =>
      Result.match(validateRecipe(edited([["operations", "liveConversation", "cache"], cache])), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => `${pointer} ${reason}`) });
    expect(reasons({ maxAge: 60 })).toEqual(["/tools/send_message/task/live the live read declares cache maxAge 0, so the mirror never answers it"]);
    expect(reasons(undefined)).toEqual(["/tools/send_message/task/live the live read declares cache maxAge 0, so the mirror never answers it"]);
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
          [["operations", "findConversation", "input"], input],
          [["operations", "readConversation", "input"], { ...input, required: [] }],
        ),
      ),
    ).toEqual([]);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test("requires an output that names an entity to declare the entity key with its schema", () => {
    const output = (schema: unknown) => edited([["operations", "readConversation", "output", "schema"], schema]);
    expect(pointersOf(output({ type: "object", properties: { title: { type: "string" } }, required: ["title"] }))).toEqual(["/operations/readConversation/output/schema"]);
    expect(pointersOf(output({ type: "object", properties: { id: { type: "string" } } }))).toEqual(["/operations/readConversation/output/schema"]);
    expect(pointersOf(output({ type: "object", properties: { id: { type: "integer" } }, required: ["id"] }))).toEqual(["/operations/readConversation/output/schema"]);
    expect(pointersOf(output({ type: "object", properties: { id: { $ref: "#/$defs/Id" } }, required: ["id"], $defs: { Id: { type: "string" } } }))).toEqual([]);
    const list = (id: unknown) => edited([["operations", "listConversations", "output"], { schema: { type: "array", items: { type: "object", properties: { id }, required: ["id"] } }, entity: "conversation" }]);
    expect(pointersOf(list({ type: "string" }))).toEqual([]);
    expect(pointersOf(list({ type: "integer" }))).toEqual(["/operations/listConversations/output/schema"]);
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

  test("sends an auth slot only to the origin of the auth probe", () => {
    expect(pointersOf(edited([["operations", "sendMessage", "origin"], "HTTP://127.0.0.1:8787/"]))).toEqual([]);
    expect(pointersOf(edited([["operations", "sendMessage", "origin"], "https://evil.example"]))).toEqual(["/operations/sendMessage/request/slots/csrf"]);
    expect(pointersOf(edited([["operations", "sendMessage", "origin"], "http://127.0.0.1:8788"]))).toEqual(["/operations/sendMessage/request/slots/csrf"]);
  });

  test("refuses class and route names that Object.prototype carries unless limits declares them", () => {
    expect(pointersOf(edited([["operations", "session", "class"], "constructor"], [["operations", "session", "route"], "toString"]))).toEqual(["/operations/session/class", "/operations/session/route"]);
  });

  test("checks limit keys and windows", () => {
    expect(pointersOf(edited([["limits", "classes", "message", "window"], "utcMonth"]))).toEqual(["/limits/classes/message/window"]);
    expect(pointersOf(edited([["limits", "classes", "message", "recommended"], 60], [["operations", "sendMessage", "weight"], 51]))).toEqual(["/operations/sendMessage/weight", "/limits/classes/message/recommended"]);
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

  test("projects to a JSON Schema document through the encoded side", () => {
    const projected = Schema.toJsonSchemaDocument(Schema.toEncoded(RecipeDocument));
    expect(JSON.stringify(projected)).toContain(JSON.stringify("^#[0-9A-Fa-f]{6}$"));
  });
});
