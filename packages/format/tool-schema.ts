import { pointerOf } from "@ownmcp.dev/contracts/errors";
import { Result } from "effect";
import { answerProblems, FormField } from "./change.ts";
import { type CompiledOperation, type CompiledRecipe, contracts, type Refusals, type Tool } from "./document.ts";
import { within } from "./inclusion.ts";
import { inputSourcesOf, turnsPages } from "./input.ts";
import { notReadReasons } from "./page.ts";
import { type AuthorSchema, importAuthorSchema, type Refusal, type Role } from "./profile.ts";
import type { Json } from "./source.ts";

export interface ToolSchemas {
  readonly input: AuthorSchema;
  readonly output: AuthorSchema;
}

type JsonObject = { readonly [name: string]: Json };
type Path = ReadonlyArray<string>;
type Declared = Map<string, { readonly schema: Json; readonly definitions: JsonObject }>;

const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: JsonObject, name: string): Json | undefined => (Object.hasOwn(value, name) ? value[name] : undefined);
const membersOf = (schema: JsonObject, name: string): JsonObject => {
  const members = own(schema, name);
  return isObject(members) ? members : {};
};
const requiredOf = (schema: JsonObject): ReadonlyArray<string> => {
  const names = own(schema, "required");
  return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
};

const refusalAt = (path: Path, reason: string): Refusal => ({
  declaration: path.slice(0, Math.min(path.length - 1, 3)).join("."),
  field: path.at(-1) ?? "",
  pointer: pointerOf(path),
  reason,
});

const refused = (path: Path, reason: string) => Result.fail<Refusals>([refusalAt(path, reason)]);

const wrapped = (document: JsonObject, wrap: (root: JsonObject) => JsonObject): JsonObject => {
  const root = Object.fromEntries(Object.entries(document).filter(([name]) => name !== "$defs" && name !== "$schema"));
  const definitions = own(document, "$defs");
  return definitions === undefined ? wrap(root) : { ...wrap(root), $defs: definitions };
};

const selector = "account";

const itemsOf = (properties: JsonObject): JsonObject => ({ type: "object", properties, required: ["items"], additionalProperties: false });

const regionSchema = {
  type: "object",
  properties: {
    text: { type: "string" },
    links: { type: "array", items: { type: "object", properties: { kind: { type: "string" }, name: { type: "string" }, id: { type: "string" }, url: { type: "string" } }, required: ["kind", "name"], additionalProperties: false } },
    cut: { type: "boolean", description: "The page holds more text than this call returns." },
    unsettled: { type: "boolean", description: "The page was still loading at the end, so text may be missing." },
    ageSeconds: { type: "integer", minimum: 0, description: "How many seconds ago OwnMCP read this text." },
  },
  required: ["text", "links", "ageSeconds"],
  additionalProperties: false,
} as const;

const fieldSchema = {
  type: "object",
  properties: {
    label: { type: "string" },
    kind: { type: "string", enum: FormField.fields.kind.literals },
    required: { type: "boolean" },
    value: { type: "string" },
    options: { type: "array", items: { type: "string" } },
    problem: { type: "string", enum: [...answerProblems] },
  },
  required: ["label", "kind", "required"],
  additionalProperties: false,
} as const;

