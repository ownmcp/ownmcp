import { CoreType, coreVersion, resemblingCoreTypes } from "@ownmcp/contracts/core";
import { pointerOf } from "@ownmcp/contracts/errors";
import { JsonPointer, Result, Schema, SchemaIssue } from "effect";
import { BrandColor, logoFile } from "./brand.ts";
import { canonical, importAuthorSchema, type AuthorSchema, type Refusal, type Role } from "./profile.ts";
import { hostileSlotValues, routeOf } from "./route.ts";
import { compileSelector, type Projection } from "./selector.ts";
import { checkSource, type Json } from "./source.ts";

export const formatName = "ownmcp.recipe";
export const formatVersion = 1;
export const reservedInputNames: ReadonlyArray<string> = ["intentId", "repeatOf"];

const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u));
const ToolName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u));
const RecipeId = Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u));
const HeaderName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u));
const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const RoleName = Schema.Literals(["operation", "lookup", "read", "list", "detail", "live", "token", "write"]);
export type RoleName = typeof RoleName.Type;

const Slot = Schema.Union([
  Schema.Struct({ from: Schema.Literal("input"), field: Schema.String }),
  Schema.Struct({ from: Schema.Literal("auth"), value: Name }),
  Schema.Struct({ from: Schema.Literal("role"), role: RoleName, field: Schema.String }),
]).pipe(Schema.toTaggedUnion("from"));

const RequestBody = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("json"), value: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("form"), fields: Schema.Record(Schema.String, Schema.String) }),
]).pipe(Schema.toTaggedUnion("kind"));

const Request = Schema.Struct({
  query: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.NonEmptyString, value: Schema.String }))),
  headers: Schema.optionalKey(Schema.Record(HeaderName, Schema.String)),
  body: Schema.optionalKey(RequestBody),
  slots: Schema.optionalKey(Schema.Record(Name, Slot)),
});

export const Paging = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("cursor"), next: Schema.String, slot: Name }),
  Schema.Struct({ kind: Schema.Literal("offsetCount"), offset: Name, count: Name, size: Positive }),
  Schema.Struct({ kind: Schema.Literal("pageNumber"), page: Name, first: Schema.Literals([0, 1]) }),
  Schema.Struct({ kind: Schema.Literal("nextLink"), next: Schema.String }),
]).pipe(Schema.toTaggedUnion("kind"));
export type Paging = typeof Paging.Type;

export const Operation = Schema.Struct({
  origin: Schema.String,
  method: Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: Schema.String,
  input: Schema.Json,
  request: Schema.optionalKey(Request),
  paging: Schema.optionalKey(Paging),
  projection: Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]),
  output: Schema.Struct({ schema: Schema.Json, entity: Schema.optionalKey(Name) }),
  effect: Schema.Literals(["read", "write"]),
  class: Name,
  weight: Positive,
  route: Name,
  batchElement: Schema.optionalKey(Schema.Boolean),
  cache: Schema.optionalKey(Schema.Struct({ maxAge: Count })),
  invalidates: Schema.optionalKey(Schema.Array(Schema.Struct({ entity: Name, key: Schema.String }))),
});
export type Operation = typeof Operation.Type;

export const Task = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("single"), operation: Name }),
  Schema.Struct({ kind: Schema.Literal("lookupThenRead"), lookup: Name, read: Name }),
  Schema.Struct({ kind: Schema.Literal("listPaged"), list: Name }),
  Schema.Struct({ kind: Schema.Literal("listThenDetail"), list: Name, detail: Name, cap: Positive }),
  Schema.Struct({ kind: Schema.Literal("tokenThenWrite"), live: Name, token: Name, write: Name }),
]).pipe(Schema.toTaggedUnion("kind"));
export type Task = typeof Task.Type;

const Tool = Schema.Struct({ description: Schema.NonEmptyString, task: Task, inputDependent: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)) });

export const resultOperationOf = (task: Task) => (task.kind === "single" ? task.operation : task.kind === "lookupThenRead" ? task.read : undefined);

const Entity = Schema.Struct({
  schema: Schema.Json,
  key: Schema.String,
  class: Schema.Literals(["cache", "log"]),
  maxAge: Count,
  core: Schema.optionalKey(CoreType),
});

const Auth = Schema.Struct({
  kind: Schema.Literal("browserSession"),
  probe: Name,
  derived: Schema.optionalKey(Schema.Record(Name, Schema.Struct({ cookie: Schema.NonEmptyString, transform: Schema.Literals(["raw", "unquote"]) }))),
  errors: Schema.optionalKey(
    Schema.Array(Schema.Struct({ status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })), error: Schema.Literals(["SignedOut", "RateLimited", "Cooldown", "UpstreamChanged"]) })),
  ),
});

