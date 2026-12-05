import { JsonPointer, JsonSchema, Result, Schema, SchemaRepresentation } from "effect";
import { type CompiledOperation, type CompiledRecipe, rolesOf, type Task } from "./document.ts";
import { type Gap, type Located, within } from "./inclusion.ts";
import { sameJson } from "./request.ts";
import type { Json } from "./source.ts";

type JsonObject = { readonly [name: string]: Json };

export type Level = "major" | "minor" | "patch";
export type Direction = "input" | "result" | "tool" | "authority" | "grant" | "effect" | "operations" | "document";
export type Caller = "confirmed" | "refuted" | "unavailable";

export interface Change {
  readonly level: Level;
  readonly direction: Direction;
  readonly path: string;
  readonly reason: string;
  readonly witness?: Json;
  readonly caller?: Caller;
  readonly inconclusive?: true;
}

export interface RecipeDiff {
  readonly level: Level | "none";
  readonly changes: ReadonlyArray<Change>;
}

interface Contract {
  readonly input: Located;
  readonly result: Located;
  readonly description: string;
  readonly unsupported: ReadonlyArray<string>;
}

const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: JsonObject, name: string): Json | undefined => (Object.hasOwn(value, name) ? value[name] : undefined);
const literal = new Set(["const", "enum", "default", "examples"]);
const definitionsReference = "#/$defs/";

const relocated = (document: JsonObject, prefix: string): Located => {
  const rename = (name: string) => `${prefix}${name}`;
  const rewrite = (node: Json, key?: string): Json => {
    if (key !== undefined && literal.has(key)) return node;
    if (Array.isArray(node)) return node.map((item) => rewrite(item));
    if (!isObject(node)) return node;
    return Object.fromEntries(
      Object.entries(node).map(([name, value]) =>
        name === "$ref" && typeof value === "string" && value.startsWith(definitionsReference)
          ? [name, `${definitionsReference}${JsonPointer.escapeToken(rename(JsonPointer.unescapeToken(value.slice(definitionsReference.length))))}`]
          : [name, rewrite(value, name)],
      ),
    );
  };
  const { $defs: definitions, ...root } = document;
  return { schema: rewrite(root), definitions: Object.fromEntries(Object.entries(isObject(definitions) ? definitions : {}).map(([name, schema]) => [rename(name), rewrite(schema)])) };
};

const merged = (parts: ReadonlyArray<Located>) => Object.assign({}, ...parts.map(({ definitions }) => definitions)) as JsonObject;

const inputOf = (operations: ReadonlyArray<CompiledOperation>): { readonly input: Located; readonly unsupported: ReadonlyArray<string> } => {
  const parts = operations.map((operation) => relocated(operation.input.document, `${operation.id}/`));
  const [only] = parts;
  if (only !== undefined && parts.length === 1) return { input: only, unsupported: [] };
  const roots = parts.map(({ schema }) => (isObject(schema) ? schema : {}));
  const extras = roots.map((root) => own(root, "additionalProperties") ?? true);
  const dictionaries = extras.filter((extra) => isObject(extra) && Object.keys(extra).length > 0);
  const [dictionary] = dictionaries;
  const additional = extras.includes(false) ? false : (dictionary ?? true);
  const properties = Object.assign({}, ...roots.map((root) => own(root, "properties") ?? {})) as JsonObject;
  const required = [...new Set(roots.flatMap((root) => {
    const names = own(root, "required");
    return Array.isArray(names) ? names : [];
  }))];
  return {
    input: { schema: { type: "object", properties, required, additionalProperties: additional }, definitions: merged(parts) },
    unsupported: dictionaries.length > 1 && !extras.includes(false) ? ["several roles constrain the additional input members"] : [],
  };
};

const resultOf = (task: Task, operations: ReadonlyMap<string, CompiledOperation>): Located | undefined => {
  const output = (id: string) => {
    const operation = operations.get(id);
    return operation === undefined ? undefined : relocated(operation.output.document, `${id}/`);
  };
  switch (task.kind) {
    case "single":
      return output(task.operation);
    case "lookupThenRead":
      return output(task.read);
    case "tokenThenWrite":
      return output(task.write);
    case "listPaged": {
      const list = output(task.list);
      return list && { schema: { type: "object", properties: { items: list.schema, continuation: { type: "string" } }, required: ["items"], additionalProperties: false }, definitions: list.definitions };
    }
    case "listThenDetail": {
      const detail = output(task.detail);
      return detail && { schema: { type: "array", items: detail.schema, maxItems: task.cap }, definitions: detail.definitions };
    }
  }
};