export const toolSchemasOf = (recipe: CompiledRecipe, name: string, { given, ...tool }: Tool): Result.Result<ToolSchemas, Refusals> => {
  const first = taskSchemasOf(recipe, name, tool, ["task"]);
  if (given === undefined) return first;
  const second = taskSchemasOf(recipe, name, { ...tool, task: given.task }, ["given", "task"]);
  return Result.flatMap(Result.all({ first, second }), ({ first: always, second: chosen }) => {
    const at: Path = ["tools", name, "given", "task"];
    const located = ({ output: { document } }: ToolSchemas) => ({ schema: document, definitions: membersOf(document, "$defs") });
    const [gap] = within(located(chosen), located(always), false);
    if (gap !== undefined) return refused(at, `the result of the second task does not fit the result of the first: ${gap.reason}`);
    const contractOf = contracts();
    const [left, right] = [always.input.document, chosen.input.document];
    const [fields, further] = [membersOf(left, "properties"), membersOf(right, "properties")];
    const [scope, furtherScope] = [membersOf(left, "$defs"), membersOf(right, "$defs")];
    for (const field of Object.keys(further)) {
      const earlier = own(fields, field);
      if (earlier !== undefined && contractOf(earlier, scope) !== contractOf(further[field] ?? null, furtherScope)) return refused(at, `the input field ${field} differs from the field of the first task`);
    }
    for (const definition of Object.keys(furtherScope)) {
      const earlier = own(scope, definition);
      if (earlier !== undefined && contractOf(earlier, scope) !== contractOf(furtherScope[definition] ?? null, furtherScope)) return refused(at, `the definition ${definition} differs from the definition of the first task`);
    }
    const required = requiredOf(left).filter((field) => requiredOf(right).includes(field));
    const definitions = { ...furtherScope, ...scope };
    const merged: JsonObject = { type: "object", properties: { ...fields, ...further }, ...(required.length === 0 ? {} : { required: [...required] }), additionalProperties: false, ...(Object.keys(definitions).length === 0 ? {} : { $defs: definitions }) };
    return Result.mapBoth(importAuthorSchema(`tools.${name}`, "call", merged), { onFailure: (refusals): Refusals => refusals, onSuccess: (input) => ({ input, output: always.output }) });
  });
};

