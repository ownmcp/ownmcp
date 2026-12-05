import { JsonPatch, JsonPointer, JsonSchema, Result, Schema, SchemaRepresentation } from "effect";
import { callOf } from "./caller.ts";
import type { ReplayCase } from "./cases.ts";
import { type CompiledOperation, type CompiledRecipe, rolesOf, type Task } from "./document.ts";
import { type Gap, type Located, within } from "./inclusion.ts";
import { continuationOf } from "./replay.ts";
import { sameJson } from "./request.ts";
import type { Json } from "./source.ts";
import { summarizeTool, type ToolSummary } from "./summary.ts";

type JsonObject = { readonly [name: string]: Json };

export type Level = "major" | "minor" | "patch";
export type Direction = "input" | "result" | "tool" | "operation" | "caller" | "authority" | "grant" | "effect" | "cost" | "operations" | "document";
export type CodecCheck = "confirmed" | "refuted" | "unavailable";

export interface Change {
  readonly level: Level;
  readonly direction: Direction;
  readonly path: string;
  readonly reason: string;
  readonly witness?: Json;
  readonly codecs?: CodecCheck;
  readonly inconclusive?: true;
}

export interface RecipeDiff {
  readonly level: Level | "none";
  readonly changes: ReadonlyArray<Change>;
  readonly structure: JsonPatch.JsonPatch;
}

interface Sides {
  readonly input: Located;
  readonly result: Located;
}

interface Contract extends Sides {
  readonly parts: ReadonlyArray<Located>;
  readonly description: string;
  readonly unsupported: ReadonlyArray<string>;
}

const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: JsonObject, name: string): Json | undefined => (Object.hasOwn(value, name) ? value[name] : undefined);
const definitionsReference = "#/$defs/";
const toolPath = (tool: string) => `/tools/${JsonPointer.escapeToken(tool)}`;
const eachValue = (value: Json, map: (item: Json) => Json): Json => (isObject(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, map(item)])) : value);
const replaced = (value: Json, name: string, map: (item: Json) => Json): Json => (isObject(value) && Object.hasOwn(value, name) ? { ...value, [name]: map(value[name] ?? null) } : value);

const mapSchema = (schema: Json, visit: (node: JsonObject) => JsonObject): Json => {
  if (!isObject(schema)) return schema;
  const inner = Object.fromEntries(
    Object.entries(schema).map(([name, value]) =>
      name === "properties" || name === "$defs" ? [name, eachValue(value, (item) => mapSchema(item, visit))] : name === "items" || name === "additionalProperties" ? [name, mapSchema(value, visit)] : [name, value],
    ),
  );
  return visit(inner);
};

const byText = (left: Json, right: Json) => {
  const [first, second] = [JSON.stringify(left), JSON.stringify(right)];
  return first < second ? -1 : first > second ? 1 : 0;
};

const isOpen = (value: Json | undefined) => value === true || (isObject(value) && Object.keys(value).length === 0);

const normalSchema = (schema: Json) =>
  mapSchema(schema, (node) =>
    Object.fromEntries(
      Object.entries(node).flatMap(([name, value]): ReadonlyArray<readonly [string, Json]> => {
        if (name === "additionalProperties" && isOpen(value)) return [];
        return [[name, (name === "required" || name === "enum") && Array.isArray(value) ? value.toSorted(byText) : value]];
      }),
    ),
  );

const normalLocated = ({ schema, definitions }: Located): Json => ({ schema: normalSchema(schema), definitions: eachValue(definitions, normalSchema) });
const sameLocated = (left: Located, right: Located) => sameJson(normalLocated(left), normalLocated(right));
const sameSides = (left: Sides, right: Sides) => sameLocated(left.input, right.input) && sameLocated(left.result, right.result);

const normalDocument = (document: Json): Json =>
  replaced(
    replaced(document, "operations", (operations) => eachValue(operations, (operation) => replaced(replaced(operation, "input", normalSchema), "output", (output) => replaced(output, "schema", normalSchema)))),
    "entities",
    (entities) => eachValue(entities, (entity) => replaced(entity, "schema", normalSchema)),
  );

