import { Result, Schema } from "effect";
import { type CompiledRecipe, rolesOf, type Task } from "./document.ts";
import type { Json } from "./source.ts";

export type JsonObject = { readonly [name: string]: Json };

export const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

export const declaredOf = (schema: Json) => (isObject(schema) && isObject(schema["properties"]) ? Object.keys(schema["properties"]) : []);

export const requiredOf = (schema: Json) => (isObject(schema) && Array.isArray(schema["required"]) ? schema["required"].filter((name): name is string => typeof name === "string") : []);

const constrainsExtras = (schema: Json) => {
  const extras = isObject(schema) ? schema["additionalProperties"] : undefined;
  return isObject(extras) && Object.keys(extras).length > 0;
};

const picked = (input: JsonObject, names: Iterable<string>): JsonObject => Object.fromEntries([...names].flatMap((name) => (Object.hasOwn(input, name) ? [[name, input[name] ?? null] as const] : [])));

export const toolInputOf = (recipe: CompiledRecipe, task: Task, input: Json): Result.Result<JsonObject, "InputInvalid"> => {
  if (!isObject(input)) return Result.fail("InputInvalid");
  const operations = rolesOf(task).flatMap(([, id]) => {
    const operation = recipe.operations.get(id);
    return operation === undefined ? [] : [operation];
  });
  const declared = new Set(operations.flatMap(({ declaration }) => declaredOf(declaration.input)));
  const closed = operations.some(({ declaration }) => isObject(declaration.input) && declaration.input["additionalProperties"] === false);
  const undeclared = Object.keys(input).filter((name) => !declared.has(name));
  if (closed && undeclared.length > 0) return Result.fail("InputInvalid");
  const valid = operations.every(({ declaration, input: { codec } }) => {
    const names = constrainsExtras(declaration.input) ? [...declaredOf(declaration.input), ...undeclared] : declaredOf(declaration.input);
    return Result.isSuccess(Schema.decodeUnknownResult(codec)(picked(input, names), { onExcessProperty: "error" }));
  });
  return valid ? Result.succeed(picked(input, declared)) : Result.fail("InputInvalid");
};
