import { CoreType, coreVersion, resemblingCoreTypes } from "@ownmcp/contracts/core";
import { pointerOf } from "@ownmcp/contracts/errors";
import { Period } from "@ownmcp/contracts/settings";
import { JsonPointer, Result, Schema, SchemaIssue } from "effect";
import { BrandColor, logoFile } from "./brand.ts";
import { coreGaps } from "./conformance.ts";
import { type Located, within } from "./inclusion.ts";
import { canonical, importAuthorSchema, type AuthorSchema, type Refusal, type Role } from "./profile.ts";
import { canonicalJson } from "./json.ts";
import { caseRepeats, sameJson } from "./request.ts";
import { hostileSlotValues, routeOf } from "./route.ts";
import { bodyOf, compileSelector, type Field, type Projection, select, type Selector } from "./selector.ts";
import { checkSource, type Json } from "./source.ts";
import { checkStyleSheet, compileTemplate, ViewRejected } from "./view.ts";

export const formatName = "ownmcp.recipe";
export const formatVersion = 1;
export const reservedInputNames: ReadonlyArray<string> = ["intentId", "repeatOf", "fresh"];
const reservedToolPrefix = "ownmcp_";

const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u));
const ToolName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u));
const RecipeId = Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u));
const HeaderName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u));
const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const RoleName = Schema.Literals(["operation", "lookup", "read", "list", "detail", "live", "token", "write"]);
export type RoleName = typeof RoleName.Type;

const InputValue = Schema.Struct({ from: Schema.Literal("input"), field: Schema.String });
const RoleValue = Schema.Struct({ from: Schema.Literal("role"), role: RoleName, field: Schema.String });
const BindingValue = Schema.Struct({ from: Schema.Literal("binding"), value: Schema.Literal("subject") });

const Slot = Schema.Union([InputValue, Schema.Struct({ from: Schema.Literal("auth"), value: Name }), RoleValue, BindingValue]).pipe(Schema.toTaggedUnion("from"));

export const Operand = Schema.Union([InputValue, RoleValue, BindingValue, Schema.Struct({ from: Schema.Literal("const"), value: Schema.Json })]).pipe(Schema.toTaggedUnion("from"));
export type Operand = typeof Operand.Type;

export const HttpStatus = Schema.Union([Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })), Schema.Literal(999)]);

export const WriteOutcome = Schema.Literals(["committed", "unknown", "zeroEffect"]);
export type WriteOutcome = typeof WriteOutcome.Type;

const Predicate = Schema.Struct({
  status: Schema.Union([HttpStatus, Schema.NonEmptyArray(HttpStatus)]),
  equal: Schema.optionalKey(Schema.Record(Schema.String, Operand)),
  outcome: WriteOutcome.annotate({
    description:
      "zeroEffect states that the site never applied a write for this token. Chrome can send a write twice, so the reply to a used token must match no zeroEffect outcome. A reply with status 401 or with the mismatch status of the condition is always unknown, because the sign-in can change between the two requests. The two limits are a site that answers the second request with a rate limit before it checks the token, and a site that reports a sign-out with another status than 401.",
  }),
});
export type Predicate = typeof Predicate.Type;

const Evidence = Schema.Struct({
  scope: Schema.Literals(["account", "thread"]),
  filter: Schema.Array(Schema.String),
  order: Schema.NonEmptyString,
  epoch: Schema.optionalKey(Schema.String),
  identity: Schema.String,
  covered: Schema.Array(Schema.String),
  end: Schema.String,
});
export type Evidence = typeof Evidence.Type;

const RequestBody = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("json"), value: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("form"), fields: Schema.Record(Schema.String, Schema.String) }),
]).pipe(Schema.toTaggedUnion("kind"));

const QueryEntry = Schema.Union([Schema.Struct({ name: Schema.NonEmptyString, value: Schema.String }), Schema.Struct({ name: Schema.NonEmptyString, tuple: Schema.Record(Name, Schema.String) })]);

const Request = Schema.Struct({
  query: Schema.optionalKey(Schema.Array(QueryEntry)),
  headers: Schema.optionalKey(Schema.Record(HeaderName, Schema.String)),
  body: Schema.optionalKey(RequestBody),
  slots: Schema.optionalKey(Schema.Record(Name, Slot)),
});

export const Paging = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("cursor"), next: Schema.String, slot: Name }),
  Schema.Struct({ kind: Schema.Literal("offsetCount"), offset: Name, count: Name, size: Positive }),
  Schema.Struct({ kind: Schema.Literal("pageNumber"), page: Name, first: Schema.Literals([0, 1]) }),
  Schema.Struct({ kind: Schema.Literal("nextLink"), next: Schema.String, values: Schema.NonEmptyArray(Schema.NonEmptyString) }),
]).pipe(Schema.toTaggedUnion("kind"));
export type Paging = typeof Paging.Type;

type ListProjection = {
  readonly each: string;
  readonly fields: { readonly [name: string]: string | ListProjection };
};
const ListProjection: Schema.Codec<ListProjection> = Schema.Struct({
  each: Schema.String,
  fields: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.suspend((): Schema.Codec<ListProjection> => ListProjection)])),
}).annotate({ identifier: "ListProjection" });
const isListProjection = Schema.is(ListProjection);