const taskSchemasOf = (recipe: CompiledRecipe, name: string, tool: Tool, place: Path): Result.Result<ToolSchemas, Refusals> => {
  const at: Path = ["tools", name, ...place];
  const operationOf = (id: string): CompiledOperation => {
    const operation = recipe.operations.get(id);
    if (operation === undefined) throw new Error(`The compiled recipe holds no operation ${id}.`);
    return operation;
  };
  const imported = (role: Role, document: JsonObject): Result.Result<AuthorSchema, Refusals> =>
    Result.mapError(importAuthorSchema(`tools.${name}`, role, document), ([first, ...rest]): Refusals => {
      const located = (refusal: Refusal): Refusal => ({ ...refusal, pointer: pointerOf(at) + refusal.pointer });
      return [located(first), ...rest.map(located)];
    });

  const publishedName = new Map(Object.entries(tool.aliases ?? {}).map(([alias, field]) => [field, alias]));
  const contractOf = contracts();
  const declared: Declared = new Map();
  const properties = new Map<string, Json>();
  const definitions = new Map<string, Json>();
  const agrees = (members: Declared, name: string, schema: Json, scope: JsonObject) => {
    const earlier = members.get(name);
    if (earlier === undefined) {
      members.set(name, { schema, definitions: scope });
      return true;
    }
    return contractOf(earlier.schema, earlier.definitions) === contractOf(schema, scope);
  };
  const declaredDefinitions: Declared = new Map();
  const required = new Set<string>();
  let extras: Json = false;
  for (const { at: source, input: { document } } of inputSourcesOf(recipe, tool.task)) {
    const scope = membersOf(document, "$defs");
    for (const [field, schema] of Object.entries(membersOf(document, "properties"))) {
      const published = publishedName.get(field) ?? field;
      if (published === selector) return refused(publishedName.has(field) ? ["tools", name, "aliases", selector] : [...source, "properties", field], `the input field ${selector} names the account of a call`);
      if (!agrees(declared, published, schema, scope)) return refused([...source, "properties", field], `the input field ${field} differs from the field of an earlier role`);
      if (!properties.has(published)) properties.set(published, schema);
    }
    for (const [definition, schema] of Object.entries(scope)) {
      if (!agrees(declaredDefinitions, definition, schema, scope)) return refused([...source, "$defs", definition], `the definition ${definition} differs from the definition of an earlier role`);
      if (!definitions.has(definition)) definitions.set(definition, schema);
    }
    for (const field of requiredOf(document)) required.add(publishedName.get(field) ?? field);
    const additional = own(document, "additionalProperties");
    if (isObject(additional) && Object.keys(additional).length > 0) extras = additional;
  }
  const { task } = tool;
  const turns = turnsPages(recipe, task);
  if (turns) properties.set("continuation", { type: "string" });

  const input = imported("call", {
    type: "object",
    ...(properties.size === 0 ? {} : { properties: Object.fromEntries(properties) }),
    ...(required.size === 0 ? {} : { required: [...required] }),
    additionalProperties: extras,
    ...(definitions.size === 0 ? {} : { $defs: Object.fromEntries(definitions) }),
  });

  const resultOf = (): Result.Result<AuthorSchema, Refusals> => {
    switch (task.kind) {
      case "single":
        return Result.succeed(operationOf(task.operation).output);
      case "lookupThenRead":
        return Result.succeed(operationOf(task.read).output);
      case "tokenThenWrite":
        return Result.succeed(operationOf(task.write).output);
      case "listPaged":
        return imported("output", wrapped(operationOf(task.list).output.document, (items) => itemsOf({ items, continuation: { type: "string" } })));
      case "listThenDetail":
        return imported("output", wrapped(operationOf(task.detail).output.document, (item) => itemsOf({ items: { type: "array", items: item } })));
      case "page": {
        const page = recipe.pages.get(task.page)?.declaration;
        const fields = Object.fromEntries(Object.keys(page?.page.fields ?? {}).map((field) => [field, { type: "string" }]));
        return imported("output", {
          ...regionSchema,
          properties: { ...regionSchema.properties, ...(Object.keys(fields).length === 0 ? {} : { fields: { type: "object", properties: fields, additionalProperties: false } }), ...(turns ? { continuation: { type: "string" } } : {}), ...(page?.page.kept === undefined ? {} : { ignoredFilters: { type: "array", items: { type: "string" }, description: "The site did not apply these inputs, so the text may hold entries that do not fit them." } }) },
        });
      }
      case "sections": {
        const names = Object.keys(task.sections);
        const head = "operation" in task.head ? operationOf(task.head.operation).output.document : { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id"], additionalProperties: false };
        return imported("output", wrapped(head, (subject) => ({
          type: "object",
          properties: {
            [task.head.as]: subject,
            sections: { type: "object", properties: Object.fromEntries(names.map((section) => [section, regionSchema])), additionalProperties: false },
            notRead: { type: "array", items: { type: "object", properties: { section: { type: "string", enum: names }, reason: { type: "string", enum: [...notReadReasons] } }, required: ["section", "reason"], additionalProperties: false } },
            next: { type: "string" },
          },
          required: [task.head.as, "sections", "notRead"],
          additionalProperties: false,
        })));
      }
      case "write": {
        const { live, message, undo } = task;
        const states = ["done", ...new Set([...(live?.row === undefined ? [] : [live.row.none]), ...(live?.ends ?? []).map(({ state }) => state)])];
        return imported("output", wrapped(operationOf(task.write).output.document, (result) => ({
          type: "object",
          properties: { state: { type: "string", enum: states }, result, ...(undo === undefined ? {} : { undo: { type: "string" } }), ...(message === undefined ? {} : { sentBefore: { type: "string" } }) },
          required: ["state"],
          additionalProperties: false,
        })));
      }
      case "press": {
        const press = recipe.presses.get(task.press)?.declaration;
        const states = ["done", ...new Set((press?.ends ?? []).map(({ state }) => state)), ...(press?.effect === "write" && press.form !== undefined ? ["needs_answers"] : [])];
        return imported("output", {
          type: "object",
          properties: { state: { type: "string", enum: states }, ...(press?.form === undefined ? {} : { fields: { type: "array", items: fieldSchema } }), ...(task.undo === undefined ? {} : { undo: { type: "string" } }) },
          required: ["state"],
          additionalProperties: false,
        });
      }
    }
  };

  return Result.flatMap(Result.all({ input, output: resultOf() }), (schemas) => (schemas.output.document["type"] === "object" ? Result.succeed(schemas) : refused(at, "the result of a tool is an object")));
};
