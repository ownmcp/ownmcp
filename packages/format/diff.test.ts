import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { JsonPointer, Result, Schema } from "effect";
import { type ReplayCase, validateCases } from "./cases.ts";
import { type Change, diffRecipes, type RecipeDiff } from "./diff.ts";
import { type CompiledRecipe, validateRecipe } from "./document.ts";

type Node = { [name: string]: unknown };

const source = JSON.parse(readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8")) as Node;
const casesSource = readFileSync(new URL("../../fixtures/site/recipe/cases.json", import.meta.url), "utf8");
const continuationOfCase = (id: string) => {
  const continuation = (JSON.parse(casesSource) as { cases: Array<{ id: string; continuation?: string }> }).cases.find((replayCase) => replayCase.id === id)?.continuation;
  if (continuation === undefined) throw new Error(`the fixture case ${id} supplies no continuation`);
  return continuation;
};
const listCases = ["first-page", "second-page", "full-sequence", "sixteen", "end-only", "moved-entity", "deleted-entity", "changed-epoch"];

const at = (node: Node, ...path: ReadonlyArray<string>) => path.reduce<Node>((current, key) => current[key] as Node, node);
const compiled = (document: Node) => Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
const variant = (edit: (document: Node) => void) => {
  const document = structuredClone(source);
  edit(document);
  return document;
};
type Cases = (recipe: CompiledRecipe) => ReadonlyArray<ReplayCase>;
const casesOf =
  (edit: (document: { cases: Array<Node> }) => void = () => {}): Cases =>
  (recipe) => {
    const document = JSON.parse(casesSource) as { cases: Array<Node> };
    edit(document);
    return Result.getOrThrow(validateCases(new TextEncoder().encode(JSON.stringify(document)), recipe)).cases;
  };
const none: Cases = () => [];
const compare = (released: (document: Node) => void, candidate: (document: Node) => void, cases: Cases = casesOf()) => {
  const before = compiled(variant(released));
  return diffRecipes(before, compiled(variant((document) => (released(document), candidate(document)))), cases(before));
};
const unchanged = () => {};
const shown = ({ level, direction, path, witness, codecs }: Change) => ({ level, direction, path, ...(witness === undefined ? {} : { witness }), ...(codecs === undefined ? {} : { codecs }) });
const classified = ({ level, changes }: RecipeDiff) => ({ level, changes });
const forTool = (changes: ReadonlyArray<Change>, tool: string) => changes.filter(({ path }) => path === `/tools/${tool}` || path.startsWith(`/tools/${tool}/`)).map(shown);

const closedSession = (document: Node) => void (at(document, "operations", "session", "output").schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false });
const referencedWho = (values: ReadonlyArray<string>) => (document: Node) =>
  void (at(document, "operations", "findConversation").input = { type: "object", properties: { with: { $ref: "#/$defs/Who" } }, required: ["with"], $defs: { Who: { type: "string", enum: values } } });
const titles = (values: ReadonlyArray<string>) => (document: Node) => void (at(document, "operations", "readConversation", "output", "schema", "properties").title = { type: "string", enum: values });