const Limits = Schema.Struct({
  classes: Schema.Record(Name, Schema.Struct({ window: Schema.Literals(["utcDay", "utcWeek"]), recommended: Positive, maximum: Positive })),
  routes: Schema.Record(Name, Schema.Struct({ perMinute: Positive })),
  accountPerDay: Positive,
});

const View = Schema.Struct({ html: Schema.String, css: Schema.optionalKey(Schema.String), bindings: Schema.optionalKey(Schema.Record(Name, Schema.String)) });

export const RecipeDocument = Schema.Struct({
  format: Schema.Literal(formatName),
  version: Schema.Literal(formatVersion),
  id: RecipeId,
  name: Schema.NonEmptyString,
  logo: Schema.Literal(logoFile),
  brandColor: BrandColor,
  operations: Schema.Record(Name, Operation),
  tools: Schema.Record(ToolName, Tool),
  entities: Schema.optionalKey(Schema.Record(Name, Entity)),
  auth: Auth,
  limits: Limits,
  views: Schema.optionalKey(Schema.Record(Name, View)),
  events: Schema.optionalKey(Schema.Never.annotate({ message: "events is reserved in format version 1" })),
}).annotate({ identifier: "RecipeDocument" });
export type RecipeDocument = typeof RecipeDocument.Type;

export interface CompiledOperation {
  readonly id: string;
  readonly origin: string;
  readonly declaration: Operation;
  readonly input: AuthorSchema;
  readonly output: AuthorSchema;
  readonly projection: Projection;
}

export interface Hint {
  readonly declaration: string;
  readonly pointer: string;
  readonly core: CoreType;
  readonly text: string;
}

export interface CompiledRecipe {
  readonly document: RecipeDocument;
  readonly operations: ReadonlyMap<string, CompiledOperation>;
  readonly hints: ReadonlyArray<Hint>;
}

export type Refusals = readonly [Refusal, ...Refusal[]];

type Path = ReadonlyArray<string | number>;
type JsonObject = { readonly [name: string]: Json };

export const rolesOf = (task: Task): ReadonlyArray<readonly [RoleName, string]> => {
  switch (task.kind) {
    case "single":
      return [["operation", task.operation]];
    case "lookupThenRead":
      return [["lookup", task.lookup], ["read", task.read]];
    case "listPaged":
      return [["list", task.list]];
    case "listThenDetail":
      return [["list", task.list], ["detail", task.detail]];
    case "tokenThenWrite":
      return [["live", task.live], ["token", task.token], ["write", task.write]];
  }
};

