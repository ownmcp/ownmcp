import { controlProperties } from "@ownmcp/contracts/controls";
import type { Allowance, makeDispatcher, ReadBinding, WriteBinding } from "@ownmcp/core/dispatcher";
import { type Role, type SessionReply, type SessionRequest, UpstreamChanged } from "@ownmcp/core/executor";
import type { Effect as GrantEffect } from "@ownmcp/core/grant";
import type { EntityRef, MirrorRule } from "@ownmcp/core/mirror-answers";
import type { JsonObject, ToolDefinition } from "@ownmcp/core/tool";
import { type CompiledOperation, type CompiledRecipe, type RoleName, rolesOf, type Task } from "@ownmcp/format/document";
import { importAuthorSchema } from "@ownmcp/format/profile";
import { buildRequest } from "@ownmcp/format/request";
import { evaluate } from "@ownmcp/format/selector";
import type { Json } from "@ownmcp/format/source";
import { Effect, Result, type Schema } from "effect";

export type RecipeTool = {
  readonly definition: ToolDefinition;
  readonly effect: GrantEffect;
  readonly task: Task;
  readonly bindingFor: (account: string) => ReadBinding | WriteBinding;
};

type Codec = Schema.Codec<unknown, JsonObject>;

type Budget = Parameters<typeof makeDispatcher>[1];

type Roles = ReadonlyMap<RoleName, Json>;

type Fields = { readonly [name: string]: Json };

const isObject = (value: Json | undefined): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

const own = <V>(record: { readonly [name: string]: V } | undefined, name: string): V | undefined => (record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined);

const propertiesOf = (schema: Json) => (isObject(schema) && isObject(schema["properties"]) ? schema["properties"] : {});

const requiredOf = (schema: Json) => (isObject(schema) && Array.isArray(schema["required"]) ? schema["required"].filter((name): name is string => typeof name === "string") : []);

const unrouted = "about:blank";

const second = 1_000;

const windows = {
  utcDay: 86_400 * second,
  utcWeek: 7 * 86_400 * second,
} as const;

const bucket = (span: number) => (at: number) => {
  const start = Math.floor(at / span) * span;
  return { start, end: start + span };
};

export const budgetOf = (recipe: CompiledRecipe): Budget => {
  const { classes, routes, accountPerDay } = recipe.document.limits;
  const declared = Object.values(classes);
  return {
    classLimit: Math.min(...declared.map(({ recommended }) => recommended)),
    classWindow: bucket(declared.some(({ window }) => window === "utcWeek") ? windows.utcWeek : windows.utcDay),
    routeLimit: Math.min(...Object.values(routes).map(({ perMinute }) => perMinute)),
    dayLimit: accountPerDay,
    dayWindow: bucket(windows.utcDay),
  };
};

const cookieHeadersOf = (recipe: CompiledRecipe, operation: CompiledOperation) =>
  Object.fromEntries(
    Object.entries(operation.declaration.request?.headers ?? {}).flatMap(([header, template]) => {
      const slot = own(operation.declaration.request?.slots, /^\{([^{}]*)\}$/u.exec(template)?.[1] ?? "");
      const derived = slot?.from === "auth" ? own(recipe.document.auth.derived, slot.value) : undefined;
      return derived?.transform === "raw" ? [[header.toLowerCase(), derived.cookie] as const] : [];
    }),
  );

const requestOf = (recipe: CompiledRecipe, operation: CompiledOperation, account: string) => {
  const cookieHeaders = cookieHeadersOf(recipe, operation);
  return (content: Fields, roles: Roles): SessionRequest => {
    const valueOf = (name: string): Json | undefined => {
      const slot = own(operation.declaration.request?.slots, name);
      if (slot === undefined || slot.from === "auth") return undefined;
      if (slot.from === "input") return own(content, slot.field);
      const output = roles.get(slot.role);
      return isObject(output) ? own(output, slot.field) : undefined;
    };
    const built = buildRequest(operation.declaration, operation.origin, valueOf);
    const base = { account, operation: operation.id, ...(Object.keys(cookieHeaders).length === 0 ? {} : { cookieHeaders }) };
    if (Result.isFailure(built)) return { ...base, method: operation.declaration.method, url: unrouted };
    const { method, url, headers, body } = built.success;
    return { ...base, method, url, headers, ...(body?.kind === "json" ? { body: JSON.stringify(body.value) } : {}) };
  };
};

const decodeOf = (operation: CompiledOperation) => (reply: SessionReply) => {
  const projected = reply.status >= 200 && reply.status < 300 ? evaluate(operation.projection, reply.body, operation.output.codec) : Result.fail(undefined);
  return Result.isSuccess(projected) ? Effect.succeed(projected.success) : Effect.fail(new UpstreamChanged({ operation: operation.id }));
};

const contentOf = (input: Schema.Json): Fields => (isObject(input) ? input : {});

const allowanceOf = (operations: ReadonlyArray<CompiledOperation>): Allowance => ({
  invocation: operations.length,
  roles: Object.fromEntries(operations.map(({ id }) => [id, operations.filter((other) => other.id === id).length])),
});

const entityOf = (recipe: CompiledRecipe, operation: CompiledOperation) => {
  const name = operation.declaration.output.entity;
  const entity = name === undefined ? undefined : own(recipe.document.entities, name);
  return name === undefined || entity === undefined ? undefined : { name, ...entity };
};