export const Operation = Schema.Struct({
  origin: Schema.String,
  method: Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: Schema.String,
  input: Schema.Json,
  request: Schema.optionalKey(Request),
  paging: Schema.optionalKey(Paging),
  projection: Schema.Union([Schema.String, ListProjection, Schema.Record(Schema.String, Schema.Union([Schema.String, ListProjection]))]),
  output: Schema.Struct({ schema: Schema.Json, entity: Schema.optionalKey(Name) }),
  effect: Schema.Literals(["read", "write"]),
  class: Name,
  weight: Positive,
  route: Name,
  batchElement: Schema.optionalKey(Schema.Boolean),
  cache: Schema.optionalKey(Schema.Struct({ maxAge: Count })),
  invalidates: Schema.optionalKey(Schema.Array(Schema.Struct({ entity: Name, key: Schema.String }))),
  subject: Schema.optionalKey(Schema.String),
  outcomes: Schema.optionalKey(Schema.NonEmptyArray(Predicate)),
  condition: Schema.optionalKey(Schema.Struct({ provider: Schema.NonEmptyString, mismatch: HttpStatus })),
  evidence: Schema.optionalKey(Evidence),
  rows: Schema.optionalKey(Schema.Array(Schema.Struct({ pointer: Schema.String, entity: Name }))),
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

const Tool = Schema.Struct({
  description: Schema.NonEmptyString,
  group: Schema.optionalKey(Schema.NonEmptyString),
  task: Task,
  inputDependent: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  aliases: Schema.optionalKey(Schema.Record(Name, Schema.String)),
});
export type Tool = typeof Tool.Type;

export const resultOperationOf = (task: Task) => (task.kind === "single" ? task.operation : task.kind === "lookupThenRead" ? task.read : undefined);

const Entity = Schema.Struct({
  label: Schema.optionalKey(Schema.NonEmptyString),
  schema: Schema.Json,
  key: Schema.String,
  class: Schema.Literals(["cache", "log"]),
  maxAge: Count,
  core: Schema.optionalKey(CoreType),
  legacy: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(Schema.Struct({ at: Schema.String, outgoing: Schema.NonEmptyString, incoming: Schema.NonEmptyString })),
  author: Schema.optionalKey(Schema.String),
  authorName: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type Entity = typeof Entity.Type;

const Derived = Schema.Record(Name, Schema.Struct({ cookie: Schema.NonEmptyString, transform: Schema.Literals(["raw", "unquote"]) }));
export type Derived = typeof Derived.Type;

const LocationMarker = Schema.Struct({ location: Schema.String });
const CheckpointMarker = Schema.Union([Schema.Struct({ text: Schema.NonEmptyString }), Schema.Struct({ selector: Schema.String }), LocationMarker]);
export type CheckpointMarker = typeof CheckpointMarker.Type;

const authFields = <Error extends Schema.Top>(error: Error) => ({
  probe: Name,
  derived: Schema.optionalKey(Derived),
  origins: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ probe: Name, derived: Schema.optionalKey(Derived) }))),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ status: HttpStatus, error }))),
  checkpoint: Schema.optionalKey(Schema.NonEmptyArray(CheckpointMarker)),
});

const Auth = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("browserSession"),
    ...authFields(Schema.Literals(["SignedOut", "RateLimited", "Cooldown", "UpstreamChanged", "RequestDenied"])),
    signedOut: Schema.optionalKey(Schema.NonEmptyArray(LocationMarker)),
  }),
  Schema.Struct({ kind: Schema.Literal("anonymous"), ...authFields(Schema.Literals(["RateLimited", "Cooldown", "UpstreamChanged", "RequestDenied"])) }),
]).pipe(Schema.toTaggedUnion("kind"));