export const normalizeOrigin = (origin: string): string | undefined => {
  if (!URL.canParse(origin)) return undefined;
  const url = new URL(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const scheme = url.protocol === "https:" || (url.protocol === "http:" && loopback);
  return scheme && url.username === "" && url.password === "" && url.pathname === "/" && !/[?#]/u.test(origin) ? url.origin : undefined;
};

const refusalAt = (path: Path, reason: string): Refusal => ({
  declaration: path.length <= 1 ? "recipe" : path.slice(0, Math.min(path.length - 1, 3)).join("."),
  field: String(path.at(-1) ?? ""),
  pointer: pointerOf(path),
  reason,
});

const pathOf = (pointer: string): Path => (pointer === "" ? [] : pointer.slice(1).split("/").map(JsonPointer.unescapeToken));

const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const propertiesOf = (schema: Json | undefined): JsonObject => (isObject(schema) && isObject(schema["properties"]) ? schema["properties"] : {});
const requiredOf = (schema: Json | undefined): ReadonlyArray<string> =>
  isObject(schema) && Array.isArray(schema["required"]) ? schema["required"].filter((name): name is string => typeof name === "string") : [];
const own = <V>(record: { readonly [name: string]: V }, name: string): V | undefined => (Object.hasOwn(record, name) ? record[name] : undefined);
const definitionsOf = (schema: Json): JsonObject => (isObject(schema) && isObject(schema["$defs"]) ? schema["$defs"] : {});
const annotationNames = new Set(["title", "description", "examples", "default"]);
const unordered = new Set(["required", "enum"]);
const referenceTarget = (reference: string) => JsonPointer.unescapeToken(reference.slice("#/$defs/".length));

const contracts = () => {
  const interned = new Map<string, number>();
  const definitionIds = new Map<JsonObject, Map<string, number>>();
  const intern = (content: string) => {
    const known = interned.get(content);
    if (known !== undefined) return known;
    interned.set(content, interned.size);
    return interned.size - 1;
  };
  const idOf = (schema: Json, definitions: JsonObject): number => {
    if (!isObject(schema)) return intern(JSON.stringify(schema));
    const reference = schema["$ref"];
    if (typeof reference === "string") {
      const ids = definitionIds.get(definitions) ?? new Map<string, number>();
      definitionIds.set(definitions, ids);
      const name = referenceTarget(reference);
      const known = ids.get(name);
      if (known !== undefined) return known;
      const id = idOf(canonical(own(definitions, name) ?? {}), definitions);
      ids.set(name, id);
      return id;
    }
    const members = Object.keys(schema)
      .filter((name) => !annotationNames.has(name) && name !== "$defs" && name !== "$schema")
      .toSorted()
      .map((name): [string, Json] => {
        const value = schema[name] ?? null;
        if (name === "properties" && isObject(value)) return [name, Object.keys(value).toSorted().map((key) => [key, idOf(value[key] ?? null, definitions)])];
        if (name === "items" || name === "additionalProperties") return [name, isObject(value) ? idOf(value, definitions) : value];
        if (unordered.has(name) && Array.isArray(value)) return [name, value.map((item) => JSON.stringify(item)).toSorted()];
        return [name, value];
      });
    return intern(JSON.stringify(members));
  };
  return (schema: Json, definitions: JsonObject) => idOf(canonical(schema), definitions);
};

const resolved = (schema: Json | undefined, definitions: JsonObject): Json | undefined => {
  const seen = new Set<string>();
  let current = schema;
  while (isObject(current) && typeof current["$ref"] === "string") {
    const name = referenceTarget(current["$ref"]);
    if (seen.has(name)) return undefined;
    seen.add(name);
    current = own(definitions, name);
  }
  return current;
};

const slotValue = "slot";
const placeholders = (template: string) => [...template.matchAll(/\{([^{}]*)\}/gu)].map(([, name = ""]) => name);
const located = SchemaIssue.makeFormatterStandardSchemaV1();

const pagingSlots = (paging: Paging | undefined): ReadonlyArray<string> => {
  switch (paging?.kind) {
    case "cursor":
      return [paging.slot];
    case "offsetCount":
      return [paging.offset, paging.count];
    case "pageNumber":
      return [paging.page];
    default:
      return [];
  }
};

const outputFieldsOf = (operation: Operation, role: RoleName, task: Task): JsonObject => {
  const schema = operation.output.schema;
  return task.kind === "listThenDetail" && role === "list" && isObject(schema) ? propertiesOf(schema["items"]) : propertiesOf(schema);
};

const checkDocument = (document: RecipeDocument): Result.Result<CompiledRecipe, Refusals> => {
  const refusals: Refusal[] = [];
  const refuse = (path: Path, reason: string) => void refusals.push(refusalAt(path, reason));
  const hints: Hint[] = [];
  const compiled = new Map<string, CompiledOperation>();
  const entities = document.entities ?? {};
  const derived = document.auth.derived ?? {};

  const authorSchema = (path: Path, role: Role, schema: Json) => {
    const base = pointerOf(path);
    const imported = importAuthorSchema(path.join("."), role, schema);
    if (Result.isSuccess(imported)) return imported.success;
    for (const refusal of imported.failure) refusals.push({ ...refusal, field: refusal.field === "" ? String(path.at(-1)) : refusal.field, pointer: base + refusal.pointer });
    return undefined;
  };
  const selectorAt = (path: Path, fragment: string) => {
    const selector = compileSelector(fragment);
    if (Result.isFailure(selector)) refuse(path, selector.failure);
    return Result.getOrUndefined(selector);
  };

  const contractOf = contracts();
  const addressing = new Map<string, ReadonlySet<string>>();
  const entityKeys = new Map<string, number>();
  for (const [name, entity] of Object.entries(entities)) {
    const at = (...rest: Path): Path => ["entities", name, ...rest];
    const imported = authorSchema(at("schema"), "value", entity.schema);
    const fields = propertiesOf(entity.schema);
    const keySchema = own(fields, entity.key);
    if (keySchema === undefined || !requiredOf(entity.schema).includes(entity.key)) refuse(at("key"), `the key ${entity.key} is a required field of the entity schema`);
    else if (imported !== undefined) entityKeys.set(name, contractOf(keySchema, definitionsOf(entity.schema)));
    if (entity.core !== undefined) continue;
    for (const core of resemblingCoreTypes(Object.keys(fields))) {
      hints.push({ declaration: `entities.${name}`, pointer: pointerOf(at()), core, text: `The entity resembles ${coreVersion} ${core}. Map it with "core": "${core}" to share the type.` });
    }
  }

  const probeOrigin = normalizeOrigin(own(document.operations, document.auth.probe)?.origin ?? "");
  for (const [id, operation] of Object.entries(document.operations)) {
    const at = (...rest: Path): Path => ["operations", id, ...rest];
    const origin = normalizeOrigin(operation.origin);
    if (origin === undefined) refuse(at("origin"), "the origin is an https origin, or an http origin on a loopback host, with no path, query or credentials");
    if (!/^\/(?!\/)/u.test(operation.path) || /[\\?#]/u.test(operation.path)) refuse(at("path"), "the route template starts with exactly one / and holds no backslash, ? or #");
    else if (origin !== undefined) {
      const [neutral, ...hostile] = [slotValue, ...hostileSlotValues].map((value) => routeOf(origin, operation.path, () => value));
      const foreign = [neutral, ...hostile].some((route) => route !== undefined && Result.isFailure(route) && route.failure.reason === "foreignOrigin");
      if (foreign) refuse(at("path"), "the route template resolves outside the declared origin");
      else if (neutral === undefined || Result.isFailure(neutral)) refuse(at("path"), "the route template does not resolve against the declared origin");
    }
    const input = authorSchema(at("input"), "call", operation.input);
    const output = authorSchema(at("output", "schema"), "output", operation.output.schema);
    const inputFields = propertiesOf(operation.input);
    for (const name of reservedInputNames) if (Object.hasOwn(inputFields, name)) refuse(at("input", "properties", name), `${name} is a write control that the engine reserves`);

    const slots = operation.request?.slots ?? {};
    const paged = new Set(pagingSlots(operation.paging));
    const placed = new Set<string>();
    const addressed = new Set<string>();
    addressing.set(id, addressed);
    const place = (path: Path, template: string, header: boolean, address = false) => {
      for (const name of placeholders(template)) {
        placed.add(name);
        if (address) addressed.add(name);
        const slot = own(slots, name);
        if (slot === undefined && !paged.has(name)) refuse(path, `the placeholder {${name}} names no declared slot`);
        if (slot?.from === "auth" && !header) refuse(path, `the slot ${name} carries a cookie value and stands in a header alone`);
      }
    };
    const placeJson = (path: Path, value: Json): void => {
      if (typeof value === "string") place(path, value, false);
      else if (Array.isArray(value)) value.forEach((item, index) => placeJson([...path, index], item));
      else if (isObject(value)) for (const [name, item] of Object.entries(value)) placeJson([...path, name], item);
    };
    place(at("path"), operation.path, false, true);
    (operation.request?.query ?? []).forEach(({ value }, index) => place(at("request", "query", index, "value"), value, false, true));
    for (const [name, template] of Object.entries(operation.request?.headers ?? {})) place(at("request", "headers", name), template, true);
    const body = operation.request?.body;
    if (body?.kind === "json") placeJson(at("request", "body", "value"), body.value);
    if (body?.kind === "form") for (const [name, template] of Object.entries(body.fields)) place(at("request", "body", "fields", name), template, false);
    for (const [name, slot] of Object.entries(slots)) {
      if (!placed.has(name)) refuse(at("request", "slots", name), `the slot ${name} stands in no template`);
      if (slot.from === "input" && !Object.hasOwn(inputFields, slot.field)) refuse(at("request", "slots", name, "field"), `the input declares no field ${slot.field}`);
      if (slot.from === "auth" && !Object.hasOwn(derived, slot.value)) refuse(at("request", "slots", name, "value"), `auth declares no derived value ${slot.value}`);
      if (slot.from === "auth" && origin !== undefined && probeOrigin !== undefined && origin !== probeOrigin) {
        refuse(at("request", "slots", name), `the slot ${name} carries a cookie value and goes only to ${probeOrigin}, the origin of the auth probe`);
      }
    }
    for (const name of paged) if (!placed.has(name)) refuse(at("paging"), `the paging slot ${name} stands in no template`);
    if (operation.paging?.kind === "cursor" || operation.paging?.kind === "nextLink") selectorAt(at("paging", "next"), operation.paging.next);

    const projection = ((): Projection | undefined => {
      if (typeof operation.projection === "string") {
        const selector = selectorAt(at("projection"), operation.projection);
        return selector && { _tag: "whole", selector };
      }
      const declared = propertiesOf(operation.output.schema);
      const required = requiredOf(operation.output.schema);
      const fields = Object.entries(operation.projection).flatMap(([name, fragment]) => {
        if (!Object.hasOwn(declared, name)) refuse(at("projection", name), `the output schema declares no field ${name}`);
        const selector = selectorAt(at("projection", name), fragment);
        return selector ? [{ name, selector, required: required.includes(name) }] : [];
      });
      for (const name of required) if (!Object.hasOwn(operation.projection, name)) refuse(at("projection"), `the projection selects no value for the required field ${name}`);
      return { _tag: "fields", fields };
    })();

    const limit = own(document.limits.classes, operation.class);
    if (limit === undefined) refuse(at("class"), `limits declares no action class ${operation.class}`);
    else if (operation.weight > limit.maximum) refuse(at("weight"), `the weight exceeds the maximum ${limit.maximum} of the class ${operation.class}`);
    if (!Object.hasOwn(document.limits.routes, operation.route)) refuse(at("route"), `limits declares no route ${operation.route}`);
    const entity = operation.output.entity;
    if (entity !== undefined && !Object.hasOwn(entities, entity)) refuse(at("output", "entity"), `entities declares no ${entity}`);
    const entityKey = entity === undefined ? undefined : entityKeys.get(entity);
    if (entity !== undefined && entityKey !== undefined && output !== undefined) {
      const schema = operation.output.schema;
      const definitions = definitionsOf(schema);
      const record = resolved(isObject(schema) && schema["type"] === "array" ? schema["items"] : schema, definitions);
      const key = own(entities, entity)?.key ?? "";
      const declared = own(propertiesOf(record), key);
      if (declared === undefined || !requiredOf(record).includes(key) || contractOf(declared, definitions) !== entityKey) {
        refuse(at("output", "schema"), `the output of the entity ${entity} declares its key ${key} as a required field with the key schema of the entity`);
      }
    }
    if (operation.effect === "write" && operation.cache !== undefined) refuse(at("cache"), "a write is never cached");
    if (operation.effect === "read" && operation.invalidates !== undefined) refuse(at("invalidates"), "a read invalidates nothing");
    (operation.invalidates ?? []).forEach((target, index) => {
      if (!Object.hasOwn(entities, target.entity)) refuse(at("invalidates", index, "entity"), `entities declares no ${target.entity}`);
      if (!Object.hasOwn(inputFields, target.key)) refuse(at("invalidates", index, "key"), `the input declares no field ${target.key}`);
    });
    if (origin !== undefined && input !== undefined && output !== undefined && projection !== undefined) compiled.set(id, { id, origin, declaration: operation, input, output, projection });
  }

  for (const [name, limit] of Object.entries(document.limits.classes)) {
    if (limit.recommended > limit.maximum) refuse(["limits", "classes", name, "recommended"], "the recommended value exceeds the maximum");
  }

  const probe = own(document.operations, document.auth.probe);
  if (probe === undefined) refuse(["auth", "probe"], `operations declares no ${document.auth.probe}`);
  else if (probe.effect !== "read") refuse(["auth", "probe"], "the probe is a read");

  for (const [tool, { task, inputDependent = [] }] of Object.entries(document.tools)) {
    const roles = rolesOf(task);
    const result = own(document.operations, resultOperationOf(task) ?? "");
    inputDependent.forEach((field, index) => {
      const at: Path = ["tools", tool, "inputDependent", index];
      if (result === undefined) refuse(at, "an input-dependent field belongs to the result of a single or lookupThenRead tool");
      else if (!Object.hasOwn(propertiesOf(result.output.schema), field)) refuse(at, `the result of ${tool} declares no field ${field}`);
    });
    const inputs = new Map<string, Array<{ readonly at: Path; readonly schema: Json; readonly definitions: JsonObject }>>();
    roles.forEach(([role, id], position) => {
      const at: Path = ["tools", tool, "task", role];
      const operation = own(document.operations, id);
      if (operation === undefined) return refuse(at, `operations declares no ${id}`);
      const expected = role === "write" ? "write" : role === "operation" ? operation.effect : "read";
      if (operation.effect !== expected) refuse(at, `the role ${role} binds a ${expected}`);
      if (task.kind === "listPaged" && operation.paging === undefined) refuse(at, "the list of listPaged declares its paging");
      const schema = operation.output.schema;
      if (task.kind === "listThenDetail" && role === "list" && !(isObject(schema) && schema["type"] === "array" && isObject(schema["items"]) && schema["items"]["type"] === "object")) {
        refuse(at, "the list of listThenDetail returns an array of objects");
      }
      for (const [name, slot] of Object.entries(operation.request?.slots ?? {})) {
        if (slot.from !== "role") continue;
        const source = roles.slice(0, position).find(([earlier]) => earlier === slot.role);
        const sourceOperation = source && own(document.operations, source[1]);
        if (sourceOperation === undefined) refuse(at, `the slot ${name} of ${id} reads the role ${slot.role}, which does not precede ${role}`);
        else if (!Object.hasOwn(outputFieldsOf(sourceOperation, slot.role, task), slot.field)) refuse(at, `the slot ${name} of ${id} reads ${slot.field}, which the role ${slot.role} does not return`);
      }
      if (!compiled.has(id)) return;
      for (const [field, fieldSchema] of Object.entries(propertiesOf(operation.input))) inputs.set(field, [...(inputs.get(field) ?? []), { at, schema: fieldSchema, definitions: definitionsOf(operation.input) }]);
    });
    for (const [field, [first, ...later]] of inputs) {
      if (first === undefined || later.length === 0) continue;
      const contract = contractOf(first.schema, first.definitions);
      for (const other of later) if (contractOf(other.schema, other.definitions) !== contract) refuse(other.at, `the input field ${field} differs from the field of an earlier role`);
    }
    if (task.kind === "tokenThenWrite") {
      const at: Path = ["tools", tool, "task", "live"];
      const live = own(document.operations, task.live);
      const write = own(document.operations, task.write);
      const target = (write?.invalidates ?? []).find(({ entity }) => entity === live?.output.entity);
      if (live !== undefined && write !== undefined && target === undefined) refuse(at, "the live read returns an entity that the write invalidates");
      if (live !== undefined && write !== undefined && target !== undefined) {
        const addressed = addressing.get(task.live) ?? new Set<string>();
        const bound = Object.entries(live.request?.slots ?? {}).some(([name, slot]) => slot.from === "input" && slot.field === target.key && addressed.has(name));
        const liveField = own(propertiesOf(live.input), target.key);
        const writeField = own(propertiesOf(write.input), target.key);
        const comparable = liveField !== undefined && writeField !== undefined && compiled.has(task.live) && compiled.has(task.write);
        if (!bound || liveField === undefined || (comparable && contractOf(liveField, definitionsOf(live.input)) !== contractOf(writeField, definitionsOf(write.input)))) {
          refuse(at, `the live read takes the input ${target.key} that the write invalidates by, with the same schema, in a path or query slot`);
        }
        if ((live.cache?.maxAge ?? own(entities, target.entity)?.maxAge ?? 0) !== 0) refuse(at, "the live read declares cache maxAge 0, so the mirror never answers it");
      }
    }
  }

  for (const [name, view] of Object.entries(document.views ?? {})) {
    if (!Object.hasOwn(entities, name)) refuse(["views", name], `entities declares no ${name}`);
    for (const [binding, fragment] of Object.entries(view.bindings ?? {})) selectorAt(["views", name, "bindings", binding], fragment);
  }

  const [first, ...rest] = refusals;
  return first === undefined ? Result.succeed({ document, operations: compiled, hints }) : Result.fail([first, ...rest]);
};

const decodeDocument = Schema.decodeUnknownResult(RecipeDocument);

export const validateRecipe = (bytes: Uint8Array): Result.Result<CompiledRecipe, Refusals> => {
  const source = checkSource(bytes);
  if (Result.isFailure(source)) {
    const [first, ...rest] = source.failure.map(({ kind, place }) => ({ ...refusalAt(pathOf(place.pointer), `${kind} at line ${place.line}, column ${place.column}`), pointer: place.pointer }));
    return Result.fail([first ?? refusalAt([], "the source is empty"), ...rest]);
  }
  const decoded = decodeDocument(source.success, { errors: "all", onExcessProperty: "error" });
  if (Result.isFailure(decoded)) {
    const [first, ...rest] = located(decoded.failure.issue).issues.map(({ path = [], message }) => refusalAt(path.map((key) => (typeof key === "object" ? String(key.key) : String(key))), message));
    return Result.fail([first ?? refusalAt([], "the document does not match format version 1"), ...rest]);
  }
  return checkDocument(decoded.success);
};