const keyOf = (field: string) => (input: Schema.Json) => {
  const value = own(contentOf(input), field);
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
};

const mirrorOf = (recipe: CompiledRecipe, operation: CompiledOperation): MirrorRule | undefined => {
  const entity = entityOf(recipe, operation);
  const maxAge = operation.declaration.cache?.maxAge ?? entity?.maxAge ?? 0;
  const [field, ...others] = Object.keys(propertiesOf(operation.declaration.input));
  if (entity === undefined || maxAge === 0 || field === undefined || others.length > 0) return undefined;
  return { entity: entity.name, key: keyOf(field), maxAgeMs: maxAge * second };
};

const shared = (operation: CompiledOperation) => ({ operation: operation.id, origin: operation.origin, class: operation.declaration.class, route: operation.declaration.route, weight: operation.declaration.weight });

const readBindingOf = (recipe: CompiledRecipe, operation: CompiledOperation) => (account: string): ReadBinding => {
  const request = requestOf(recipe, operation, account);
  const mirror = mirrorOf(recipe, operation);
  return {
    ...shared(operation),
    allowance: allowanceOf([operation]),
    task: { kind: "single", read: { request: (input) => request(contentOf(input), new Map()), decode: decodeOf(operation) } },
    ...(mirror === undefined ? {} : { mirror }),
  };
};

const writeBindingOf = (recipe: CompiledRecipe, live: CompiledOperation, token: CompiledOperation, write: CompiledOperation) => {
  const entity = entityOf(recipe, live);
  const targetKey = (write.declaration.invalidates ?? []).find(({ entity: name }) => name === entity?.name)?.key;
  if (entity === undefined || targetKey === undefined) return undefined;
  const invalidates: ReadonlyArray<EntityRef> = (write.declaration.invalidates ?? []).map(({ entity: name, key }) => ({ entity: name, key: keyOf(key) }));
  return (account: string): WriteBinding => {
    const [liveRequest, tokenRequest, writeRequest] = [requestOf(recipe, live, account), requestOf(recipe, token, account), requestOf(recipe, write, account)];
    const liveRole: Role<Schema.Json, string> = {
      request: (input) => liveRequest(contentOf(input), new Map()),
      decode: (reply) =>
        Effect.flatMap(decodeOf(live)(reply), (value) => {
          const key = isObject(value) ? value[entity.key] : undefined;
          return typeof key === "string" ? Effect.succeed(key) : Effect.fail(new UpstreamChanged({ operation: live.id }));
        }),
    };
    return {
      ...shared(write),
      allowance: allowanceOf([live, token, write]),
      task: {
        kind: "tokenThenWrite",
        live: liveRole,
        token: { request: (input) => tokenRequest(contentOf(input), new Map()), decode: decodeOf(token) },
        write: { request: ({ input, token: issued }) => writeRequest(contentOf(input), new Map([["token", issued]])), decode: decodeOf(write) },
        target: keyOf(targetKey),
      },
      invalidates,
    };
  };
};

const inputOf = (name: string, operations: ReadonlyArray<CompiledOperation>, effect: GrantEffect) => {
  const properties = Object.assign({}, ...operations.toReversed().map(({ declaration }) => propertiesOf(declaration.input)), { account: { type: "string", minLength: 1 } }, effect === "write" ? { intentId: controlProperties.intentId } : {});
  const required = [...new Set([...operations.flatMap(({ declaration }) => requiredOf(declaration.input)), "account"])];
  return Result.map(importAuthorSchema(`tools.${name}.input`, "call", { type: "object", properties, required }), ({ codec }) => codec as Codec);
};

const isObjectSchema = (schema: Json) => isObject(schema) && schema["type"] === "object";

export const recipeTools = (recipe: CompiledRecipe): ReadonlyArray<RecipeTool> =>
  Object.entries(recipe.document.tools).flatMap(([name, tool]): ReadonlyArray<RecipeTool> => {
    const operations = rolesOf(tool.task).map(([, id]) => recipe.operations.get(id));
    if (operations.some((operation) => operation === undefined || (operation.declaration.request?.body !== undefined && operation.declaration.request.body.kind !== "json"))) return [];
    const bound = operations.filter((operation): operation is CompiledOperation => operation !== undefined);
    const result = bound.at(-1);
    if (result === undefined || !isObjectSchema(result.declaration.output.schema)) return [];
    const effect: GrantEffect = tool.task.kind === "tokenThenWrite" ? "write" : "read";
    const input = inputOf(name, bound, effect);
    if (Result.isFailure(input)) return [];
    const output = result.output.codec as Codec;
    const described = { name, description: tool.description, input: input.success, output };
    if (tool.task.kind === "single") {
      return [{ definition: { ...described, annotations: { readOnlyHint: true } }, effect, task: tool.task, bindingFor: readBindingOf(recipe, result) }];
    }
    const [live, token, write] = bound;
    const binding = tool.task.kind === "tokenThenWrite" && live !== undefined && token !== undefined && write !== undefined ? writeBindingOf(recipe, live, token, write) : undefined;
    if (binding === undefined) return [];
    return [{ definition: { ...described, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, journaled: true }, effect, task: tool.task, bindingFor: binding }];
  });