const operationsOf = (recipe: CompiledRecipe, task: Task) =>
  rolesOf(task).flatMap(([, id]) => {
    const operation = recipe.operations.get(id);
    return operation === undefined ? [] : [operation];
  });

const contractsOf = (recipe: CompiledRecipe): ReadonlyMap<string, Contract> =>
  new Map(
    Object.entries(recipe.document.tools).flatMap(([name, { description, task }]) => {
      const result = resultOf(task, recipe.operations);
      return result === undefined ? [] : [[name, { ...inputOf(operationsOf(recipe, task)), result, description }] as const];
    }),
  );

interface Reach {
  readonly authorities: ReadonlySet<string>;
  readonly grants: ReadonlySet<string>;
  readonly writes: boolean;
  readonly operations: ReadonlySet<string>;
}

const reachOf = (recipe: CompiledRecipe, task: Task): Reach => {
  const operations = operationsOf(recipe, task);
  const derived = recipe.document.auth.derived ?? {};
  return {
    authorities: new Set(operations.map(({ origin }) => origin)),
    grants: new Set(
      operations.flatMap(({ origin, declaration }) =>
        Object.values(declaration.request?.slots ?? {}).flatMap((slot) => {
          const cookie = slot.from === "auth" && Object.hasOwn(derived, slot.value) ? derived[slot.value]?.cookie : undefined;
          return cookie === undefined ? [] : [`${origin} cookie ${cookie}`];
        }),
      ),
    ),
    writes: operations.some(({ declaration }) => declaration.effect === "write"),
    operations: new Set(operations.map(({ id }) => id)),
  };
};

const unordered = new Set(["required", "enum"]);

const normal = (value: Json, key?: string): Json => {
  if (Array.isArray(value)) {
    const items = value.map((item) => normal(item));
    return key !== undefined && unordered.has(key) ? items.toSorted((left, right) => (JSON.stringify(left) < JSON.stringify(right) ? -1 : 1)) : items;
  }
  return isObject(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, normal(item, name)])) : value;
};

const sameNormal = (left: Json, right: Json) => sameJson(normal(left), normal(right));

const codecOf = ({ schema, definitions }: Located) => {
  try {
    const document = { ...(isObject(schema) ? schema : {}), $defs: definitions } as JsonSchema.JsonSchema;
    return SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(document)) as Schema.Codec<unknown>;
  } catch {
    return undefined;
  }
};

const accepts = (codec: Schema.Codec<unknown>, value: Json) => Result.isSuccess(Schema.decodeUnknownResult(codec)(value, { onExcessProperty: "error" }));

const pointer = (path: ReadonlyArray<string>) => path.map((token) => `/${JsonPointer.escapeToken(token)}`).join("");

const levels: ReadonlyArray<Level> = ["patch", "minor", "major"];