describe("diffRecipes", () => {
  test("requires a major for an optional input made required, with the request it now refuses", () => {
    const diff = compare(unchanged, (document) => void (at(document, "operations", "listConversations", "input").required = ["limit"]));
    expect({ level: diff.level, changes: forTool(diff.changes, "list_conversations") }).toEqual({
      level: "major",
      changes: [{ level: "major", direction: "input", path: "/tools/list_conversations/input/required", witness: {}, codecs: "confirmed" }],
    });
  });

  test("requires a major for a widened output enum, with the result the released contract refuses", () => {
    const diff = compare(titles(["Pat and Ada", "Lee and Ada"]), titles(["Pat and Ada", "Lee and Ada", "Cy"]));
    expect(forTool(diff.changes, "read_conversation")).toEqual([{ level: "major", direction: "result", path: "/tools/read_conversation/result/properties/title", witness: { id: "", title: "Cy", messages: [] }, codecs: "confirmed" }]);
  });

  test("requires a minor for a typed optional input added to a closed tool input", () => {
    const diff = compare(unchanged, (document) => void (at(document, "operations", "session").input = { type: "object", properties: { verbose: { type: "boolean" } } }));
    expect(forTool(diff.changes, "whoami")).toEqual([{ level: "minor", direction: "input", path: "/tools/whoami/input/properties/verbose", witness: { verbose: true }, codecs: "confirmed" }]);
  });

  test("requires a major for an optional output added to a closed object", () => {
    const diff = compare(closedSession, (document) => void (at(document, "operations", "session", "output", "schema", "properties").name = { type: "string" }));
    expect(forTool(diff.changes, "whoami")).toEqual([{ level: "major", direction: "result", path: "/tools/whoami/result/properties/name", witness: { id: "", name: "" }, codecs: "confirmed" }]);
  });

  test("requires a major when a referenced definition drops a permitted input value", () => {
    const diff = compare(referencedWho(["pat", "lee"]), referencedWho(["pat"]));
    expect({ level: diff.level, changes: forTool(diff.changes, "read_conversation") }).toEqual({
      level: "major",
      changes: [
        { level: "major", direction: "input", path: "/tools/read_conversation/input/properties/with", witness: { with: "lee" }, codecs: "confirmed" },
        { level: "major", direction: "caller", path: "/tools/read_conversation", witness: "lee" },
      ],
    });
  });

  test("passes compatible extensions at a minor and a change of prose at a patch", () => {
    const closedInput = (document: Node) => void (at(document, "operations", "session").input = { type: "object", additionalProperties: false });
    const extended = compare(
      (document) => (closedInput(document), closedSession(document)),
      (document) => {
        at(document, "operations", "session").input = { type: "object", properties: { verbose: { type: "boolean" } }, additionalProperties: false };
        at(document, "operations", "session", "output", "schema").required = ["id"];
      },
    );
    expect({ level: extended.level, changes: forTool(extended.changes, "whoami") }).toEqual({
      level: "minor",
      changes: [{ level: "minor", direction: "input", path: "/tools/whoami/input/properties/verbose", witness: { verbose: true }, codecs: "confirmed" }],
    });
    const prose = compare(unchanged, (document) => {
      at(document, "tools", "whoami").description = "Returns the account that is signed in.";
      at(document, "operations", "session", "output", "schema", "properties", "id").description = "The account id.";
    });
    expect({ level: prose.level, changes: prose.changes.map(shown) }).toEqual({ level: "patch", changes: [{ level: "patch", direction: "tool", path: "/tools/whoami" }] });
  });

  test("requires a major for a changed input default and a patch for a changed result default", () => {
    const limit = (value: number) => (document: Node) => void (at(document, "operations", "listConversations", "input", "properties", "limit").default = value);
    const input = compare(limit(20), limit(50));
    expect(forTool(input.changes, "list_conversations")).toEqual([{ level: "major", direction: "input", path: "/tools/list_conversations/input/properties/limit/default", witness: {}, codecs: "unavailable" }]);
    const id = (value: string) => (document: Node) => void (at(document, "operations", "session", "output", "schema", "properties", "id").default = value);
    expect(compare(id("a"), id("b")).changes.map(shown)).toEqual([{ level: "patch", direction: "tool", path: "/tools/whoami" }]);
  });

  test("reports a changed origin, port, grant and transitive effect apart, and a newly reachable authority is breaking", () => {
    const origin = compare(unchanged, (document) => void (at(document, "operations", "findConversation").origin = "http://localhost:8787"));
    const port = compare(unchanged, (document) => void (at(document, "operations", "findConversation").origin = "http://127.0.0.1:8788"));
    const grant = compare(unchanged, (document) => {
      at(document, "operations", "readConversation", "request").headers = { "x-csrf": "{csrf}" };
      at(document, "operations", "readConversation", "request", "slots").csrf = { from: "auth", value: "csrf" };
    });
    const ping = (effect: string) => (document: Node) => {
      at(document, "operations").ping = { ...structuredClone(at(document, "operations", "session")), path: "/api/ping", effect, class: effect === "write" ? "message" : "read" };
      at(document, "tools").ping = { description: "Pings the site.", task: { kind: "single", operation: "ping" } };
    };
    const effect = compare(ping("read"), ping("write"));
    const reach = (changes: ReadonlyArray<Change>) => changes.filter(({ direction }) => ["authority", "grant", "effect"].includes(direction)).map(({ level, direction, path, reason }) => ({ level, direction, path, reason }));
    expect([...reach(origin.changes), ...reach(port.changes), ...reach(grant.changes), ...reach(effect.changes)]).toEqual([
      { level: "major", direction: "authority", path: "/tools/read_conversation", reason: "the tool newly reaches the authority http://localhost:8787" },
      { level: "major", direction: "authority", path: "/operations/findConversation", reason: "the operation moves from the authority http://127.0.0.1:8787 to http://localhost:8787" },
      { level: "major", direction: "authority", path: "/tools/read_conversation", reason: "the tool newly reaches the authority http://127.0.0.1:8788" },
      { level: "major", direction: "authority", path: "/operations/findConversation", reason: "the operation moves from the authority http://127.0.0.1:8787 to http://127.0.0.1:8788" },
      { level: "major", direction: "grant", path: "/tools/read_conversation", reason: "the tool newly sends http://127.0.0.1:8787 cookie csrf" },
      { level: "major", direction: "grant", path: "/operations/readConversation", reason: "the operation newly sends http://127.0.0.1:8787 cookie csrf" },
      { level: "major", direction: "effect", path: "/tools/ping", reason: "the tool now writes" },
      { level: "major", direction: "effect", path: "/operations/ping", reason: "the operation now writes" },
    ]);
    expect([origin.level, port.level, grant.level, effect.level]).toEqual(["major", "major", "major", "major"]);
  });

  test("reports an inserted enum element once at a minor, and reordered unordered ids as no change", () => {
    const inserted = compare(referencedWho(["pat", "lee"]), referencedWho(["cy", "pat", "lee"]));
    expect({ level: inserted.level, changes: inserted.changes.map(shown) }).toEqual({
      level: "minor",
      changes: [
        { level: "minor", direction: "input", path: "/tools/read_conversation/input/properties/with", witness: { with: "cy" }, codecs: "confirmed" },
        { level: "minor", direction: "input", path: "/operations/findConversation/input/properties/with", witness: { with: "cy" }, codecs: "confirmed" },
      ],
    });
    const reordered = compare(referencedWho(["pat", "lee"]), (document) => {
      referencedWho(["lee", "pat"])(document);
      at(document, "operations", "sendMessage", "input").required = ["text", "conversation"];
      document.tools = Object.fromEntries(Object.entries(at(document, "tools")).toReversed());
    });
    expect(classified(reordered)).toEqual({ level: "none", changes: [] });
  });

  test("classifies one meaning reached by two valid patch sequences alike", () => {
    type Operation = { readonly op: "add" | "replace" | "remove"; readonly path: string; readonly value?: unknown };
    const applied = (operations: ReadonlyArray<Operation>) =>
      variant((document) => {
        for (const { op, path, value } of operations) {
          const tokens = path.split("/").slice(1).map(JsonPointer.unescapeToken);
          const parent = at(document, ...tokens.slice(0, -1));
          const last = tokens.at(-1) ?? "";
          if (op === "remove") delete parent[last];
          else parent[last] = structuredClone(value);
        }
      });
    const direct = applied([{ op: "replace", path: "/operations/session/input", value: { type: "object", properties: { verbose: { type: "boolean" } } } }]);
    const stepwise = applied([
      { op: "add", path: "/operations/session/input/properties", value: {} },
      { op: "add", path: "/operations/session/input/required", value: [] },
      { op: "add", path: "/operations/session/input/properties/verbose", value: { type: "string" } },
      { op: "replace", path: "/operations/session/input/properties/verbose", value: { type: "boolean" } },
    ]);
    const released = compiled(source);
    const [first, second] = [diffRecipes(released, compiled(direct), casesOf()(released)), diffRecipes(released, compiled(stepwise), casesOf()(released))];
    expect(second.changes.map(shown)).toEqual(first.changes.map(shown));
    expect([first.level, second.level]).toEqual(["major", "major"]);
  });

  test("requires a major for an inconclusive comparison", () => {
    const listed = ["", "a", "b", "z", "0", "aa", "bb", "zz", "00", "aaa", "bbb", "zzz", "000"];
    const diff = compare(titles(listed), (document) => void (at(document, "operations", "readConversation", "output", "schema", "properties").title = { type: "string", maxLength: 3 }));
    expect(forTool(diff.changes, "read_conversation").map(({ level, direction, path }) => ({ level, direction, path }))).toEqual([{ level: "major", direction: "result", path: "/tools/read_conversation/result/properties/title" }]);
    expect(diff.changes.every((change) => change.direction !== "result" || change.inconclusive === true)).toBe(true);
  });

  test("follows a reference under a property named like a literal keyword", () => {
    for (const name of ["default", "enum", "const", "examples"]) {
      const mode = (values: ReadonlyArray<string>) => (document: Node) =>
        void (at(document, "operations", "session").input = { type: "object", properties: { [name]: { $ref: "#/$defs/Mode" } }, $defs: { Mode: { type: "string", enum: values } } });
      const diff = compare(mode(["full", "short"]), mode(["short"]));
      expect({ name, level: diff.level, changes: forTool(diff.changes, "whoami") }).toEqual({
        name,
        level: "major",
        changes: [{ level: "major", direction: "input", path: `/tools/whoami/input/properties/${name}`, witness: { [name]: "full" }, codecs: "confirmed" }],
      });
    }
  });

  test("requires a major when a fractional number range becomes integers, with a fractional released request", () => {
    const n = (schema: Node) => (document: Node) => void (at(document, "operations", "session").input = { type: "object", properties: { n: schema } });
    const integral = compare(n({ type: "number", minimum: 0, maximum: 0.25 }), n({ type: "integer", minimum: 0, maximum: 1 }));
    expect({ level: integral.level, majors: forTool(integral.changes, "whoami").filter(({ level }) => level === "major") }).toEqual({
      level: "major",
      majors: [{ level: "major", direction: "input", path: "/tools/whoami/input/properties/n/type", witness: { n: 0.25 }, codecs: "confirmed" }],
    });
    const shrunk = compare(n({ type: "number", minimum: 0, maximum: 0.25 }), n({ type: "number", minimum: 0, maximum: 0.125 }));
    expect(forTool(shrunk.changes, "whoami")).toEqual([{ level: "major", direction: "input", path: "/tools/whoami/input/properties/n/maximum", witness: { n: 0.25 }, codecs: "confirmed" }]);
    const unproved = compare(n({ type: "number", minimum: 2 ** 52, maximum: 2 ** 52 + 2 }), n({ type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
    expect(unproved.changes.filter(({ path, level }) => path.startsWith("/tools/whoami/") && level === "major").map(({ path, inconclusive }) => ({ path, inconclusive }))).toEqual([{ path: "/tools/whoami/input/properties/n/type", inconclusive: true }]);
  });

  test("compares an array bound of 2^32 items without building the array", () => {
    const huge = (document: Node) => void (at(document, "operations", "listConversations", "output", "schema").minItems = 4294967296);
    expect(classified(compare(huge, unchanged))).toEqual({ level: "none", changes: [] });
    const widened = compare(huge, (document) => void (at(document, "operations", "listConversations", "output", "schema", "items", "properties").unread = { type: "boolean" }));
    expect({ level: widened.level, changes: forTool(widened.changes, "list_conversations") }).toEqual({
      level: "minor",
      changes: [{ level: "minor", direction: "result", path: "/tools/list_conversations/result/properties/items/items/properties/unread", codecs: "unavailable" }],
    });
    const named = (properties: Node) => (document: Node) => void (at(document, "operations", "session").input = { type: "object", properties: { name: { type: "string", minLength: 4294967296 }, ...properties }, required: ["name"] });
    expect(forTool(compare(named({}), named({ verbose: { type: "boolean" } })).changes, "whoami")).toEqual([{ level: "minor", direction: "input", path: "/tools/whoami/input/properties/verbose", codecs: "unavailable" }]);
  });

  test("compares operations by id: a renamed paging operation is major with the old continuation", () => {
    const renamed = compare(unchanged, (document) => {
      const operations = at(document, "operations");
      operations.listConversationsV2 = operations.listConversations;
      delete operations.listConversations;
      at(document, "tools", "list_conversations", "task").list = "listConversationsV2";
      at(document, "tools", "list_conversation_details", "task").list = "listConversationsV2";
    });
    expect({ level: renamed.level, changes: renamed.changes.filter(({ direction }) => direction === "operation" || direction === "caller").map(shown) }).toEqual({
      level: "major",
      changes: [
        ...listCases.map((witness) => ({ level: "major" as const, direction: "caller" as const, path: "/tools/list_conversations", witness })),
        { level: "major", direction: "operation", path: "/operations/listConversations", witness: continuationOfCase("second-page") },
        { level: "minor", direction: "operation", path: "/operations/listConversationsV2" },
      ],
    });
  });

  test("reports a swap of origins between two roles per operation", () => {
    const origins = (lookup: string, read: string) => (document: Node) => {
      at(document, "operations", "findConversation").origin = lookup;
      at(document, "operations", "readConversation").origin = read;
    };
    const swapped = compare(origins("http://127.0.0.1:8787", "http://localhost:8787"), origins("http://localhost:8787", "http://127.0.0.1:8787"), none);
    expect({ level: swapped.level, authority: swapped.changes.filter(({ direction }) => direction === "authority").map(({ path, reason }) => ({ path, reason })) }).toEqual({
      level: "major",
      authority: [
        { path: "/operations/findConversation", reason: "the operation moves from the authority http://127.0.0.1:8787 to http://localhost:8787" },
        { path: "/operations/readConversation", reason: "the operation moves from the authority http://localhost:8787 to http://127.0.0.1:8787" },
      ],
    });
  });

  test("runs each released case through the candidate's input check and request builder", () => {
    const defaultPage = casesOf((document) =>
      document.cases.push({
        id: "default-page",
        tool: "list_conversations",
        input: {},
        binding: { account: "a", subject: "a" },
        expect: { result: { items: [] } },
        exchanges: [{ request: { method: "GET", url: "http://127.0.0.1:8787/api/conversations" }, reply: { status: 200, json: { account: { id: "a" }, items: [] } } }],
      }),
    );
    const diff = compare(unchanged, (document) => void (at(document, "operations", "listConversations").path = "/api/conversations/{limit}"), defaultPage);
    expect({ level: diff.level, callers: diff.changes.filter(({ direction }) => direction === "caller").map(({ path, witness }) => ({ path, witness })), notes: diff.notes.map((note) => note.case) }).toEqual({
      level: "major",
      callers: [
        { path: "/tools/list_conversation_details", witness: "two-details" },
        { path: "/tools/list_conversations", witness: "default-page" },
      ],
      notes: listCases,
    });
  });

  test("replays each released case on the candidate and requires a major for a changed result, error or task behaviour", () => {
    const callers = ({ level, changes, notes }: RecipeDiff) => ({ level, callers: changes.filter(({ direction }) => direction === "caller").map(({ witness }) => witness), notes: notes.map((note) => note.case) });
    const projected = compare(unchanged, (document) => void (at(document, "operations", "session").projection = { id: "#/account/name" }));
    const capped = compare(unchanged, (document) => void (at(document, "tools", "list_conversation_details", "task").cap = 1));
    const remapped = compare(unchanged, (document) => void (at(document, "auth").errors = [{ status: 401, error: "UpstreamChanged" }, { status: 429, error: "Cooldown" }]));
    const repaired = compare(unchanged, (document) => void (at(document, "operations", "listConversations").path = "/api/conversation-list"));
    expect([callers(projected), callers(capped), callers(remapped), callers(repaired)]).toEqual([
      { level: "major", callers: ["signed-in"], notes: [] },
      { level: "major", callers: ["two-details"], notes: [] },
      { level: "major", callers: ["signed-out", "signed-out"], notes: [] },
      { level: "patch", callers: [], notes: ["two-details", ...listCases] },
    ]);
  });

  test("compares a list by its results: a patch for the same fields, a major for another source of one field", () => {
    const listed = (fields: Node) => (document: Node) => void (at(document, "operations", "listConversations").projection = { each: "#/items", fields });
    const outcome = ({ level, changes }: RecipeDiff) => ({ level, callers: changes.filter(({ direction }) => direction === "caller").map(({ path, witness }) => ({ path, witness })) });
    const same = { id: "#/id", title: "#/title" };
    expect(outcome(compare(unchanged, listed(same)))).toEqual({ level: "patch", callers: [] });
    expect(outcome(compare(listed(same), listed({ id: "#/id", title: "#/id" })))).toEqual({ level: "major", callers: listCases.map((witness) => ({ path: "/tools/list_conversations", witness })) });
  });

  test("requires a major when an optional input field is removed, because the tool input is closed", () => {
    const unread = (document: Node) => {
      const list = at(document, "operations", "listConversations");
      at(list, "input", "properties").unread = { type: "boolean" };
      list.request = { ...at(list, "request"), query: [...(at(list, "request").query as ReadonlyArray<object>), { name: "unread", value: "{unread}" }] };
      at(list, "request", "slots").unread = { from: "input", field: "unread" };
    };
    const withoutUnread = (document: Node) => {
      const list = at(document, "operations", "listConversations");
      delete at(list, "input", "properties").unread;
      list.request = { ...at(list, "request"), query: (at(list, "request").query as ReadonlyArray<{ readonly name: string }>).filter(({ name }) => name !== "unread") };
      delete at(list, "request", "slots").unread;
    };
    expect(forTool(compare(unread, withoutUnread).changes, "list_conversations")).toEqual([
      { level: "major", direction: "input", path: "/tools/list_conversations/input/properties/unread", witness: { unread: true }, codecs: "confirmed" },
    ]);
  });

  test("describes a listThenDetail result as an object with items", () => {
    const pinned = (document: Node) => void (at(document, "operations", "conversationDetail", "output", "schema", "properties").pinned = { type: "boolean" });
    expect(forTool(compare(unchanged, pinned).changes, "list_conversation_details").map(({ path }) => path)).toEqual(["/tools/list_conversation_details/result/properties/items/items/properties/pinned"]);
  });

  test("requires a major when a property with a default is removed from a closed tool input", () => {
    const withDefault = (document: Node) => void (at(document, "operations", "listConversations", "input", "properties", "limit").default = 20);
    const removed = compare(withDefault, (document) => {
      const list = at(document, "operations", "listConversations");
      list.input = { type: "object" };
      list.request = { query: [{ name: "cursor", value: "{cursor}" }] };
    });
    expect({ level: removed.level, changes: forTool(removed.changes, "list_conversations") }).toEqual({
      level: "major",
      changes: [
        { level: "major", direction: "input", path: "/tools/list_conversations/input/properties/limit", witness: { limit: 1 }, codecs: "confirmed" },
        { level: "major", direction: "input", path: "/tools/list_conversations/input/properties/limit/default", witness: {}, codecs: "unavailable" },
        { level: "major", direction: "caller", path: "/tools/list_conversations", witness: "second-page" },
        { level: "major", direction: "caller", path: "/tools/list_conversations", witness: "end-only" },
      ],
    });
  });

  test("bounds the whole witness across nested arrays", () => {
    const matrix = (values: ReadonlyArray<string>) => (document: Node) => {
      const nest = (items: Node): Node => ({ type: "array", minItems: 64, maxItems: 64, items });
      at(document, "operations", "session").input = { type: "object", properties: { matrix: nest(nest(nest({ type: "string", enum: values }))) } };
    };
    const diff = compare(matrix(["x", "y"]), matrix(["x"]));
    expect({ level: diff.level, changes: forTool(diff.changes, "whoami") }).toEqual({
      level: "major",
      changes: [{ level: "major", direction: "input", path: "/tools/whoami/input/properties/matrix/items/items/items", codecs: "unavailable" }],
    });
  });

  test("bounds the expanded gap paths of a shared definition chain and keeps the major", () => {
    const chain = (values: ReadonlyArray<string>) => (document: Node) => {
      const definitions = Object.fromEntries(Array.from({ length: 14 }, (_, level) => [`D${level}`, { type: "object", properties: { a: { $ref: `#/$defs/D${level + 1}` }, b: { $ref: `#/$defs/D${level + 1}` } } }]));
      at(document, "operations", "session").input = { type: "object", properties: { tree: { $ref: "#/$defs/D0" } }, $defs: { ...definitions, D14: { type: "string", enum: values } } };
    };
    const diff = compare(chain(["x", "y"]), chain(["x"]));
    expect({
      level: diff.level,
      bounded: diff.changes.length <= 300,
      witnessed: diff.changes.some(({ level, witness }) => level === "major" && witness !== undefined),
      omitted: diff.notes.some(({ reason }) => reason.startsWith("the comparison omits")),
    }).toEqual({ level: "major", bounded: true, witnessed: true, omitted: true });
  });

  test("names a spare member that neither side declares when a closed object opens", () => {
    const names = ["extra", ...Array.from({ length: 8 }, (_, index) => `extra${index}`), "extra-member"];
    const dictionary = (additionalProperties: boolean) => (document: Node) =>
      void (at(document, "operations", "session").input = {
        type: "object",
        properties: { dictionary: { type: "object", properties: Object.fromEntries(names.map((name) => [name, { type: ["string", "null"] }])), additionalProperties } },
      });
    const opened = compare(dictionary(false), dictionary(true));
    expect({ level: opened.level, changes: forTool(opened.changes, "whoami") }).toEqual({
      level: "minor",
      changes: [{ level: "minor", direction: "input", path: "/tools/whoami/input/properties/dictionary/additionalProperties", witness: { dictionary: { extra8: null } }, codecs: "confirmed" }],
    });
  });

  test("keeps the class and the representative paths independent of property order once the gap budget is spent", () => {
    const names = ["extra", ...Array.from({ length: 8 }, (_, index) => `extra${index}`), "extra-member"];
    const variants = (order: ReadonlyArray<"widen" | "dictionary">) => {
      const input = (exhaust: ReadonlyArray<string>, widen: ReadonlyArray<string>, additionalProperties: boolean) => (document: Node) => {
        const members = { widen: { type: "string", enum: widen }, dictionary: { type: "object", properties: Object.fromEntries(names.map((name) => [name, { type: ["string", "null"] }])), additionalProperties } };
        at(document, "operations", "session").input = { type: "object", properties: { exhaust: { type: "string", enum: exhaust }, bundle: { type: "object", properties: Object.fromEntries(order.map((name) => [name, members[name]])) } } };
      };
      return compare(input(["base"], ["a"], false), input(["base", ...Array.from({ length: 256 }, (_, index) => `v${index}`)], ["a", "b"], true), none);
    };
    const observed = (diff: RecipeDiff) => ({ level: diff.level, refuted: diff.changes.filter(({ codecs }) => codecs === "refuted").length, paths: diff.changes.map(({ path }) => path).filter((path) => path.includes("/bundle")) });
    const [first, second] = [observed(variants(["widen", "dictionary"])), observed(variants(["dictionary", "widen"]))];
    expect({ first: first.level, refuted: first.refuted, bundled: first.paths.length > 0, same: second }).toEqual({ first: "minor", refuted: 0, bundled: true, same: first });
  });

  test("requires an inconclusive major when the candidate cannot replay a released case", () => {
    const paged = compare(unchanged, (document) => void (at(document, "operations", "listConversations").paging = { kind: "pageNumber", page: "cursor", first: 1 }));
    expect({ level: paged.level, callers: paged.changes.filter(({ direction }) => direction === "caller").map(({ witness, inconclusive }) => ({ witness, inconclusive })), notes: paged.notes }).toEqual({
      level: "major",
      callers: listCases.map((witness) => ({ witness, inconclusive: true })),
      notes: [],
    });
  });

  test("requires a major when a retained paging tool switches its continuation identity", () => {
    const copy = (document: Node) => void (at(document, "operations").listConversationsV2 = structuredClone(at(document, "operations", "listConversations")));
    const switched = compare(copy, (document) => void (at(document, "tools", "list_conversations", "task").list = "listConversationsV2"), none);
    expect({ level: switched.level, changes: switched.changes.filter(({ direction }) => direction === "tool").map(shown) }).toEqual({
      level: "major",
      changes: [{ level: "major", direction: "tool", path: "/tools/list_conversations/task/list", witness: "listConversations:1:next" }],
    });
  });

  test("names the origin and path of an added operation and the authority of an added tool", () => {
    const added = compare(unchanged, (document) => {
      at(document, "operations").ping = { ...structuredClone(at(document, "operations", "session")), origin: "http://localhost:8788", path: "/api/ping" };
      at(document, "tools").ping = { description: "Pings the site.", task: { kind: "single", operation: "ping" } };
    });
    expect({ level: added.level, changes: added.changes.map(({ level, direction, path, reason }) => ({ level, direction, path, reason })) }).toEqual({
      level: "minor",
      changes: [
        { level: "minor", direction: "tool", path: "/tools/ping", reason: "the candidate adds the tool, which reaches http://localhost:8788" },
        { level: "minor", direction: "operation", path: "/operations/ping", reason: "the candidate adds the operation at the origin http://localhost:8788 with the path /api/ping" },
      ],
    });
  });

  test("compares the default beside a reference and the default of an added optional input", () => {
    const limit = (value: number) => (document: Node) => {
      const input = at(document, "operations", "listConversations", "input");
      input.properties = { limit: { $ref: "#/$defs/Limit", default: value } };
      input.$defs = { Limit: { type: "integer", minimum: 1, maximum: 50 } };
    };
    expect(forTool(compare(limit(20), limit(50)).changes, "list_conversations")).toEqual([
      { level: "major", direction: "input", path: "/tools/list_conversations/input/properties/limit/default", witness: {}, codecs: "unavailable" },
    ]);
    const added = compare(unchanged, (document) => void (at(document, "operations", "session").input = { type: "object", properties: { verbose: { type: "boolean", default: false } } }));
    expect(forTool(added.changes, "whoami")).toEqual([
      { level: "major", direction: "input", path: "/tools/whoami/input/properties/verbose/default", witness: {}, codecs: "unavailable" },
      { level: "minor", direction: "input", path: "/tools/whoami/input/properties/verbose", witness: { verbose: true }, codecs: "confirmed" },
    ]);
  });

  test("reads the compiled summary: a higher weighted cost is major and a lower one minor", () => {
    const weight = (value: number) => (document: Node) => void (at(document, "operations", "sendMessage").weight = value);
    const costs = ({ changes }: RecipeDiff) => changes.filter(({ direction }) => direction === "cost").map(({ level, path, reason }) => ({ level, path, reason }));
    const [raised, lowered] = [compare(weight(2), weight(3)), compare(weight(3), weight(2))];
    expect({ raised: [raised.level, costs(raised)], lowered: [lowered.level, costs(lowered)] }).toEqual({
      raised: ["major", ["post_message", "send_message"].map((tool) => ({ level: "major", path: `/tools/${tool}/cost/classes/message`, reason: "cost/classes/message rises from 2 to 3" }))],
      lowered: ["minor", ["post_message", "send_message"].map((tool) => ({ level: "minor", path: `/tools/${tool}/cost/classes/message`, reason: "cost/classes/message falls from 3 to 2" }))],
    });
  });

  test("requires a major for a tool that reaches a further entity, and none for one that it no longer reaches", () => {
    const invalidates = (entities: ReadonlyArray<string>) => (document: Node) => void (at(document, "operations", "sendMessage").invalidates = entities.map((entity) => ({ entity, key: "conversation" })));
    const entities = ({ changes }: RecipeDiff) => changes.filter(({ direction }) => direction === "entity").map(({ level, path, reason }) => ({ level, path, reason }));
    const [further, fewer] = [compare(invalidates(["conversation"]), invalidates(["conversation", "message"])), compare(invalidates(["conversation", "message"]), invalidates(["conversation"]))];
    expect({ further: [further.level, entities(further)], fewer: entities(fewer) }).toEqual({
      further: ["major", ["post_message", "send_message"].map((tool) => ({ level: "major", path: `/tools/${tool}`, reason: "the tool newly reaches the entity message" }))],
      fewer: [],
    });
  });

  test("keeps the order of literal arrays and treats equivalent open schemas and unchanged dictionaries as equal", () => {
    const body = (order: ReadonlyArray<string>) => (document: Node) => void (at(document, "operations", "sendMessage", "request", "body").value = { text: "{text}", token: "{token}", required: order });
    const literal = compare(body(["first", "second"]), body(["second", "first"]));
    expect({ level: literal.level, changes: literal.changes.map(({ level, direction, path }) => ({ level, direction, path })) }).toEqual({
      level: "patch",
      changes: [
        { level: "patch", direction: "document", path: "/operations/sendMessage/request/body/value/required/0" },
        { level: "patch", direction: "document", path: "/operations/sendMessage/request/body/value/required/1" },
      ],
    });
    const catchall = (extra: Node | boolean) => (document: Node) => void (at(document, "operations", "session").input = { type: "object", additionalProperties: extra });
    const described = (document: Node) => void (at(document, "operations", "session").input = { type: "object", additionalProperties: {}, description: "Any input." });
    expect([classified(compare(catchall(true), catchall({}))), classified(compare(catchall({}), catchall(true))), classified(compare(catchall(true), described))]).toEqual([
      { level: "none", changes: [] },
      { level: "none", changes: [] },
      { level: "patch", changes: [{ level: "patch", direction: "tool", path: "/tools/whoami", reason: "the tool changes in prose or form, not in meaning" }] },
    ]);
    const dictionaries = (document: Node) => {
      const list = at(document, "operations", "listConversations");
      list.input = { type: "object", additionalProperties: { type: "integer" } };
      list.request = { query: [{ name: "cursor", value: "{cursor}" }] };
      at(document, "operations", "conversationDetail").input = { type: "object", additionalProperties: { type: "string" } };
    };
    const relabelled = compare(dictionaries, (document) => void (at(document, "tools", "list_conversation_details").description = "Lists conversations with all details."), none);
    const narrowed = compare(dictionaries, (document) => void (at(document, "operations", "conversationDetail", "output", "schema", "properties").title = { type: "string", enum: ["Pat and Ada", "Lee and Ada"] }), none);
    expect({ level: narrowed.level, inconclusive: narrowed.changes.filter(({ inconclusive }) => inconclusive === true).length }).toEqual({ level: "minor", inconclusive: 0 });
    const annotated = compare(dictionaries, (document) => void (at(document, "operations", "listConversations", "input").description = "Extra numeric filters."), none);
    const form = "the tool changes in prose or form, not in meaning";
    expect([classified(compare(dictionaries, unchanged, none)), classified(relabelled), classified(annotated)]).toEqual([
      { level: "none", changes: [] },
      { level: "patch", changes: [{ level: "patch", direction: "tool", path: "/tools/list_conversation_details", reason: form }] },
      {
        level: "patch",
        changes: [
          { level: "patch", direction: "tool", path: "/tools/list_conversation_details", reason: form },
          { level: "patch", direction: "tool", path: "/tools/list_conversations", reason: form },
        ],
      },
    ]);
  });

  test("reports the ordered structural diff beside the classification", () => {
    const inserted = compare(referencedWho(["pat", "lee"]), referencedWho(["pat", "cy", "lee"]));
    expect({ level: inserted.level, structure: inserted.structure }).toEqual({
      level: "minor",
      structure: [
        { op: "replace", path: "/operations/findConversation/input/$defs/Who/enum/1", value: "cy" },
        { op: "add", path: "/operations/findConversation/input/$defs/Who/enum/2", value: "lee" },
      ],
    });
  });

  test("requires a major for an added, changed or removed write condition, and none for the same condition", () => {
    const bound = (document: Node) => {
      at(document, "operations", "sendMessage", "request", "headers")["x-account"] = "{subject}";
      at(document, "operations", "sendMessage", "request", "slots")["subject"] = { from: "binding", value: "subject" };
    };
    const unconditioned = (document: Node) => {
      bound(document);
      delete at(document, "operations", "sendMessage")["condition"];
    };
    const conditioned = (mismatch: number) => (document: Node) => {
      bound(document);
      at(document, "operations", "sendMessage").condition = { provider: "the acting account in x-account", mismatch };
    };
    const major = { level: "major", changes: [{ level: "major", direction: "operation", path: "/operations/sendMessage/condition", reason: "the candidate changes the declared condition of the operation" }] } as const;
    expect(
      [compare(unconditioned, conditioned(403), none), compare(conditioned(403), conditioned(999), none), compare(conditioned(403), (document) => void delete at(document, "operations", "sendMessage")["condition"], none), compare(conditioned(403), unchanged, none)].map(classified),
    ).toEqual([major, major, major, { level: "none", changes: [] } as const]);
  });

  test("requires a major for an added, changed or removed checkpoint marker, and none for the same markers", () => {
    const marked = (markers: ReadonlyArray<Node>) => (document: Node) => void (at(document, "auth").checkpoint = markers);
    const text = marked([{ text: "/checkpoint/challenge" }]);
    const major = { level: "major", changes: [{ level: "major", direction: "document", path: "/auth/checkpoint", reason: "the candidate changes the markers that settle a reply as AccountCheckpoint" }] } as const;
    expect(
      [
        compare(unchanged, text, none),
        compare(text, marked([{ selector: "#/challenge" }]), none),
        compare(text, (document) => void delete at(document, "auth")["checkpoint"], none),
        compare(text, marked([{ text: "/checkpoint/challenge" }, { location: "/checkpoint/" }]), none),
        compare(marked([{ location: "/checkpoint/" }]), marked([{ location: "/checkpoint/challenge/" }]), none),
        compare(text, unchanged, none),
      ].map(classified),
    ).toEqual([major, major, major, major, major, { level: "none", changes: [] } as const]);
  });

  test("requires a major for an added, changed or removed signed-out marker, and none for the same markers", () => {
    const marked = (location: string) => (document: Node) => void (at(document, "auth").signedOut = [{ location }]);
    const major = { level: "major", changes: [{ level: "major", direction: "document", path: "/auth/signedOut", reason: "the candidate changes the redirect targets that settle a probe as SignedOut" }] } as const;
    const removed = (document: Node) => void delete at(document, "auth")["signedOut"];
    expect([compare(unchanged, marked("/login"), none), compare(marked("/login"), marked("/uas/login"), none), compare(marked("/login"), removed, none), compare(marked("/login"), unchanged, none)].map(classified)).toEqual([
      major,
      major,
      major,
      { level: "none", changes: [] } as const,
    ]);
  });
});

describe("the account kind in the recipe diff", () => {
  const open = JSON.parse(readFileSync(new URL("../../fixtures/site/open/recipe.json", import.meta.url), "utf8")) as Node;
  const session = structuredClone(open);
  at(session, "auth").kind = "browserSession";
  at(session, "operations", "status").subject = "#/status";
  const added = structuredClone(open);
  at(added, "auth").kind = "browserSession";
  at(added, "auth").probe = "session";
  at(added, "operations").session = { ...structuredClone(at(open, "operations", "status")), path: "/session", projection: { id: "#/account/id" }, output: { schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }, subject: "#/account/id" };
  const kindChange = { level: "major", direction: "document", path: "/auth/kind" } as const;
  const kindOf = ({ level, changes }: RecipeDiff) => ({ level, kind: changes.filter(({ path }) => path === "/auth/kind").map(shown) });

  test("requires a major at /auth/kind from browserSession to anonymous, and back to a candidate that adds its own subject probe", () => {
    expect({ forward: kindOf(diffRecipes(compiled(session), compiled(open))), reverse: kindOf(diffRecipes(compiled(open), compiled(added))), same: diffRecipes(compiled(open), compiled(open)).level }).toEqual({
      forward: { level: "major", kind: [kindChange] },
      reverse: { level: "major", kind: [kindChange] },
      same: "none",
    });
  });
});

describe("the encoded projection of a native codec", () => {
  test("emits a recursive definition with the renamed wire key and a self-reference", () => {
    interface Category {
      readonly name: string;
      readonly children: ReadonlyArray<Category>;
    }
    interface CategoryEncoded {
      readonly display_name: string;
      readonly children: ReadonlyArray<CategoryEncoded>;
    }
    const Category: Schema.Codec<Category, CategoryEncoded> = Schema.Struct({
      name: Schema.String,
      children: Schema.Array(Schema.suspend((): Schema.Codec<Category, CategoryEncoded> => Category)),
    }).pipe(Schema.encodeKeys({ name: "display_name" }));
    const { schema, definitions } = Schema.toJsonSchemaDocument(Schema.toEncoded(Category));
    const reference = (schema as { readonly $ref?: string }).$ref ?? "";
    const definition = definitions[JsonPointer.unescapeToken(reference.slice("#/$defs/".length))] as { readonly properties?: { readonly [name: string]: { readonly items?: { readonly $ref?: string } } } } | undefined;
    expect({ reference: reference.startsWith("#/$defs/"), keys: Object.keys(definition?.properties ?? {}).toSorted(), child: definition?.properties?.["children"]?.items?.$ref }).toEqual({
      reference: true,
      keys: ["children", "display_name"],
      child: reference,
    });
  });

  test("reports a removed alias as breaking, an added alias as minor, and a changed outcome, subject or evidence declaration as major", () => {
    const aliased = (aliases: Node) => (document: Node) => void (at(document, "tools", "list_conversations").aliases = aliases);
    const removed = compare(aliased({ size: "limit" }), aliased({}), none);
    const added = compare(unchanged, aliased({ size: "limit" }), none);
    const aliasChanges = (diff: RecipeDiff) => diff.changes.filter(({ path }) => path.includes("/aliases/")).map(shown);
    expect({ removed: aliasChanges(removed), added: aliasChanges(added), levels: [removed.level, added.level] }).toEqual({
      removed: [{ level: "major", direction: "input", path: "/tools/list_conversations/aliases/size" }],
      added: [{ level: "minor", direction: "input", path: "/tools/list_conversations/aliases/size" }],
      levels: ["major", "minor"],
    });
    const outcome = (status: number) => (document: Node) => void (at(document, "operations", "sendMessage").outcomes = [{ status, equal: { "#/token": { from: "role", role: "token", field: "token" } }, outcome: "committed" }]);
    const declared = (diff: RecipeDiff) => diff.changes.filter(({ direction }) => direction === "operation").map(shown);
    expect(declared(compare(outcome(200), outcome(201), none))).toEqual([{ level: "major", direction: "operation", path: "/operations/sendMessage/outcomes" }]);
    expect(declared(compare(unchanged, (document) => void (at(document, "operations", "readConversation").subject = "#/owner"), none))).toEqual([{ level: "major", direction: "operation", path: "/operations/readConversation/subject" }]);
    const evidence = { scope: "account", filter: [], order: "newestFirst", identity: "id", covered: ["id"], end: "#/end" };
    expect(declared(compare(unchanged, (document) => void (at(document, "operations", "listConversations").evidence = evidence), none))).toEqual([{ level: "major", direction: "operation", path: "/operations/listConversations/evidence" }]);
  });

  test("reports a changed subject of the auth probe and of a per-origin probe as major at its pointer", () => {
    const probes = (session: string, transportSession: string) => (document: Node) => {
      at(document, "operations", "transportSession").subject = transportSession;
      at(document, "operations", "session").subject = session;
    };
    const declared = (diff: RecipeDiff) => diff.changes.filter(({ direction }) => direction === "operation").map(shown);
    expect([declared(compare(probes("#/account/id", "#/account/id"), probes("#/account/name", "#/account/id"), none)), declared(compare(probes("#/account/id", "#/account/id"), probes("#/account/id", "#/account/name"), none))]).toEqual([
      [{ level: "major", direction: "operation", path: "/operations/session/subject" }],
      [{ level: "major", direction: "operation", path: "/operations/transportSession/subject" }],
    ]);
  });

  test("names a cookie grant by the origin that declares the derived value", () => {
    const transport = "http://127.0.0.1:8788";
    const origins = (document: Node) => {
      at(document, "auth").origins = { [transport]: { probe: "transportSession", derived: { csrf: { cookie: "transport_csrf", transform: "raw" } } } };
      at(document, "operations").transportSession = { ...structuredClone(at(document, "operations", "session")), origin: transport };
    };
    const moved = compare(origins, (document) => void (at(document, "operations", "sendMessage").origin = transport), none);
    expect(moved.changes.filter(({ direction }) => direction === "grant").map(({ path, reason }) => ({ path, reason }))).toEqual([
      ...["post_message", "send_message"].flatMap((tool) => [
        { path: `/tools/${tool}`, reason: "the tool newly sends http://127.0.0.1:8788 cookie transport_csrf" },
        { path: `/tools/${tool}`, reason: "the tool no longer sends http://127.0.0.1:8787 cookie csrf" },
      ]),
      { path: "/operations/sendMessage", reason: "the operation newly sends http://127.0.0.1:8788 cookie transport_csrf" },
      { path: "/operations/sendMessage", reason: "the operation no longer sends http://127.0.0.1:8787 cookie csrf" },
    ]);
  });

  test("requires a major for a changed legacy key, direction or author of an entity", () => {
    const message = (entity: Node) => (document: Node) => {
      Object.assign(at(document, "entities", "message"), { legacy: "sentAt", direction: { at: "#/direction", outgoing: "out", incoming: "in" }, author: "#/author/id" }, entity);
    };
    const released = message({});
    const changed = (entity: Node) => {
      const diff = compare(released, message(entity), none);
      return { level: diff.level, changes: diff.changes.filter(({ direction }) => direction === "entity").map(shown) };
    };
    expect([changed({ legacy: "text" }), changed({ direction: { at: "#/direction", outgoing: "in", incoming: "out" } }), changed({ author: "#/sentAt" })]).toEqual([
      { level: "major", changes: [{ level: "major", direction: "entity", path: "/entities/message/legacy" }] },
      { level: "major", changes: [{ level: "major", direction: "entity", path: "/entities/message/direction" }] },
      { level: "major", changes: [{ level: "major", direction: "entity", path: "/entities/message/author" }] },
    ]);
  });

  test("classifies an added tool group and a changed entity label alone as a patch", () => {
    const labelled = (label: string) => (document: Node) => void (at(document, "entities", "conversation").label = label);
    const diff = compare(labelled("Conversation"), (document) => {
      at(document, "tools", "send_message").group = "Messages";
      labelled("Thread")(document);
    });
    expect({ level: diff.level, changes: diff.changes.map(shown) }).toEqual({
      level: "patch",
      changes: [
        { level: "patch", direction: "document", path: "/entities/conversation/label" },
        { level: "patch", direction: "document", path: "/tools/send_message/group" },
      ],
    });
  });

  test("classifies a changed class label and an added route label alone as a patch", () => {
    const labelled = (label: string) => (document: Node) => void (at(document, "limits", "classes", "message").label = label);
    const diff = compare(labelled("Messages"), (document) => {
      labelled("Direct messages")(document);
      at(document, "limits", "routes", "api").label = "Requests";
    });
    expect({ level: diff.level, changes: diff.changes.map(shown) }).toEqual({
      level: "patch",
      changes: [
        { level: "patch", direction: "document", path: "/limits/classes/message/label" },
        { level: "patch", direction: "document", path: "/limits/routes/api/label" },
      ],
    });
  });

  test("requires a major for a removed entity that an operation returns or that declares legacy, direction or author", () => {
    const without = (name: string) => (document: Node) => {
      delete at(document, "entities")[name];
      delete at(document, "views")[name];
      for (const operation of Object.values(at(document, "operations")) as Array<Node>) {
        const output = at(operation, "output");
        if (output["entity"] === name) {
          delete output["entity"];
          delete operation["evidence"];
        }
        const invalidates = (operation["invalidates"] as Array<Node> | undefined)?.filter(({ entity }) => entity !== name);
        if (invalidates === undefined || invalidates.length === 0) delete operation["invalidates"];
        else operation["invalidates"] = invalidates;
        if ((operation["rows"] as Array<Node> | undefined)?.some(({ entity }) => entity === name)) delete operation["rows"];
      }
    };
    const unused = (document: Node) => {
      delete at(document, "operations", "readReceipt", "output")["entity"];
      delete at(document, "operations", "listMessages", "output")["entity"];
      delete at(document, "operations", "listMessages")["evidence"];
      delete at(document, "entities", "message")["direction"];
      delete at(document, "entities", "message")["author"];
    };
    const removal = (released: (document: Node) => void, name: string) => compare((document) => {
      unused(document);
      released(document);
    }, without(name), none).changes.filter(({ direction }) => direction === "entity").map(shown);
    const legacy = (document: Node) => void (at(document, "entities", "message").legacy = "sentAt");
    const returned = (document: Node) => void (at(document, "operations", "readConversation", "output").entity = "message");
    expect([removal(legacy, "message"), removal(returned, "message"), removal(unchanged, "message")]).toEqual([
      [{ level: "major", direction: "entity", path: "/entities/message" }],
      [{ level: "major", direction: "entity", path: "/entities/message" }],
      [],
    ]);
  });
});

describe("the identity request in the recipe diff", () => {
  const transport = "http://127.0.0.1:8788";
  const asked = (id: string) => (document: Node) => {
    const properties = { who: { type: "string" }, name: { type: "string" } };
    const request = {
      query: [{ name: "who", value: "{who}" }],
      headers: { "x-client": "1", "x-csrf-token": "{csrf}" },
      body: { kind: "json", value: { view: "account", scope: "own" } },
      slots: { who: { from: "input", field: "who" }, csrf: { from: "auth", value: "csrf" } },
    };
    Object.assign(at(document, "operations", id), { method: "POST", input: { type: "object", properties }, request });
  };
  const released = (document: Node) => {
    asked("session")(document);
    asked("transportSession")(document);
    at(document, "operations").me = { ...structuredClone(at(document, "operations", "session")), path: "/me", subject: "#/me/id" };
  };
  const reported = (candidate: (document: Node) => void, before = released) => {
    const { level, changes } = compare(before, candidate, none);
    return { level, changes: changes.filter(({ direction, path }) => direction === "operation" || direction === "authority" || path.startsWith("/auth")).map(({ level, direction, path }) => `${level} ${direction} ${path}`) };
  };
  const major = (...paths: ReadonlyArray<string>) => ({ level: "major" as const, changes: paths.map((path) => `major operation ${path}`) });

  test.each([
    { probe: "session", derived: ["auth", "derived"], origin: "http://127.0.0.1:8787" },
    { probe: "transportSession", derived: ["auth", "origins", transport, "derived"], origin: transport },
  ])("requires one major for each changed part of the request of $probe", ({ probe, derived, origin }) => {
    const request = (change: Node) => (document: Node) => void Object.assign(at(document, "operations", probe, "request"), change);
    const place = `/operations/${probe}`;
    const seen = [
      (document: Node) => void (at(document, "operations", probe).method = "PUT"),
      (document: Node) => void (at(document, "operations", probe).path = "/account"),
      request({ query: [{ name: "user", value: "{who}" }] }),
      request({ headers: { "x-client": "2", "x-csrf-token": "{csrf}" } }),
      request({ body: { kind: "json", value: { scope: "own", view: "account" } } }),
      request({ slots: { who: { from: "input", field: "name" }, csrf: { from: "auth", value: "csrf" } } }),
      (document: Node) => void (at(document, ...derived, "csrf").transform = "raw"),
      (document: Node) => void (at(document, "operations", probe).subject = "#/account/name"),
    ].map((candidate) => reported(candidate));
    expect(seen).toEqual([
      major(`${place}/method`),
      major(`${place}/path`),
      major(`${place}/request/query`),
      major(`${place}/request/headers`),
      major(`${place}/request/body`),
      major(`${place}/request/slots`),
      major(`/${derived.map(JsonPointer.escapeToken).join("/")}`),
      major(`${place}/subject`),
    ]);
    const { changes } = compare(released, (document) => void (at(document, "operations", probe).path = "/account"), none);
    expect(changes.filter(({ direction }) => direction === "operation").map(({ reason }) => reason)).toEqual([`the candidate changes path in the request that asks ${origin} who is signed in`]);
    const tuple = (members: Node) => (document: Node) => {
      released(document);
      request({ query: [{ name: "who", tuple: members }] })(document);
    };
    expect(reported(tuple({ view: "own", id: "{who}" }), tuple({ id: "{who}", view: "own" }))).toEqual(major(`${place}/request/query`));
  });

  test("compares the sign-in requests of both recipes when auth.probe names another operation or another origin", () => {
    const moved = (subject: string) => (document: Node) => {
      at(document, "auth").probe = "me";
      at(document, "operations", "me").subject = subject;
    };
    const exchanged = (document: Node) => {
      const auth = at(document, "auth");
      Object.assign(auth, { probe: "transportSession", origins: { "http://127.0.0.1:8787": { probe: "session", derived: auth.derived } } });
    };
    expect([reported(moved("#/me/id")), reported(moved("#/me/name")), reported(exchanged)]).toEqual([
      major("/operations/me/path", "/operations/me/subject"),
      major("/operations/me/subject", "/operations/me/path"),
      major("/operations/transportSession/origin"),
    ]);
  });

  test("reports neither another name of the same request, nor what the request does not send, nor an anonymous recipe", () => {
    const renamed = (document: Node) => {
      at(document, "operations").account = structuredClone(at(document, "operations", "session"));
      at(document, "auth").probe = "account";
    };
    const beside = (document: Node) => {
      Object.assign(at(document, "operations", "session"), { class: "message", weight: 3, route: "send", projection: { id: "#/account/key" } });
      at(document, "operations", "session", "output", "schema").title = "Account";
    };
    const open = JSON.parse(readFileSync(new URL("../../fixtures/site/open/recipe.json", import.meta.url), "utf8")) as Node;
    const elsewhere = structuredClone(open);
    at(elsewhere, "operations", "status").path = "/health";
    expect([reported(renamed).changes, reported(beside).changes, diffRecipes(compiled(open), compiled(elsewhere)).changes.map(shown)]).toEqual([
      ["minor operation /operations/account"],
      [],
      [{ level: "patch", direction: "document", path: "/operations/status/path" }],
    ]);
  });

  test("reports the origin of a sign-in operation that moves once", () => {
    const open = JSON.parse(readFileSync(new URL("../../fixtures/site/open/recipe.json", import.meta.url), "utf8")) as Node;
    at(open, "auth").kind = "browserSession";
    at(open, "operations", "status").subject = "#/status";
    const moved = structuredClone(open);
    at(moved, "operations", "status").origin = "http://127.0.0.1:8799";
    const { changes } = diffRecipes(compiled(open), compiled(moved));
    expect(changes.filter(({ path }) => path.startsWith("/operations/")).map(shown)).toEqual([{ level: "major", direction: "authority", path: "/operations/status" }]);
  });
});

test("requires a major for two aliases of one field that change places, beside a removed and an added alias", () => {
  const aliased = (aliases: Node) => (document: Node) => void (at(document, "tools", "send_message").aliases = aliases);
  const seen = (before: Node, after: Node) => compare(aliased(before), aliased(after), none).changes.filter(({ path }) => path.includes("/aliases/")).map(({ level, direction, path, reason }) => ({ level, direction, path, reason }));
  const place = "/tools/send_message/aliases";
  expect([
    seen({ thread: "conversation", chat: "conversation", note: "text" }, { chat: "conversation", body: "text", thread: "conversation" }),
    seen({ thread: "conversation", chat: "conversation" }, { thread: "conversation", chat: "conversation", room: "conversation" }),
    seen({ thread: "conversation", chat: "conversation" }, { thread: "conversation" }),
  ]).toEqual([
    [
      { level: "major", direction: "input", path: `${place}/note`, reason: "the candidate no longer reads the argument note as text" },
      { level: "minor", direction: "input", path: `${place}/body`, reason: "the candidate reads the argument body as text" },
      { level: "major", direction: "input", path: `${place}/thread`, reason: "the candidate publishes the argument conversation as thread instead of chat" },
    ],
    [{ level: "minor", direction: "input", path: `${place}/room`, reason: "the candidate reads the argument room as conversation" }],
    [{ level: "major", direction: "input", path: `${place}/chat`, reason: "the candidate no longer reads the argument chat as conversation" }],
  ]);
});
