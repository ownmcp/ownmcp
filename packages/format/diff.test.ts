import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { JsonPointer, Result, Schema } from "effect";
import { type Change, diffRecipes } from "./diff.ts";
import { validateRecipe } from "./document.ts";

type Node = { [name: string]: unknown };

const source = JSON.parse(readFileSync(new URL("./fixture-recipe.json", import.meta.url), "utf8")) as Node;

const at = (node: Node, ...path: ReadonlyArray<string>) => path.reduce<Node>((current, key) => current[key] as Node, node);
const compiled = (document: Node) => Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
const variant = (edit: (document: Node) => void) => {
  const document = structuredClone(source);
  edit(document);
  return document;
};
const compare = (released: (document: Node) => void, candidate: (document: Node) => void) => diffRecipes(compiled(variant(released)), compiled(variant((document) => (released(document), candidate(document)))));
const unchanged = () => {};
const shown = ({ level, direction, path, witness, caller }: Change) => ({ level, direction, path, ...(witness === undefined ? {} : { witness }), ...(caller === undefined ? {} : { caller }) });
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
      changes: [{ level: "major", direction: "input", path: "/tools/list_conversations/input/required", witness: {}, caller: "confirmed" }],
    });
  });

  test("requires a major for a widened output enum, with the result the released contract refuses", () => {
    const diff = compare(titles(["Ada", "Bob"]), titles(["Ada", "Bob", "Cy"]));
    expect(forTool(diff.changes, "read_conversation")).toEqual([{ level: "major", direction: "result", path: "/tools/read_conversation/result/properties/title", witness: { id: "", title: "Cy" }, caller: "confirmed" }]);
  });

  test("requires a major for a typed optional input added to an open object", () => {
    const diff = compare(unchanged, (document) => void (at(document, "operations", "session").input = { type: "object", properties: { verbose: { type: "boolean" } } }));
    expect(forTool(diff.changes, "whoami")).toEqual([{ level: "major", direction: "input", path: "/tools/whoami/input/properties/verbose", witness: { verbose: null }, caller: "confirmed" }]);
  });

  test("requires a major for an optional output added to a closed object", () => {
    const diff = compare(closedSession, (document) => void (at(document, "operations", "session", "output", "schema", "properties").name = { type: "string" }));
    expect(forTool(diff.changes, "whoami")).toEqual([{ level: "major", direction: "result", path: "/tools/whoami/result/properties/name", witness: { id: "", name: "" }, caller: "confirmed" }]);
  });

  test("requires a major when a referenced definition drops a permitted input value", () => {
    const diff = compare(referencedWho(["ada", "bob"]), referencedWho(["ada"]));
    expect({ level: diff.level, changes: forTool(diff.changes, "read_conversation") }).toEqual({
      level: "major",
      changes: [{ level: "major", direction: "input", path: "/tools/read_conversation/input/properties/with", witness: { with: "bob" }, caller: "confirmed" }],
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
      changes: [{ level: "minor", direction: "input", path: "/tools/whoami/input/properties/verbose", witness: { verbose: true }, caller: "confirmed" }],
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
    expect(forTool(input.changes, "list_conversations")).toEqual([{ level: "major", direction: "input", path: "/tools/list_conversations/input/properties/limit/default", witness: {}, caller: "unavailable" }]);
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
      { level: "major", direction: "authority", path: "/tools/read_conversation", reason: "the tool newly reaches the authority http://127.0.0.1:8788" },
      { level: "major", direction: "grant", path: "/tools/read_conversation", reason: "the tool newly sends http://127.0.0.1:8787 cookie csrf" },
      { level: "major", direction: "effect", path: "/tools/ping", reason: "the tool now writes" },
    ]);
    expect([origin.level, port.level, grant.level, effect.level]).toEqual(["major", "major", "major", "major"]);
  });

  test("reports an inserted enum element once at a minor, and reordered unordered ids as no change", () => {
    const inserted = compare(referencedWho(["ada", "bob"]), referencedWho(["cy", "ada", "bob"]));
    expect({ level: inserted.level, changes: inserted.changes.map(shown) }).toEqual({
      level: "minor",
      changes: [{ level: "minor", direction: "input", path: "/tools/read_conversation/input/properties/with", witness: { with: "cy" }, caller: "confirmed" }],
    });
    const reordered = compare(referencedWho(["ada", "bob"]), (document) => {
      referencedWho(["bob", "ada"])(document);
      at(document, "operations", "sendMessage", "input").required = ["text", "conversation"];
      document.tools = Object.fromEntries(Object.entries(at(document, "tools")).toReversed());
    });
    expect(reordered).toEqual({ level: "none", changes: [] });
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
    const [first, second] = [diffRecipes(compiled(source), compiled(direct)), diffRecipes(compiled(source), compiled(stepwise))];
    expect(second.changes.map(shown)).toEqual(first.changes.map(shown));
    expect([first.level, second.level]).toEqual(["major", "major"]);
  });

  test("requires a major for an inconclusive comparison", () => {
    const listed = ["", "a", "b", "z", "0", "aa", "bb", "zz", "00", "aaa", "bbb", "zzz", "000"];
    const diff = compare(titles(listed), (document) => void (at(document, "operations", "readConversation", "output", "schema", "properties").title = { type: "string", maxLength: 3 }));
    expect(forTool(diff.changes, "read_conversation").map(({ level, direction, path }) => ({ level, direction, path }))).toEqual([{ level: "major", direction: "result", path: "/tools/read_conversation/result/properties/title" }]);
    expect(diff.changes.every((change) => change.direction !== "result" || change.inconclusive === true)).toBe(true);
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
});