const contractChanges = (tool: string, released: Contract, candidate: Contract): ReadonlyArray<Change> => {
  const side = (direction: "input" | "result", outer: Located, inner: Located, level: Level, checkDefaults: boolean, reason: string) => {
    const [admitted, refused] = [codecOf(inner), codecOf(outer)];
    return within(inner, outer, checkDefaults).map((gap: Gap): Change => {
      const isDefault = gap.path.at(-1) === "default";
      const caller: Caller =
        gap.witness === undefined || admitted === undefined || refused === undefined || isDefault ? "unavailable" : accepts(admitted, gap.witness) && !accepts(refused, gap.witness) ? "confirmed" : "refuted";
      const inconclusive = gap.inconclusive === true || caller === "refuted";
      return {
        level: inconclusive ? "major" : level,
        direction,
        path: `/tools/${JsonPointer.escapeToken(tool)}/${direction}${pointer(gap.path)}`,
        reason: inconclusive ? `${reason}: ${gap.reason}; the comparison is inconclusive` : `${reason}: ${gap.reason}`,
        ...(gap.witness === undefined ? {} : { witness: gap.witness }),
        caller,
        ...(inconclusive ? { inconclusive: true as const } : {}),
      };
    });
  };
  const breaking = [
    ...side("input", candidate.input, released.input, "major", true, "a request the released tool accepts changes"),
    ...side("result", released.result, candidate.result, "major", false, "a result the candidate can return leaves the released contract"),
  ];
  const widening = [
    ...side("input", released.input, candidate.input, "minor", false, "the candidate accepts more requests"),
    ...side("result", candidate.result, released.result, "minor", false, "the candidate returns fewer results"),
  ];
  const unsupported = [...released.unsupported, ...candidate.unsupported].map((reason): Change => ({ level: "major", direction: "input", path: `/tools/${JsonPointer.escapeToken(tool)}/input`, reason: `${reason}; the comparison is inconclusive`, inconclusive: true }));
  const all = [...unsupported, ...breaking, ...widening];
  if (all.length > 0) return all;
  const prose = !sameNormal(released.description, candidate.description) || !sameNormal(released.input.schema, candidate.input.schema) || !sameNormal(released.result.schema, candidate.result.schema) || !sameNormal(released.input.definitions, candidate.input.definitions) || !sameNormal(released.result.definitions, candidate.result.definitions);
  return prose ? [{ level: "patch", direction: "tool", path: `/tools/${JsonPointer.escapeToken(tool)}`, reason: "the tool changes in prose or form, not in meaning" }] : [];
};

const reachChanges = (tool: string, released: Reach, candidate: Reach): ReadonlyArray<Change> => {
  const at = `/tools/${JsonPointer.escapeToken(tool)}`;
  const delta = (direction: Direction, before: ReadonlySet<string>, after: ReadonlySet<string>, gained: string, lost: string): ReadonlyArray<Change> => [
    ...[...after].filter((entry) => !before.has(entry)).map((entry): Change => ({ level: "major", direction, path: at, reason: `${gained} ${entry}` })),
    ...[...before].filter((entry) => !after.has(entry)).map((entry): Change => ({ level: "minor", direction, path: at, reason: `${lost} ${entry}` })),
  ];
  const authority = delta("authority", released.authorities, candidate.authorities, "the tool newly reaches the authority", "the tool no longer reaches the authority");
  const grant = delta("grant", released.grants, candidate.grants, "the tool newly sends", "the tool no longer sends");
  const effect: ReadonlyArray<Change> =
    released.writes === candidate.writes ? [] : [{ level: candidate.writes ? "major" : "minor", direction: "effect", path: at, reason: candidate.writes ? "the tool now writes" : "the tool no longer writes" }];
  const reached = [...authority, ...grant, ...effect];
  const operations = sameJson([...released.operations].toSorted(), [...candidate.operations].toSorted()) ? [] : [{ level: "patch" as const, direction: "operations" as const, path: at, reason: `the tool reaches the operations ${[...candidate.operations].toSorted().join(", ")}` }];
  return [...reached, ...operations];
};

export const diffRecipes = (released: CompiledRecipe, candidate: CompiledRecipe): RecipeDiff => {
  const [before, after] = [contractsOf(released), contractsOf(candidate)];
  const tools = [...new Set([...before.keys(), ...after.keys()])].toSorted();
  const changes = tools.flatMap((tool): ReadonlyArray<Change> => {
    const [left, right] = [before.get(tool), after.get(tool)];
    const at = `/tools/${JsonPointer.escapeToken(tool)}`;
    if (right === undefined) return [{ level: "major", direction: "tool", path: at, reason: "the candidate drops the tool" }];
    if (left === undefined) return [{ level: "minor", direction: "tool", path: at, reason: "the candidate adds the tool" }];
    const [leftTask, rightTask] = [released.document.tools[tool]?.task, candidate.document.tools[tool]?.task];
    const reach = leftTask === undefined || rightTask === undefined ? [] : reachChanges(tool, reachOf(released, leftTask), reachOf(candidate, rightTask));
    return [...contractChanges(tool, left, right), ...reach];
  });
  const document = changes.length === 0 && !sameNormal(released.document, candidate.document) ? [{ level: "patch" as const, direction: "document" as const, path: "", reason: "the documents differ outside the tool contracts" }] : [];
  const all = [...changes, ...document];
  const level = all.reduce<Level | "none">((highest, { level }) => (highest === "none" || levels.indexOf(level) > levels.indexOf(highest) ? level : highest), "none");
  return { level, changes: all };
};
