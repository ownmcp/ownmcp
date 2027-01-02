import { Effect, JsonPatch, JsonPointer, JsonSchema, Result, Schema, SchemaRepresentation } from "effect";
import type { ReplayCase } from "./cases.ts";
import { type CompiledOperation, type CompiledRecipe, normalizeOrigin, probePartsOf, rolesOf, signedOutMarkersOf, type Task } from "./document.ts";
import { eachValue, type Gap, type GapBudget, gapBudget, type Located, mapSchema, within } from "./inclusion.ts";
import { continuationOf, runCase } from "./replay.ts";
import { sameJson } from "./request.ts";
import type { Json } from "./source.ts";
import { summarizeTool, type ToolSummary } from "./summary.ts";
import { toolSchemasOf } from "./tool-schema.ts";

type JsonObject = { readonly [name: string]: Json };

export type Level = "major" | "minor" | "patch";
export type Direction = "input" | "result" | "tool" | "operation" | "caller" | "authority" | "grant" | "effect" | "cost" | "operations" | "entity" | "document";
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

export interface Note {
  readonly path: string;
  readonly case?: string;
  readonly reason: string;
}

export interface RecipeDiff {
  readonly level: Level | "none";
  readonly changes: ReadonlyArray<Change>;
  readonly notes: ReadonlyArray<Note>;
  readonly structure: JsonPatch.JsonPatch;
}

export interface ChangedValue {
  readonly pointer: string;
  readonly before?: Json;
  readonly after?: Json;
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
const replaced = (value: Json, name: string, map: (item: Json) => Json): Json => (isObject(value) && Object.hasOwn(value, name) ? { ...value, [name]: map(value[name] ?? null) } : value);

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

const prose = new Set(["description", "title", "examples"]);
const meaningSchema = (schema: Json) => mapSchema(normalSchema(schema), (node) => Object.fromEntries(Object.entries(node).filter(([name]) => !prose.has(name))));

const normalLocated = ({ schema, definitions }: Located): Json => ({ schema: normalSchema(schema), definitions: eachValue(definitions, normalSchema) });
const meaningOf = ({ schema, definitions }: Located): Json => ({ schema: meaningSchema(schema), definitions: eachValue(definitions, meaningSchema) });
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
  const roots = parts.map(({ schema }) => (isObject(schema) ? schema : {}));
  const dictionaries = roots.map((root) => own(root, "additionalProperties")).filter((extra) => isObject(extra) && Object.keys(extra).length > 0);
  const [dictionary] = dictionaries;
  const additional = dictionary ?? false;
  const [only] = parts;
  const [onlyRoot] = roots;
  if (only !== undefined && onlyRoot !== undefined && parts.length === 1) return { input: { ...only, schema: { ...onlyRoot, additionalProperties: additional } }, parts, unsupported: [] };
  const properties = Object.assign({}, ...roots.map((root) => own(root, "properties") ?? {})) as JsonObject;
  const required = [...new Set(roots.flatMap((root) => {
    const names = own(root, "required");
    return Array.isArray(names) ? names : [];
  }))];
  return {
    input: { schema: { type: "object", properties, required, additionalProperties: additional }, definitions: merged(parts) },
    parts,
    unsupported: dictionaries.length > 1 ? ["several roles constrain the additional input members"] : [],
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
      return detail && { schema: { type: "object", properties: { items: { type: "array", items: detail.schema, maxItems: task.cap } }, required: ["items"], additionalProperties: false }, definitions: detail.definitions };
    }
    default:
      return undefined;
  }
};

const visitKinds: ReadonlySet<Task["kind"]> = new Set(["page", "sections", "write", "press"]);

const operationsOf = (recipe: CompiledRecipe, task: Task) =>
  rolesOf(task).flatMap(([, id]) => {
    const operation = recipe.operations.get(id);
    return operation === undefined ? [] : [operation];
  });