const relocated = (document: JsonObject, prefix: string): Located => {
  const rename = (name: string) => `${prefix}${name}`;
  const rewrite = (schema: Json) =>
    mapSchema(schema, (node) => {
      const reference = own(node, "$ref");
      return typeof reference === "string" && reference.startsWith(definitionsReference)
        ? { ...node, $ref: `${definitionsReference}${JsonPointer.escapeToken(rename(JsonPointer.unescapeToken(reference.slice(definitionsReference.length))))}` }
        : node;
    });
  const { $defs: definitions, ...root } = document;
  return { schema: rewrite(root), definitions: Object.fromEntries(Object.entries(isObject(definitions) ? definitions : {}).map(([name, schema]) => [rename(name), rewrite(schema)])) };
};

const merged = (parts: ReadonlyArray<Located>) => Object.assign({}, ...parts.map(({ definitions }) => definitions)) as JsonObject;

const inputOf = (operations: ReadonlyArray<CompiledOperation>): { readonly input: Located; readonly parts: ReadonlyArray<Located>; readonly unsupported: ReadonlyArray<string> } => {
  const parts = operations.map((operation) => relocated(operation.input.document, `${operation.id}/`));
  const [only] = parts;
  if (only !== undefined && parts.length === 1) return { input: only, parts, unsupported: [] };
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
    parts,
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

const gapChanges = (at: string, segment: string, direction: "input" | "result", outer: Located, inner: Located, level: Level, checkDefaults: boolean, reason: string): ReadonlyArray<Change> => {
  const [admitted, refused] = [codecOf(inner), codecOf(outer)];
  return within(inner, outer, checkDefaults).map((gap: Gap): Change => {
    const codecs: CodecCheck =
      gap.witness === undefined || admitted === undefined || refused === undefined || gap.omission === true ? "unavailable" : accepts(admitted, gap.witness) && !accepts(refused, gap.witness) ? "confirmed" : "refuted";
    const inconclusive = gap.inconclusive === true || codecs === "refuted";
    return {
      level: inconclusive ? "major" : level,
      direction,
      path: `${at}/${segment}${pointer(gap.path)}`,
      reason: inconclusive ? `${reason}: ${gap.reason}; the comparison is inconclusive` : `${reason}: ${gap.reason}`,
      ...(gap.witness === undefined ? {} : { witness: gap.witness }),
      codecs,
      ...(inconclusive ? { inconclusive: true as const } : {}),
    };
  });
};

const sideChanges = (at: string, released: Sides, candidate: Sides, resultSegment: string): ReadonlyArray<Change> => [
  ...gapChanges(at, "input", "input", candidate.input, released.input, "major", true, "a request the released contract accepts changes"),
  ...gapChanges(at, resultSegment, "result", released.result, candidate.result, "major", false, "a result the candidate can return leaves the released contract"),
  ...gapChanges(at, "input", "input", released.input, candidate.input, "minor", false, "the candidate accepts more requests"),
  ...gapChanges(at, resultSegment, "result", candidate.result, released.result, "minor", false, "the candidate returns fewer results"),
];

const contractChanges = (tool: string, released: Contract, candidate: Contract): ReadonlyArray<Change> => {
  const at = toolPath(tool);
  const prose: ReadonlyArray<Change> = [{ level: "patch", direction: "tool", path: at, reason: "the tool changes in prose or form, not in meaning" }];
  const identical = sameJson(released.parts.map(normalLocated), candidate.parts.map(normalLocated)) && sameLocated(released.result, candidate.result);
  if (identical) return released.description === candidate.description ? [] : prose;
  const unsupported = [...released.unsupported, ...candidate.unsupported].map((reason): Change => ({ level: "major", direction: "input", path: `${at}/input`, reason: `${reason}; the comparison is inconclusive`, inconclusive: true }));
  const all = [...unsupported, ...sideChanges(at, released, candidate, "result")];
  return all.length > 0 ? all : prose;
};

const grantsOf = (recipe: CompiledRecipe, { origin, declaration }: CompiledOperation): ReadonlyArray<string> => {
  const derived = recipe.document.auth.derived ?? {};
  return Object.values(declaration.request?.slots ?? {}).flatMap((slot) => {
    const cookie = slot.from === "auth" && Object.hasOwn(derived, slot.value) ? derived[slot.value]?.cookie : undefined;
    return cookie === undefined ? [] : [`${origin} cookie ${cookie}`];
  });
};

const delta = (direction: Direction, at: string, before: ReadonlySet<string>, after: ReadonlySet<string>, gained: string, lost: string): ReadonlyArray<Change> => [
  ...[...after].filter((entry) => !before.has(entry)).map((entry): Change => ({ level: "major", direction, path: at, reason: `${gained} ${entry}` })),
  ...[...before].filter((entry) => !after.has(entry)).map((entry): Change => ({ level: "minor", direction, path: at, reason: `${lost} ${entry}` })),
];

const effectChange = (at: string, subject: string, before: "read" | "write", after: "read" | "write"): ReadonlyArray<Change> =>
  before === after ? [] : [{ level: after === "write" ? "major" : "minor", direction: "effect", path: at, reason: after === "write" ? `the ${subject} now writes` : `the ${subject} no longer writes` }];

const measuresOf = (summary: ToolSummary): ReadonlyMap<string, number> =>
  new Map([
    ["maxHandoffs", summary.maxHandoffs],
    ["maxOriginRequests", summary.maxOriginRequests],
    ["maxMutationHandoffs", summary.maxMutationHandoffs],
    ["cost/day", summary.cost.day],
    ...Object.entries(summary.cost.classes).map(([name, weight]) => [`cost/classes/${JsonPointer.escapeToken(name)}`, weight] as const),
    ...Object.entries(summary.cost.routes).map(([name, count]) => [`cost/routes/${JsonPointer.escapeToken(name)}`, count] as const),
  ]);

const summaryChanges = (tool: string, released: CompiledRecipe, candidate: CompiledRecipe, leftTask: Task, rightTask: Task): ReadonlyArray<Change> => {
  const at = toolPath(tool);
  const [before, after] = [summarizeTool(released, tool), summarizeTool(candidate, tool)];
  if (Result.isFailure(before) || Result.isFailure(after)) {
    const failed = Result.isFailure(before) ? before.failure._tag : Result.isFailure(after) ? after.failure._tag : "";
    return [{ level: "major", direction: "cost", path: at, reason: `the compiled summary is unavailable (${failed}); the comparison is inconclusive`, inconclusive: true }];
  }
  const [left, right] = [before.success, after.success];
  const grants = (recipe: CompiledRecipe, task: Task) => new Set(operationsOf(recipe, task).flatMap((operation) => grantsOf(recipe, operation)));
  const [leftMeasures, rightMeasures] = [measuresOf(left), measuresOf(right)];
  const measures = [...new Set([...leftMeasures.keys(), ...rightMeasures.keys()])].flatMap((name): ReadonlyArray<Change> => {
    const [was, is] = [leftMeasures.get(name) ?? 0, rightMeasures.get(name) ?? 0];
    if (was === is) return [];
    return [{ level: is > was ? "major" : "minor", direction: "cost", path: `${at}/${name}`, reason: `${name} ${is > was ? "rises" : "falls"} from ${was} to ${is}` }];
  });
  const reached = sameJson([...left.operations].toSorted(), [...right.operations].toSorted())
    ? []
    : [{ level: "patch" as const, direction: "operations" as const, path: at, reason: `the tool reaches the operations ${[...right.operations].toSorted().join(", ")}` }];
  return [
    ...delta("authority", at, new Set(left.origins), new Set(right.origins), "the tool newly reaches the authority", "the tool no longer reaches the authority"),
    ...delta("grant", at, grants(released, leftTask), grants(candidate, rightTask), "the tool newly sends", "the tool no longer sends"),
    ...effectChange(at, "tool", left.effect, right.effect),
    ...measures,
    ...reached,
  ];
};

const callerChanges = (tool: string, released: CompiledRecipe, candidate: CompiledRecipe, cases: ReadonlyArray<ReplayCase>): ReadonlyArray<Change> =>
  cases
    .filter((replayCase) => replayCase.tool === tool)
    .flatMap((replayCase): ReadonlyArray<Change> => {
      const [before, after] = [callOf(released, replayCase), callOf(candidate, replayCase)];
      return before._tag === "Accepted" && after._tag === "Refused"
        ? [{ level: "major", direction: "caller", path: toolPath(tool), reason: `the released case ${replayCase.id} is refused: ${after.reason}`, witness: replayCase.id }]
        : [];
    });

const sidesOf = ({ input, output }: CompiledOperation): Sides => ({ input: relocated(input.document, ""), result: relocated(output.document, "") });

const pagedBy = (recipe: CompiledRecipe, id: string) => Object.values(recipe.document.tools).some(({ task }) => task.kind === "listPaged" && task.list === id);

const operationChanges = (released: CompiledRecipe, candidate: CompiledRecipe, cases: ReadonlyArray<ReplayCase>): ReadonlyArray<Change> =>
  [...new Set([...released.operations.keys(), ...candidate.operations.keys()])].toSorted().flatMap((id): ReadonlyArray<Change> => {
    const [left, right] = [released.operations.get(id), candidate.operations.get(id)];
    const at = `/operations/${JsonPointer.escapeToken(id)}`;
    if (left === undefined) return [{ level: "minor", direction: "operation", path: at, reason: "the candidate adds the operation" }];
    if (right === undefined) {
      const continuation = pagedBy(released, id) ? (cases.find(({ continuation }) => continuation?.startsWith(`${id}:`) === true)?.continuation ?? continuationOf(id, "next")) : undefined;
      return [{ level: "major", direction: "operation", path: at, reason: "the candidate removes or renames the operation", ...(continuation === undefined ? {} : { witness: continuation }) }];
    }
    const origin: ReadonlyArray<Change> = left.origin === right.origin ? [] : [{ level: "major", direction: "authority", path: at, reason: `the operation moves from the authority ${left.origin} to ${right.origin}` }];
    const [leftSides, rightSides] = [sidesOf(left), sidesOf(right)];
    return [
      ...origin,
      ...effectChange(at, "operation", left.declaration.effect, right.declaration.effect),
      ...delta("grant", at, new Set(grantsOf(released, left)), new Set(grantsOf(candidate, right)), "the operation newly sends", "the operation no longer sends"),
      ...(sameSides(leftSides, rightSides) ? [] : sideChanges(at, leftSides, rightSides, "output")),
    ];
  });

export const diffRecipes = (released: CompiledRecipe, candidate: CompiledRecipe, cases: ReadonlyArray<ReplayCase> = []): RecipeDiff => {
  const [before, after] = [contractsOf(released), contractsOf(candidate)];
  const tools = [...new Set([...before.keys(), ...after.keys()])].toSorted();
  const toolChanges = tools.flatMap((tool): ReadonlyArray<Change> => {
    const [left, right] = [before.get(tool), after.get(tool)];
    const at = toolPath(tool);
    if (right === undefined) return [{ level: "major", direction: "tool", path: at, reason: "the candidate drops the tool" }];
    if (left === undefined) return [{ level: "minor", direction: "tool", path: at, reason: "the candidate adds the tool" }];
    const [leftTask, rightTask] = [released.document.tools[tool]?.task, candidate.document.tools[tool]?.task];
    const summary = leftTask === undefined || rightTask === undefined ? [] : summaryChanges(tool, released, candidate, leftTask, rightTask);
    return [...contractChanges(tool, left, right), ...callerChanges(tool, released, candidate, cases), ...summary];
  });
  const changes = [...toolChanges, ...operationChanges(released, candidate, cases)];
  const outside = changes.length === 0 ? JsonPatch.get(normalDocument(released.document), normalDocument(candidate.document)) : [];
  const document = outside.map(({ op, path }): Change => ({ level: "patch", direction: "document", path, reason: `the document ${op === "add" ? "adds" : op === "remove" ? "removes" : "replaces"} a value outside the tool contracts` }));
  const all = [...changes, ...document];
  const level = all.reduce<Level | "none">((highest, { level }) => (highest === "none" || levels.indexOf(level) > levels.indexOf(highest) ? level : highest), "none");
  return { level, changes: all, structure: JsonPatch.get(released.document, candidate.document) };
};