const Limits = Schema.Struct({
  classes: Schema.Record(Name, Schema.Struct({ label: Schema.optionalKey(Schema.NonEmptyString), window: Period, recommended: Positive, maximum: Positive })),
  routes: Schema.Record(Name, Schema.Struct({ label: Schema.optionalKey(Schema.NonEmptyString), perMinute: Positive })),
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

export interface AuthOrigin {
  readonly probe: string;
  readonly derived: Derived;
}

export interface CompiledRecipe {
  readonly document: RecipeDocument;
  readonly operations: ReadonlyMap<string, CompiledOperation>;
  readonly origins: ReadonlyMap<string, AuthOrigin>;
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

const isFound = <A>(result: Result.Result<A, unknown>) => Result.getOrUndefined(result);

export const translateInput = (tool: Tool, input: Json): Result.Result<Json, "InputInvalid"> => {
  if (!isObject(input)) return Result.succeed(input);
  const aliases = tool.aliases ?? {};
  const names = Object.keys(input).map((name) => own(aliases, name) ?? name);
  if (new Set(names).size !== names.length) return Result.fail("InputInvalid");
  return Result.succeed(Object.fromEntries(Object.entries(input).map(([name, value]) => [own(aliases, name) ?? name, value])));
};

export interface Authorship {
  readonly direction: "outgoing" | "incoming" | null;
  readonly author: string | null;
  readonly name: string | null;
  readonly isSelf: boolean | null;
}

export const authorshipOf = (entity: Entity, row: Json, subject: string | undefined): Authorship => {
  const body = bodyOf(row);
  const valueAt = (fragment: string | undefined) => {
    const selector = fragment === undefined ? undefined : isFound(compileSelector(fragment));
    return selector === undefined ? undefined : isFound(select(body, selector));
  };
  const reported = valueAt(entity.direction?.at);
  const direction = reported === undefined ? null : reported === entity.direction?.outgoing ? "outgoing" : reported === entity.direction?.incoming ? "incoming" : null;
  const id = valueAt(entity.author);
  const author = typeof id === "string" ? id : direction === "outgoing" ? (subject ?? null) : null;
  const name = typeof id === "string" ? valueAt(entity.authorName) : undefined;
  const isSelf = direction === "outgoing" || (subject !== undefined && id === subject) ? true : direction === "incoming" ? false : null;
  return { direction, author, name: typeof name === "string" ? name : null, isSelf };
};

export const statusErrorOf = ({ auth }: RecipeDocument, status: number) => {
  const mapped = (auth.errors ?? []).find((entry) => entry.status === status)?.error;
  if (status === 429 || mapped === "RateLimited") return "Cooldown";
  return status === 999 && mapped !== "Cooldown" ? "RequestDenied" : mapped;
};

export const signInMayHaveChanged = ({ condition }: Operation, status: number) => status === 401 || status === condition?.mismatch;

export const signedOutMarkersOf = ({ auth }: RecipeDocument) => (auth.kind === "browserSession" ? (auth.signedOut ?? []) : []);

export const addressErrorOf = (document: RecipeDocument, { pathname }: URL) => {
  const reaches = (markers: ReadonlyArray<CheckpointMarker>) => markers.some((marker) => "location" in marker && pathname.startsWith(marker.location));
  if (reaches(document.auth.checkpoint ?? [])) return "AccountCheckpoint";
  return reaches(signedOutMarkersOf(document)) ? "SignedOut" : undefined;
};

export const redirectErrorOf = (document: RecipeDocument, sent: string, { headers = {}, redirect }: { readonly headers?: Readonly<Record<string, string>>; readonly redirect?: string }) => {
  const location = redirect ?? Object.entries(headers).find(([name]) => name.toLowerCase() === "location")?.[1];
  const target = location === undefined ? null : URL.parse(location, sent);
  return target === null || target.origin !== new URL(sent).origin ? undefined : addressErrorOf(document, target);
};

export const normalizeOrigin = (origin: string): string | undefined => {
  if (!URL.canParse(origin)) return undefined;
  const url = new URL(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const scheme = url.protocol === "https:" || (url.protocol === "http:" && loopback);
  return scheme && url.username === "" && url.password === "" && url.pathname === "/" && !/[?#]/u.test(origin) ? url.origin : undefined;
};

const queryPartsOf = (request: Operation["request"]): ReadonlyArray<Json> => (request?.query ?? []).map((entry) => ("tuple" in entry ? { ...entry, tuple: Object.entries(entry.tuple) } : entry));

const requestPartsOf = ({ origin, method, path, request }: Operation) => ({
  origin: normalizeOrigin(origin) ?? origin,
  method,
  path,
  query: queryPartsOf(request),
  headers: Object.fromEntries(Object.entries(request?.headers ?? {}).map(([header, value]) => [header.toLowerCase(), value])),
  body: request?.body === undefined ? null : JSON.stringify(request.body.kind === "form" ? ["form", Object.entries(request.body.fields)] : ["json", request.body.value]),
  slots: request?.slots ?? {},
});

export const probePartsOf = ({ document, origins }: CompiledRecipe, origin: string) => {
  const declared = origins.get(origin);
  const probe = declared === undefined ? undefined : own(document.operations, declared.probe);
  if (declared === undefined || probe === undefined) return undefined;
  const derived = Object.values(probe.request?.slots ?? {}).flatMap((slot) => {
    const value = slot.from === "auth" ? own(declared.derived, slot.value) : undefined;
    return slot.from !== "auth" || value === undefined ? [] : [[slot.value, { cookie: value.cookie, transform: value.transform }] as const];
  });
  return { ...requestPartsOf(probe), derived: Object.fromEntries(derived), subject: probe.subject ?? null };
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
const typesOf = (schema: Json): ReadonlyArray<Json> => {
  const type = isObject(schema) ? schema["type"] : undefined;
  return Array.isArray(type) ? type : type === undefined ? [] : [type];
};
const own = <V>(record: { readonly [name: string]: V }, name: string): V | undefined => (Object.hasOwn(record, name) ? record[name] : undefined);
const definitionsOf = (schema: Json): JsonObject => (isObject(schema) && isObject(schema["$defs"]) ? schema["$defs"] : {});
const annotationNames = new Set(["title", "description", "examples", "default"]);
const unordered = new Set(["required", "enum"]);
const referenceTarget = (reference: string) => JsonPointer.unescapeToken(reference.slice("#/$defs/".length));

export const contracts = () => {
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
const canonicalIndex = /^(?:0|[1-9]\d*)$/u;

const schemaAt = (schema: Json, path: ReadonlyArray<string>, definitions: JsonObject): Json | undefined =>
  resolved(
    path.reduce<Json | undefined>((node, token) => {
      const current = resolved(node, definitions);
      if (!isObject(current)) return undefined;
      return current["type"] === "array" ? (canonicalIndex.test(token) ? current["items"] : undefined) : own(propertiesOf(current), token);
    }, schema),
    definitions,
  );

const followed = (place: Path, schema: Json | undefined, definitions: JsonObject): readonly [Path, Json | undefined] => {
  const reference = isObject(schema) ? schema["$ref"] : undefined;
  if (typeof reference !== "string") return [place, schema];
  const name = referenceTarget(reference);
  return followed(["$defs", name], own(definitions, name), definitions);
};

const declarationAt = (schema: Json, path: ReadonlyArray<string>, definitions: JsonObject, start: Path = []): { readonly place: Path; readonly field: Json | undefined } | undefined => {
  let place = start;
  let field: Json | undefined = schema;
  for (const token of path) {
    const [owner, current] = followed(place, field, definitions);
    const type = isObject(current) ? current["type"] : undefined;
    if (type === "array" && canonicalIndex.test(token)) [place, field] = [[...owner, "items"], isObject(current) ? current["items"] : undefined];
    else if (type === "object") [place, field] = [[...owner, "properties", token], own(propertiesOf(current), token)];
    else return { place, field: undefined };
    if (field === undefined) return undefined;
  }
  return { place, field };
};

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
  const anonymous = document.auth.kind === "anonymous";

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

  const viewAt = <A>(path: Path, check: () => A): A | undefined => {
    try {
      return check();
    } catch (error) {
      if (!(error instanceof ViewRejected)) throw error;
      refuse(path, error.message);
      return undefined;
    }
  };

  const contractOf = contracts();
  const addressing = new Map<string, ReadonlySet<string>>();
  const readings = new Map<string, Map<string, { readonly path: ReadonlyArray<string>; readonly places: Path[] }>>();
  const deliveries = new Map<string, Map<string, { readonly at: Path; readonly place: Path; readonly record: Located }>>();
  const reads = (name: string, place: Path, { fragment, path }: Selector) => {
    const fields = readings.get(name) ?? new Map<string, { readonly path: ReadonlyArray<string>; readonly places: Path[] }>();
    const reading = fields.get(fragment) ?? { path, places: [] };
    reading.places.push(place);
    readings.set(name, fields.set(fragment, reading));
  };
  const entityField = (path: Path, name: string, entity: Entity, fragment: string) => {
    const selector = selectorAt(path, fragment);
    const field = selector === undefined ? undefined : schemaAt(entity.schema, selector.path, definitionsOf(entity.schema));
    if (selector !== undefined && field === undefined) refuse(path, `the entity schema declares no field at ${fragment}`);
    if (selector !== undefined && field !== undefined) reads(name, path, selector);
    return field;
  };

  const entityKeys = new Map<string, number>();
  for (const [name, entity] of Object.entries(entities)) {
    const at = (...rest: Path): Path => ["entities", name, ...rest];
    const imported = authorSchema(at("schema"), "value", entity.schema);
    const fields = propertiesOf(entity.schema);
    const keySchema = own(fields, entity.key);
    if (keySchema === undefined || !requiredOf(entity.schema).includes(entity.key)) refuse(at("key"), `the key ${entity.key} is a required field of the entity schema`);
    else if (imported !== undefined) entityKeys.set(name, contractOf(keySchema, definitionsOf(entity.schema)));
    if (entity.legacy !== undefined && (entity.legacy === entity.key || !Object.hasOwn(fields, entity.legacy))) refuse(at("legacy"), `the legacy key ${entity.legacy} is a field of the entity schema apart from its key`);
    else if (entity.legacy !== undefined) reads(name, at("legacy"), { fragment: JsonPointer.formatUriFragment([entity.legacy]), path: [entity.legacy] });
    if (entity.direction !== undefined) entityField(at("direction", "at"), name, entity, entity.direction.at);
    if (entity.direction !== undefined && entity.direction.outgoing === entity.direction.incoming) refuse(at("direction"), "the outgoing and incoming values differ");
    if (entity.author !== undefined) entityField(at("author"), name, entity, entity.author);
    if (entity.authorName !== undefined) entityField(at("authorName"), name, entity, entity.authorName);
    for (const [position, fragment] of (entity.text ?? []).entries()) {
      const field = entityField(at("text", String(position)), name, entity, fragment);
      if (field !== undefined && !typesOf(field).includes("string")) refuse(at("text", String(position)), `the entity schema declares no string field at ${fragment}`);
    }
    if (entity.core !== undefined) {
      const gaps = imported === undefined ? [] : coreGaps(entity.schema, entity.core);
      for (const { path, reason } of gaps) refuse(at("core"), `the schema differs from ${coreVersion} ${entity.core} at ${pointerOf(path)}: ${reason}`);
      continue;
    }
    for (const core of resemblingCoreTypes(Object.keys(fields))) {
      hints.push({ declaration: `entities.${name}`, pointer: pointerOf(at()), core, text: `The entity resembles ${coreVersion} ${core}. Map it with "core": "${core}" to share the type.` });
    }
  }

  const probeOrigin = normalizeOrigin(own(document.operations, document.auth.probe)?.origin ?? "");
  const origins = new Map<string, AuthOrigin>(probeOrigin === undefined ? [] : [[probeOrigin, { probe: document.auth.probe, derived }]]);
  for (const [key, declared] of Object.entries(document.auth.origins ?? {})) {
    const at: Path = ["auth", "origins", key];
    const origin = normalizeOrigin(key);
    const probe = own(document.operations, declared.probe);
    if (origin === undefined) refuse(at, "the origin is an https origin, or an http origin on a loopback host, with no path, query or credentials");
    else if (origins.has(origin)) refuse(at, `auth declares the origin ${origin} twice`);
    else origins.set(origin, { probe: declared.probe, derived: declared.derived ?? {} });
    if (probe === undefined) refuse([...at, "probe"], `operations declares no ${declared.probe}`);
    else if (probe.effect !== "read") refuse([...at, "probe"], "the probe is a read");
    else if (origin !== undefined && normalizeOrigin(probe.origin) !== origin) refuse([...at, "probe"], `the probe of ${origin} is an operation on that origin`);
  }
  const probes = new Set([...origins.values()].map(({ probe }) => probe));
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
    for (const name of reservedInputNames) if (Object.hasOwn(inputFields, name)) refuse(at("input", "properties", name), `${name} is a call control that the engine reserves`);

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
    (operation.request?.query ?? []).forEach((entry, index) => {
      if ("value" in entry) place(at("request", "query", index, "value"), entry.value, false, true);
      else for (const [name, template] of Object.entries(entry.tuple)) place(at("request", "query", index, "tuple", name), template, false, true);
    });
    for (const [name, template] of Object.entries(operation.request?.headers ?? {})) place(at("request", "headers", name), template, true);
    for (const { name, reason } of caseRepeats(operation.request?.headers)) refuse(at("request", "headers", name), reason);
    const body = operation.request?.body;
    if (body?.kind === "json") placeJson(at("request", "body", "value"), body.value);
    if (body?.kind === "form") for (const [name, template] of Object.entries(body.fields)) place(at("request", "body", "fields", name), template, false);
    for (const [name, slot] of Object.entries(slots)) {
      if (!placed.has(name)) refuse(at("request", "slots", name), `the slot ${name} stands in no template`);
      if (slot.from === "input" && !Object.hasOwn(inputFields, slot.field)) refuse(at("request", "slots", name, "field"), `the input declares no field ${slot.field}`);
      if (slot.from === "auth") {
        const declaring = [...origins].filter(([, declared]) => Object.hasOwn(declared.derived, slot.value)).map(([declared]) => declared);
        if (declaring.length === 0) refuse(at("request", "slots", name, "value"), `auth declares no derived value ${slot.value}`);
        else if (origin !== undefined && !declaring.includes(origin)) refuse(at("request", "slots", name), `the slot ${name} carries a cookie value and goes only to ${declaring.join(", ")}, the origins that declare it`);
      }
      if (slot.from === "binding" && anonymous) refuse(at("request", "slots", name), "an anonymous recipe sends no binding subject");
      else if (slot.from === "binding" && probes.has(id)) refuse(at("request", "slots", name), "the probe sends no binding value, so the same request serves a bound and an unbound probe");
    }
    for (const name of paged) if (!placed.has(name)) refuse(at("paging"), `the paging slot ${name} stands in no template`);
    if (operation.paging?.kind === "cursor" || operation.paging?.kind === "nextLink") selectorAt(at("paging", "next"), operation.paging.next);
    if (operation.paging?.kind === "nextLink") {
      operation.paging.values.forEach((value, index, values) => {
        if (values.indexOf(value) !== index) refuse(at("paging", "values", index), `the paging value ${value} repeats an earlier name`);
        if ((operation.request?.query ?? []).some(({ name }) => name === value)) refuse(at("paging", "values", index), `the paging value ${value} is not a fixed query argument`);
      });
    }
    if (anonymous && operation.subject !== undefined) refuse(at("subject"), "an anonymous recipe declares no subject");
    else if (operation.subject !== undefined) selectorAt(at("subject"), operation.subject);
    else if (!anonymous && probes.has(id)) refuse(at("subject"), "the probe declares the subject of its reply");
    if (anonymous && operation.effect === "write") refuse(at("effect"), "every operation of an anonymous recipe is a read");

    const projection = ((): Projection | undefined => {
      const definitions = definitionsOf(operation.output.schema);
      const fieldsAt = (path: Path, sources: ListProjection["fields"], schema: Json | undefined): ReadonlyArray<Field> => {
        const record = resolved(schema, definitions);
        const [declared, required] = [propertiesOf(record), requiredOf(record)];
        const fields = Object.entries(sources).flatMap(([name, source]): ReadonlyArray<Field> => {
          const place = [...path, name];
          if (!Object.hasOwn(declared, name)) refuse(place, `the output schema declares no field ${name}`);
          const value = typeof source === "string" ? { selector: selectorAt(place, source) } : listAt(place, source, own(declared, name));
          return value?.selector === undefined ? [] : [{ ...value, selector: value.selector, name, required: required.includes(name) }];
        });
        for (const name of required) if (!Object.hasOwn(sources, name)) refuse(path, `the projection selects no value for the required field ${name}`);
        return fields;
      };
      const listAt = (path: Path, { each, fields }: ListProjection, schema: Json | undefined) => {
        const list = resolved(schema, definitions);
        if (isObject(list) && typesOf(list).includes("array")) return { selector: selectorAt([...path, "each"], each), each: fieldsAt([...path, "fields"], fields, list["items"]) };
        if (list !== undefined) refuse(path, "the output schema declares no array for this list");
        return undefined;
      };
      const { projection: declaration, output: { schema } } = operation;
      if (typeof declaration === "string") {
        const selector = selectorAt(at("projection"), declaration);
        return selector && { _tag: "whole", selector };
      }
      if (!isListProjection(declaration)) return { _tag: "fields", fields: fieldsAt(at("projection"), declaration, schema) };
      const list = listAt(at("projection"), declaration, schema);
      return list?.selector && { _tag: "each", selector: list.selector, each: list.each };
    })();

    const limit = own(document.limits.classes, operation.class);
    if (limit === undefined) refuse(at("class"), `limits declares no action class ${operation.class}`);
    else if (operation.weight > limit.maximum) refuse(at("weight"), `the weight exceeds the maximum ${limit.maximum} of the class ${operation.class}`);
    if (!Object.hasOwn(document.limits.routes, operation.route)) refuse(at("route"), `limits declares no route ${operation.route}`);
    const entity = operation.output.entity;
    if (entity !== undefined && !Object.hasOwn(entities, entity)) refuse(at("output", "entity"), `entities declares no ${entity}`);
    const keyed = (name: string, record: Json | undefined, definitions: JsonObject) => {
      const entityKey = entityKeys.get(name);
      const key = own(entities, name)?.key ?? "";
      const declared = own(propertiesOf(record), key);
      return entityKey === undefined || (declared !== undefined && requiredOf(record).includes(key) && contractOf(declared, definitions) === entityKey);
    };
    const delivers = (name: string, row: ReadonlyArray<string>) => {
      const definitions = definitionsOf(operation.output.schema);
      const found = output === undefined ? undefined : declarationAt(operation.output.schema, row, definitions);
      if (found === undefined) return;
      const [place, schema] = followed(found.place, found.field, definitions);
      const records = deliveries.get(name) ?? new Map<string, { readonly at: Path; readonly place: Path; readonly record: Located }>();
      deliveries.set(name, records.set(pointerOf([id, ...place]), { at: at("output", "schema"), place, record: { schema: schema ?? false, definitions } }));
    };
    if (entity !== undefined && output !== undefined) {
      const schema = operation.output.schema;
      const definitions = definitionsOf(schema);
      delivers(entity, isObject(schema) && schema["type"] === "array" ? ["0"] : []);
      if (!keyed(entity, resolved(isObject(schema) && schema["type"] === "array" ? schema["items"] : schema, definitions), definitions)) {
        refuse(at("output", "schema"), `the output of the entity ${entity} declares its key ${own(entities, entity)?.key ?? ""} as a required field with the key schema of the entity`);
      }
    }
    if (operation.effect === "write" && operation.cache !== undefined) refuse(at("cache"), "a write is never cached");
    if (operation.effect === "read" && operation.invalidates !== undefined) refuse(at("invalidates"), "a read invalidates nothing");
    (operation.invalidates ?? []).forEach((target, index) => {
      if (!Object.hasOwn(entities, target.entity)) refuse(at("invalidates", index, "entity"), `entities declares no ${target.entity}`);
      if (!Object.hasOwn(inputFields, target.key)) refuse(at("invalidates", index, "key"), `the input declares no field ${target.key}`);
    });
    if (operation.effect === "read" && operation.outcomes !== undefined) refuse(at("outcomes"), "a read declares no write outcomes");
    const statusesOf = (status: number | ReadonlyArray<number>) => [...new Set(typeof status === "number" ? [status] : status)].toSorted((left, right) => left - right);
    const { condition } = operation;
    if (condition !== undefined && anonymous) refuse(at("condition"), "an anonymous recipe declares no condition");
    else if (condition !== undefined && probes.has(id)) refuse(at("condition"), "the probe declares no condition");
    else if (condition !== undefined && operation.effect === "read") refuse(at("condition"), "a read declares no condition");
    else if (condition !== undefined && !Object.values(slots).some((slot) => slot.from === "binding")) refuse(at("condition"), "the request of a conditioned write carries the binding subject in a slot");
    if (condition !== undefined && (operation.outcomes ?? []).some(({ status, outcome }) => outcome === "committed" && statusesOf(status).includes(condition.mismatch))) {
      refuse(at("condition", "mismatch"), `the mismatch status ${condition.mismatch} is a committed status of the operation`);
    }
    (operation.outcomes ?? []).forEach((predicate, index, predicates) => {
      const statuses = statusesOf(predicate.status);
      const twin = predicates.slice(0, index).find((earlier) => earlier.outcome !== predicate.outcome && sameJson(statusesOf(earlier.status), statuses) && sameJson(earlier.equal ?? {}, predicate.equal ?? {}));
      if (twin !== undefined) refuse(at("outcomes", index), `the predicate repeats the status and comparisons of an earlier ${twin.outcome} predicate with another outcome`);
      if (predicate.outcome === "committed" && statuses.some((status) => status < 200 || status > 299)) refuse(at("outcomes", index, "status"), "a committed outcome has a 2xx status");
      const comparisons = Object.entries(predicate.equal ?? {});
      for (const [pointer, operand] of comparisons) {
        selectorAt(at("outcomes", index, "equal", pointer), pointer);
        if (operand.from === "binding" && anonymous) refuse(at("outcomes", index, "equal", pointer), "an anonymous recipe compares no reply value with the binding subject");
        if (operand.from === "input" && !Object.hasOwn(inputFields, operand.field)) refuse(at("outcomes", index, "equal", pointer, "field"), `the input declares no field ${operand.field}`);
      }
      if (predicate.outcome !== "unknown" && comparisons.every(([, operand]) => operand.from === "const")) {
        refuse(at("outcomes", index, "equal"), `a ${predicate.outcome} outcome compares the reply with the binding subject, the input or a role output`);
      }
    });
    const evidence = operation.evidence;
    if (evidence !== undefined) {
      const schema = operation.output.schema;
      const row = isObject(schema) && schema["type"] === "array" ? resolved(schema["items"], definitionsOf(schema)) : undefined;
      if (operation.paging === undefined) refuse(at("evidence"), "read evidence belongs to a paged list");
      if (operation.output.entity === undefined) refuse(at("output"), "a list with read evidence names the entity of its rows");
      if (!isObject(row)) refuse(at("evidence"), "a list with read evidence returns an array of rows");
      else {
        if (!Object.hasOwn(propertiesOf(row), evidence.identity) || !requiredOf(row).includes(evidence.identity)) refuse(at("evidence", "identity"), `the identity ${evidence.identity} is a required field of each row`);
        evidence.covered.forEach((field, index) => {
          if (!Object.hasOwn(propertiesOf(row), field)) refuse(at("evidence", "covered", index), `the rows declare no field ${field}`);
        });
      }
      evidence.filter.forEach((field, index) => {
        if (!Object.hasOwn(inputFields, field)) refuse(at("evidence", "filter", index), `the input declares no field ${field}`);
      });
      if (evidence.scope === "thread" && evidence.filter.length === 0) refuse(at("evidence", "filter"), "a thread scope names its thread in the filter");
      if (evidence.epoch !== undefined) selectorAt(at("evidence", "epoch"), evidence.epoch);
      selectorAt(at("evidence", "end"), evidence.end);
    }
    if (operation.paging !== undefined && operation.cache !== undefined) refuse(at("cache"), "a paged list is never cached");
    (operation.rows ?? []).forEach(({ pointer, entity: rowEntity }, index) => {
      const definitions = definitionsOf(operation.output.schema);
      const selector = selectorAt(at("rows", index, "pointer"), pointer);
      const target = selector === undefined ? undefined : schemaAt(operation.output.schema, selector.path, definitions);
      if (selector !== undefined && !(isObject(target) && target["type"] === "array")) refuse(at("rows", index, "pointer"), `the output schema declares no array at ${pointer}`);
      if (selector !== undefined && isObject(target) && target["type"] === "array") delivers(rowEntity, [...selector.path, "0"]);
      if (!Object.hasOwn(entities, rowEntity)) refuse(at("rows", index, "entity"), `entities declares no ${rowEntity}`);
      else if (isObject(target) && target["type"] === "array" && !keyed(rowEntity, resolved(target["items"], definitions), definitions)) {
        refuse(at("rows", index, "entity"), `the rows at ${pointer} declare the key ${own(entities, rowEntity)?.key ?? ""} of the entity ${rowEntity} as a required field with the key schema of the entity`);
      }
    });
    if (origin !== undefined && input !== undefined && output !== undefined && projection !== undefined) compiled.set(id, { id, origin, declaration: operation, input, output, projection });
  }

  for (const [name, limit] of Object.entries(document.limits.classes)) {
    if (limit.recommended > limit.maximum) refuse(["limits", "classes", name, "recommended"], "the recommended value exceeds the maximum");
  }

  const locationAt = (path: Path, location: string) => {
    if (/^\/[^?#]+$/u.test(location)) return location;
    refuse(path, "a location marker is a path below / with no query or fragment");
    return undefined;
  };
  const checkpoints = (document.auth.checkpoint ?? []).flatMap((marker, index) => {
    if ("selector" in marker) selectorAt(["auth", "checkpoint", index, "selector"], marker.selector);
    return "location" in marker ? (locationAt(["auth", "checkpoint", index, "location"], marker.location) ?? []) : [];
  });
  signedOutMarkersOf(document).forEach((marker, index) => {
    const path: Path = ["auth", "signedOut", index, "location"];
    const location = locationAt(path, marker.location);
    const shared = location === undefined ? undefined : checkpoints.find((checkpoint) => checkpoint.startsWith(location) || location.startsWith(checkpoint));
    if (shared !== undefined) refuse(path, `the checkpoint marker ${shared} matches some of the same paths`);
  });

  const probe = own(document.operations, document.auth.probe);
  if (probe === undefined) refuse(["auth", "probe"], `operations declares no ${document.auth.probe}`);
  else if (probe.effect !== "read") refuse(["auth", "probe"], "the probe is a read");

  const cachedReads = new Map<string, { readonly tool: string; readonly template: string }>();
  for (const [tool, { task, inputDependent = [], aliases = {} }] of Object.entries(document.tools)) {
    if (tool.startsWith(reservedToolPrefix)) refuse(["tools", tool], `${tool} starts with ${reservedToolPrefix}, which is reserved for the actions of OwnMCP itself`);
    const roles = rolesOf(task);
    const fields = new Set(roles.flatMap(([, id]) => Object.keys(propertiesOf(own(document.operations, id)?.input))));
    for (const [alias, field] of Object.entries(aliases)) {
      const at: Path = ["tools", tool, "aliases", alias];
      if (reservedInputNames.includes(alias)) refuse(at, `${alias} is a call control that the engine reserves`);
      else if (fields.has(alias)) refuse(at, `the alias ${alias} is already an input field of the task`);
      if (!fields.has(field)) refuse(at, `no role of the task declares the input field ${field}`);
    }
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
      const references = [
        ...Object.entries(operation.request?.slots ?? {}).map(([name, slot]) => [`the slot ${name}`, slot] as const),
        ...(operation.outcomes ?? []).flatMap(({ equal = {} }) => Object.entries(equal).map(([pointer, operand]) => [`the comparison at ${pointer}`, operand] as const)),
      ];
      for (const [name, reference] of references) {
        if (reference.from !== "role") continue;
        const source = roles.slice(0, position).find(([earlier]) => earlier === reference.role);
        const sourceOperation = source && own(document.operations, source[1]);
        if (sourceOperation === undefined) refuse(at, `${name} of ${id} reads the role ${reference.role}, which does not precede ${role}`);
        else if (!Object.hasOwn(outputFieldsOf(sourceOperation, reference.role, task), reference.field)) refuse(at, `${name} of ${id} reads ${reference.field}, which the role ${reference.role} does not return`);
      }
      if (!compiled.has(id)) return;
      for (const [field, fieldSchema] of Object.entries(propertiesOf(operation.input))) inputs.set(field, [...(inputs.get(field) ?? []), { at, schema: fieldSchema, definitions: definitionsOf(operation.input) }]);
    });
    roles.forEach(([role, id]) => {
      const operation = own(document.operations, id);
      if (operation === undefined) return;
      const at: Path = ["tools", tool, "task", role];
      const entity = operation.output.entity === undefined ? undefined : own(entities, operation.output.entity);
      if (task.kind !== "single") {
        const refusedElsewhere = role === "live" || operation.effect === "write" || operation.paging !== undefined;
        if (!refusedElsewhere && (operation.cache?.maxAge ?? 0) > 0) refuse(at, `${id} declares a cache, and the mirror answers only the operation of a single tool`);
        return;
      }
      if ((operation.cache?.maxAge ?? entity?.maxAge ?? 0) === 0) return;
      const fields = Object.values(operation.request?.slots ?? {}).flatMap((slot) => (slot.from === "input" ? [slot.field] : []));
      const name = operation.output.entity;
      if (entity === undefined || name === undefined || !fields.includes(entity.key)) return refuse(at, `${id} is cached, so a request slot takes the key of its entity from the input`);
      if (fields.some((field) => field !== entity.key)) return refuse(at, `${id} is cached, so its request takes no input field but the key ${entity.key}`);
      const template = canonicalJson(requestPartsOf(operation));
      const earlier = cachedReads.get(name);
      if (earlier === undefined) cachedReads.set(name, { tool, template });
      else if (earlier.template !== template) refuse(at, `the cached tools ${earlier.tool} and ${tool} read the entity ${name} with different requests, so one stored answer of ${name} would serve both`);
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
    const entity = own(entities, name);
    if (entity === undefined) refuse(["views", name], `entities declares no ${name}`);
    const bindings = Object.entries(view.bindings ?? {});
    const template = viewAt(["views", name, "html"], () => compileTemplate(view.html));
    viewAt(["views", name, "css"], () => checkStyleSheet(view.css ?? ""));
    for (const field of new Set(template?.fields)) if (!bindings.some(([binding]) => binding === field)) refuse(["views", name, "html"], `bindings declares no ${field} for {{ ${field} }}`);
    for (const [binding, fragment] of bindings) {
      const place = ["views", name, "bindings", binding];
      if (entity === undefined) selectorAt(place, fragment);
      else entityField(place, name, entity, fragment);
      if (template !== undefined && !template.fields.includes(binding)) refuse(place, `the template holds no {{ ${binding} }}`);
    }
  }

  for (const [name, fields] of readings) {
    const entity = own(entities, name);
    const delivered = [...(deliveries.get(name)?.values() ?? [])];
    if (entity === undefined || !entityKeys.has(name) || delivered.length === 0) continue;
    const definitions = definitionsOf(entity.schema);
    const differing = new Set<string>();
    const decided = new Map<string, boolean>();
    for (const [fragment, { path, places }] of fields) {
      const read: Located = { schema: schemaAt(entity.schema, path, definitions) ?? false, definitions };
      const expected = contractOf(read.schema, definitions);
      const fitting = (given: Located) => {
        const contract = contractOf(given.schema, given.definitions);
        const pair = `${contract} ${expected}`;
        const fits = contract === expected || (decided.get(pair) ?? within(given, read, false).length === 0);
        decided.set(pair, fits);
        return fits;
      };
      const declared = new Map<string, { readonly place: Path; readonly fits: boolean }>();
      for (const { at, place: start, record } of delivered) {
        const found = declarationAt(record.schema, path, record.definitions, start);
        if (found === undefined) continue;
        const place = [...at, ...found.place];
        declared.set(pointerOf(place), { place, fits: found.field !== undefined && fitting({ schema: found.field, definitions: record.definitions }) });
      }
      if (declared.size === 0) for (const place of places) refuse(place, `no operation that returns the entity ${name} declares a field at ${fragment}`);
      for (const [pointer, { place, fits }] of declared) {
        if (fits || differing.has(pointer)) continue;
        differing.add(pointer);
        refuse(place, `the field does not fit the schema of the entity ${name} at ${fragment}`);
      }
    }
  }

  const [first, ...rest] = refusals;
  return first === undefined ? Result.succeed({ document, operations: compiled, origins, hints }) : Result.fail([first, ...rest]);
};

const decodeDocument = Schema.decodeUnknownResult(RecipeDocument);

export const recipeSizeLimit = 1_000_000;

export const validateRecipe = (bytes: Uint8Array): Result.Result<CompiledRecipe, Refusals> => {
  if (bytes.byteLength > recipeSizeLimit) return Result.fail([refusalAt([], `the recipe has ${bytes.byteLength} bytes, above the limit of ${recipeSizeLimit} bytes`)]);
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