const contractsOf = (recipe: CompiledRecipe): ReadonlyMap<string, Contract> =>
  new Map(
    Object.entries(recipe.document.tools).flatMap(([name, tool]): ReadonlyArray<readonly [string, Contract]> => {
      const { description, task } = tool;
      if (visitKinds.has(task.kind) || tool.given !== undefined) {
        const schemas = toolSchemasOf(recipe, name, { description, task, ...(tool.given === undefined ? {} : { given: tool.given }) });
        if (Result.isFailure(schemas)) return [];
        const input = relocated(schemas.success.input.document, "");
        return [[name, { input, parts: [input], unsupported: [], result: relocated(schemas.success.output.document, ""), description }]];
      }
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

const orderCounts = ([declaration, , member, ...below]: ReadonlyArray<string>) => (declaration === "operations" && member === "request" && below.length > 0) || (declaration === "tools" && member === "aliases");
const sameNames = (before: JsonObject, after: JsonObject) => sameJson(Object.keys(before), Object.keys(after));

export const changedValues = (before: Json | undefined, after: Json | undefined, path: ReadonlyArray<string> = []): ReadonlyArray<ChangedValue> => {
  if (isObject(before) && isObject(after) && (!orderCounts(path) || sameNames(before, after))) return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((name) => changedValues(own(before, name), own(after, name), [...path, name]));
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) return before.flatMap((item: Json, index) => changedValues(item, after[index], [...path, `${index}`]));
  return before === after ? [] : [{ pointer: pointer(path), ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) }];
};

const levels: ReadonlyArray<Level> = ["patch", "minor", "major"];

const gapChanges = (budget: GapBudget, at: string, segment: string, direction: "input" | "result", outer: Located, inner: Located, level: Level, checkDefaults: boolean, reason: string): ReadonlyArray<Change> => {
  const [admitted, refused] = [codecOf(inner), codecOf(outer)];
  return within(inner, outer, checkDefaults, budget).map((gap: Gap): Change => {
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

const sideChanges = (budget: GapBudget, at: string, released: Sides, candidate: Sides, resultSegment: string, compared = { input: true, result: true }): ReadonlyArray<Change> => [
  ...(compared.input ? gapChanges(budget, at, "input", "input", candidate.input, released.input, "major", true, "a request the released contract accepts changes") : []),
  ...(compared.result ? gapChanges(budget, at, resultSegment, "result", released.result, candidate.result, "major", false, "a result the candidate can return leaves the released contract") : []),
  ...(compared.input ? gapChanges(budget, at, "input", "input", released.input, candidate.input, "minor", false, "the candidate accepts more requests") : []),
  ...(compared.result ? gapChanges(budget, at, resultSegment, "result", candidate.result, released.result, "minor", false, "the candidate returns fewer results") : []),
];

const contractChanges = (budget: GapBudget, tool: string, released: Contract, candidate: Contract): ReadonlyArray<Change> => {
  const at = toolPath(tool);
  const form: ReadonlyArray<Change> = [{ level: "patch", direction: "tool", path: at, reason: "the tool changes in prose or form, not in meaning" }];
  const identical = sameJson(released.parts.map(normalLocated), candidate.parts.map(normalLocated)) && sameLocated(released.result, candidate.result);
  if (identical) return released.description === candidate.description ? [] : form;
  const compared = { input: !sameJson(released.parts.map(meaningOf), candidate.parts.map(meaningOf)), result: !sameJson(meaningOf(released.result), meaningOf(candidate.result)) };
  if (!compared.input && !compared.result) return form;
  const unsupported = compared.input
    ? [...released.unsupported, ...candidate.unsupported].map((reason): Change => ({ level: "major", direction: "input", path: `${at}/input`, reason: `${reason}; the comparison is inconclusive`, inconclusive: true }))
    : [];
  const all = [...unsupported, ...sideChanges(budget, at, released, candidate, "result", compared)];
  return all.length > 0 ? all : form;
};

const grantsOf = (recipe: CompiledRecipe, { origin, declaration }: CompiledOperation): ReadonlyArray<string> => {
  const derived = recipe.origins.get(origin)?.derived ?? {};
  return Object.values(declaration.request?.slots ?? {}).flatMap((slot) => {
    const cookie = slot.from === "auth" && Object.hasOwn(derived, slot.value) ? derived[slot.value]?.cookie : undefined;
    return cookie === undefined ? [] : [`${origin} cookie ${cookie}`];
  });
};

const delta = (direction: Direction, at: string, before: ReadonlySet<string>, after: ReadonlySet<string>, gained: string, lost: string): ReadonlyArray<Change> => [
  ...[...after].filter((entry) => !before.has(entry)).map((entry): Change => ({ level: "major", direction, path: at, reason: `${gained} ${entry}` })),
  ...[...before].filter((entry) => !after.has(entry)).map((entry): Change => ({ level: "minor", direction, path: at, reason: `${lost} ${entry}` })),
];

const publishedOf = (aliases: ReadonlyMap<string, string>) => new Map([...aliases].map(([alias, field]) => [field, alias]));

const aliasChanges = (at: string, before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): ReadonlyArray<Change> => [
  ...[...before].filter(([alias, field]) => after.get(alias) !== field).map(([alias, field]): Change => ({ level: "major", direction: "input", path: `${at}/aliases/${JsonPointer.escapeToken(alias)}`, reason: `the candidate no longer reads the argument ${alias} as ${field}` })),
  ...[...after].filter(([alias, field]) => before.get(alias) !== field).map(([alias, field]): Change => ({ level: "minor", direction: "input", path: `${at}/aliases/${JsonPointer.escapeToken(alias)}`, reason: `the candidate reads the argument ${alias} as ${field}` })),
  ...[...publishedOf(after)].flatMap(([field, alias]): ReadonlyArray<Change> => {
    const earlier = publishedOf(before).get(field);
    if (earlier === undefined || earlier === alias || before.get(alias) !== field || after.get(earlier) !== field) return [];
    return [{ level: "major", direction: "input", path: `${at}/aliases/${JsonPointer.escapeToken(alias)}`, reason: `the candidate publishes the argument ${field} as ${alias} instead of ${earlier}` }];
  }),
];

const checked = ["subject", "outcomes", "condition", "evidence", "rows", "paging"] as const;

const checkChanges = (at: string, left: CompiledOperation, right: CompiledOperation): ReadonlyArray<Change> =>
  checked.flatMap((key): ReadonlyArray<Change> => {
    const [before, after] = [left.declaration[key], right.declaration[key]];
    return sameJson(before ?? null, after ?? null) ? [] : [{ level: "major", direction: "operation", path: `${at}/${key}`, reason: `the candidate changes the declared ${key} of the operation` }];
  });

const semantic = ["legacy", "direction", "author"] as const;

const entityChanges = (released: CompiledRecipe, candidate: CompiledRecipe): ReadonlyArray<Change> => {
  const [before, after] = [released.document.entities ?? {}, candidate.document.entities ?? {}];
  const reached = new Set([...released.operations.values()].flatMap(({ declaration }) => declaration.output.entity ?? []));
  return Object.keys(before)
    .toSorted()
    .flatMap((name): ReadonlyArray<Change> => {
      const path = `/entities/${JsonPointer.escapeToken(name)}`;
      if (!Object.hasOwn(after, name)) return reached.has(name) || semantic.some((key) => before[name]?.[key] !== undefined) ? [{ level: "major", direction: "entity", path, reason: "the candidate removes an entity that an operation returns or that declares legacy, direction or author" }] : [];
      return semantic.flatMap((key): ReadonlyArray<Change> => {
        const [was, is] = [before[name]?.[key], after[name]?.[key]];
        return sameJson(was ?? null, is ?? null) ? [] : [{ level: "major", direction: "entity", path: `${path}/${key}`, reason: `the candidate changes the ${key} of the entity` }];
      });
    });
};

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
    ...right.entities.filter(({ id }) => !left.entities.some((entity) => entity.id === id)).map(({ id }): Change => ({ level: "major", direction: "entity", path: at, reason: `the tool newly reaches the entity ${id}` })),
    ...measures,
    ...reached,
  ];
};

type Observation = { readonly _tag: "Change"; readonly change: Change } | { readonly _tag: "Note"; readonly note: Note };

const callerObservations = (tool: string, released: CompiledRecipe, candidate: CompiledRecipe, cases: ReadonlyArray<ReplayCase>): ReadonlyArray<Observation> =>
  cases
    .filter((replayCase) => replayCase.tool === tool)
    .flatMap((replayCase): ReadonlyArray<Observation> => {
      if (!Effect.runSync(runCase(released, replayCase)).passed) return [];
      const { passed, failures } = Effect.runSync(runCase(candidate, replayCase));
      if (passed) return [];
      const at = toolPath(tool);
      const unsupported = failures.find((failure) => failure.kind === "unsupported");
      if (unsupported?.kind === "unsupported") {
        return [{ _tag: "Change", change: { level: "major", direction: "caller", path: at, reason: `the candidate cannot replay the released case ${replayCase.id}: ${unsupported.reason}; the comparison is inconclusive`, witness: replayCase.id, inconclusive: true } }];
      }
      const unrecorded = failures.find(({ kind }) => kind === "mismatch" || kind === "extraAttempt");
      if (unrecorded !== undefined) return [{ _tag: "Note", note: { path: at, case: replayCase.id, reason: `the candidate sends a request the released case ${replayCase.id} has no recording for (${unrecorded.kind}), so its behaviour is not established` } }];
      const outcome = failures.find((failure) => failure.kind === "outcome");
      const observed = outcome?.kind === "outcome" ? `expected ${outcome.expected}, observed ${outcome.observed}` : "the candidate leaves recorded exchanges unused";
      return [{ _tag: "Change", change: { level: "major", direction: "caller", path: at, reason: `the released case ${replayCase.id} fails on the candidate: ${observed}`, witness: replayCase.id } }];
    });

const continuationWitness = (id: string, cases: ReadonlyArray<ReplayCase>) => cases.find(({ continuation }) => continuation?.startsWith(continuationOf(id, "")) === true)?.continuation ?? continuationOf(id, "next");

const pagingChanges = (tool: string, leftTask: Task, rightTask: Task, cases: ReadonlyArray<ReplayCase>): ReadonlyArray<Change> => {
  if (leftTask.kind !== "listPaged" || (rightTask.kind === "listPaged" && rightTask.list === leftTask.list)) return [];
  const accepted = rightTask.kind === "listPaged" ? `the candidate accepts continuations of ${rightTask.list} alone` : "the candidate accepts no continuation";
  return [{ level: "major", direction: "tool", path: `${toolPath(tool)}/task/list`, reason: `the released tool issues continuations of ${leftTask.list}, and ${accepted}`, witness: continuationWitness(leftTask.list, cases) }];
};

const sidesOf = ({ input, output }: CompiledOperation): Sides => ({ input: relocated(input.document, ""), result: relocated(output.document, "") });

const pagedBy = (recipe: CompiledRecipe, id: string) => Object.values(recipe.document.tools).some(({ task }) => task.kind === "listPaged" && task.list === id);

const operationChanges = (budget: GapBudget, released: CompiledRecipe, candidate: CompiledRecipe, cases: ReadonlyArray<ReplayCase>): ReadonlyArray<Change> =>
  [...new Set([...released.operations.keys(), ...candidate.operations.keys()])].toSorted().flatMap((id): ReadonlyArray<Change> => {
    const [left, right] = [released.operations.get(id), candidate.operations.get(id)];
    const at = `/operations/${JsonPointer.escapeToken(id)}`;
    if (left === undefined) return right === undefined ? [] : [{ level: "minor", direction: "operation", path: at, reason: `the candidate adds the operation at the origin ${right.origin} with the path ${right.declaration.path}` }];
    if (right === undefined) {
      const continuation = pagedBy(released, id) ? continuationWitness(id, cases) : undefined;
      return [{ level: "major", direction: "operation", path: at, reason: "the candidate removes or renames the operation", ...(continuation === undefined ? {} : { witness: continuation }) }];
    }
    const origin: ReadonlyArray<Change> = left.origin === right.origin ? [] : [{ level: "major", direction: "authority", path: at, reason: `the operation moves from the authority ${left.origin} to ${right.origin}` }];
    const [leftSides, rightSides] = [sidesOf(left), sidesOf(right)];
    return [
      ...origin,
      ...effectChange(at, "operation", left.declaration.effect, right.declaration.effect),
      ...delta("grant", at, new Set(grantsOf(released, left)), new Set(grantsOf(candidate, right)), "the operation newly sends", "the operation no longer sends"),
      ...checkChanges(at, left, right),
      ...(sameSides(leftSides, rightSides) ? [] : sideChanges(budget, at, leftSides, rightSides, "output")),
    ];
  });

const requestParts = new Set(["query", "headers", "body", "slots"]);
const signInOriginOf = ({ document, operations }: CompiledRecipe) => operations.get(document.auth.probe)?.origin ?? "";

const identityPath = ({ document }: CompiledRecipe, origin: string, probe: string, part: string) => {
  if (part !== "derived") return pointer(["operations", probe, ...(requestParts.has(part) ? ["request"] : []), part]);
  const further = Object.keys(document.auth.origins ?? {}).find((declared) => normalizeOrigin(declared) === origin);
  return pointer(["auth", ...(further === undefined ? [] : ["origins", further]), part]);
};

const identityChanges = (released: CompiledRecipe, candidate: CompiledRecipe): ReadonlyArray<Change> => {
  if ([released, candidate].some(({ document }) => document.auth.kind === "anonymous")) return [];
  const [left, right] = [signInOriginOf(released), signInOriginOf(candidate)];
  const further = [...released.origins.keys()].filter((origin) => origin !== left && origin !== right && candidate.origins.has(origin));
  return [[left, right] as const, ...further.map((origin) => [origin, origin] as const)].flatMap(([was, is]): ReadonlyArray<Change> => {
    const [before, after]: ReadonlyArray<JsonObject | undefined> = [probePartsOf(released, was), probePartsOf(candidate, is)];
    const probe = candidate.origins.get(is)?.probe;
    if (before === undefined || after === undefined || probe === undefined) return [];
    const [earlier, now] = [released.operations.get(probe), candidate.operations.get(probe)];
    const reported = new Set(earlier === undefined ? [] : [...(earlier.origin === now?.origin ? [] : ["origin"]), ...(earlier.declaration.subject === now?.declaration.subject ? [] : ["subject"])]);
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((part) => !reported.has(part) && !sameJson(own(before, part) ?? null, own(after, part) ?? null))
      .map((part): Change => ({ level: "major", direction: "operation", path: identityPath(candidate, is, probe, part), reason: `the candidate changes ${part} in the request that asks ${is} who is signed in` }));
  });
};

const checkpointChanges = (released: CompiledRecipe, candidate: CompiledRecipe): ReadonlyArray<Change> =>
  sameJson(released.document.auth.checkpoint ?? null, candidate.document.auth.checkpoint ?? null)
    ? []
    : [{ level: "major", direction: "document", path: "/auth/checkpoint", reason: "the candidate changes the markers that settle a reply as AccountCheckpoint" }];

const signedOutChanges = (released: CompiledRecipe, candidate: CompiledRecipe): ReadonlyArray<Change> =>
  sameJson(signedOutMarkersOf(released.document), signedOutMarkersOf(candidate.document))
    ? []
    : [{ level: "major", direction: "document", path: "/auth/signedOut", reason: "the candidate changes the redirect targets that settle a probe as SignedOut" }];

const kindChanges = (released: CompiledRecipe, candidate: CompiledRecipe): ReadonlyArray<Change> =>
  released.document.auth.kind === candidate.document.auth.kind
    ? []
    : [{ level: "major", direction: "document", path: "/auth/kind", reason: `the candidate changes the account kind from ${released.document.auth.kind} to ${candidate.document.auth.kind}` }];

export const diffRecipes = (released: CompiledRecipe, candidate: CompiledRecipe, cases: ReadonlyArray<ReplayCase> = []): RecipeDiff => {
  const budget = gapBudget();
  const [before, after] = [contractsOf(released), contractsOf(candidate)];
  const tools = [...new Set([...before.keys(), ...after.keys()])].toSorted();
  const observed = tools.flatMap((tool): ReadonlyArray<Observation> => {
    const [left, right] = [before.get(tool), after.get(tool)];
    const at = toolPath(tool);
    const changed = (changes: ReadonlyArray<Change>) => changes.map((change): Observation => ({ _tag: "Change", change }));
    if (right === undefined) return changed([{ level: "major", direction: "tool", path: at, reason: "the candidate drops the tool" }]);
    if (left === undefined) {
      const summary = summarizeTool(candidate, tool);
      const reach = Result.isSuccess(summary) ? `, which reaches ${summary.success.origins.join(", ")}` : "";
      return changed([{ level: "minor", direction: "tool", path: at, reason: `the candidate adds the tool${reach}` }]);
    }
    const [leftTask, rightTask] = [released.document.tools[tool]?.task, candidate.document.tools[tool]?.task];
    const aliasesOf = (recipe: CompiledRecipe) => new Map(Object.entries(recipe.document.tools[tool]?.aliases ?? {}));
    const tasks =
      leftTask === undefined || rightTask === undefined
        ? []
        : [...pagingChanges(tool, leftTask, rightTask, cases), ...summaryChanges(tool, released, candidate, leftTask, rightTask), ...aliasChanges(at, aliasesOf(released), aliasesOf(candidate))];
    return [...changed(contractChanges(budget, tool, left, right)), ...callerObservations(tool, released, candidate, cases), ...changed(tasks)];
  });
  const toolChanges = observed.flatMap((observation) => (observation._tag === "Change" ? [observation.change] : []));
  const changes = [...toolChanges, ...operationChanges(budget, released, candidate, cases), ...identityChanges(released, candidate), ...entityChanges(released, candidate), ...kindChanges(released, candidate), ...checkpointChanges(released, candidate), ...signedOutChanges(released, candidate)];
  const omitted: ReadonlyArray<Note> = budget.omitted > 0 ? [{ path: "", reason: `the comparison omits ${budget.omitted} further gap paths after its budget of reported gaps` }] : [];
  const notes = [...observed.flatMap((observation) => (observation._tag === "Note" ? [observation.note] : [])), ...omitted];
  const outside = changes.length === 0 ? JsonPatch.get(normalDocument(released.document), normalDocument(candidate.document)) : [];
  const document = outside.map(({ op, path }): Change => ({ level: "patch", direction: "document", path, reason: `the document ${op === "add" ? "adds" : op === "remove" ? "removes" : "replaces"} a value outside the tool contracts` }));
  const all = [...changes, ...document];
  const level = all.reduce<Level | "none">((highest, { level }) => (highest === "none" || levels.indexOf(level) > levels.indexOf(highest) ? level : highest), "none");
  return { level, changes: all, notes, structure: JsonPatch.get(released.document, candidate.document) };
};
