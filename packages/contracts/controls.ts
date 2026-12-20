import { Result, Schema } from "effect";
import { IntentId } from "./attempt.ts";
import { pointerOf, type ToolResultError } from "./errors.ts";

export const intentIdLength = 128;

export type Controls = { readonly intentId?: string; readonly repeatOf?: string; readonly fresh?: boolean };

export type Split = { readonly content: Schema.JsonObject; readonly controls: Controls };

export type InputRefused = Extract<ToolResultError, { readonly _tag: "InputInvalid" }>;

export const controlProperties = {
  intentId: { type: "string", minLength: 1, maxLength: intentIdLength, pattern: "^[A-Za-z0-9_-]{1,128}$" },
  repeatOf: { type: "string", minLength: 1 },
} as const;

export const readControlProperties = { fresh: { type: "boolean" } } as const;

const refused = (text: string, path: ReadonlyArray<string>): Result.Result<never, InputRefused> =>
  Result.fail({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: [pointerOf(path)] });

const isRecord = (value: unknown): value is { readonly [key: string]: unknown } => typeof value === "object" && value !== null && !Array.isArray(value);

const jsonAt = (value: unknown, path: ReadonlyArray<string>): Result.Result<Schema.Json, InputRefused> => {
  if (value === null || typeof value === "boolean") return Result.succeed(value);
  if (typeof value === "number") return Number.isFinite(value) ? Result.succeed(value) : refused("The input holds a number that is not finite.", path);
  if (typeof value === "string") return value.isWellFormed() ? Result.succeed(value) : refused("The input holds a string with a lone surrogate.", path);
  if (Array.isArray(value)) {
    const items: Schema.Json[] = [];
    for (const [index, item] of value.entries()) {
      const json = jsonAt(item, [...path, String(index)]);
      if (Result.isFailure(json)) return json;
      items.push(json.success);
    }
    return Result.succeed(items);
  }
  if (!isRecord(value)) return refused("The input holds a value outside JSON.", path);
  const members: Array<readonly [string, Schema.Json]> = [];
  for (const [key, item] of Object.entries(value)) {
    if (!key.isWellFormed()) return refused("The input holds a key with a lone surrogate.", path);
    const json = jsonAt(item, [...path, key]);
    if (Result.isFailure(json)) return json;
    members.push([key, json.success]);
  }
  return Result.succeed(Object.fromEntries(members));
};

const isIntentId = Schema.is(IntentId);

const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => isRecord(value);

export const splitControls = (input: unknown): Result.Result<Split, InputRefused> =>
  Result.flatMap(jsonAt(input, []), (json) => {
    if (!isJsonObject(json)) return refused("The input is no JSON object.", []);
    const { intentId, repeatOf, fresh, ...content } = json;
    if (intentId !== undefined && repeatOf !== undefined) return refused("A call takes intentId or repeatOf, not both.", []);
    if (intentId !== undefined && !isIntentId(intentId)) return refused(`intentId takes 1 to ${intentIdLength} ASCII letters, digits, - and _.`, ["intentId"]);
    if (repeatOf !== undefined && (typeof repeatOf !== "string" || repeatOf.length === 0)) return refused("repeatOf takes the claim id of an earlier write.", ["repeatOf"]);
    if (fresh !== undefined && typeof fresh !== "boolean") return refused("fresh takes true or false.", ["fresh"]);
    return Result.succeed({ content, controls: { ...(intentId === undefined ? {} : { intentId }), ...(repeatOf === undefined ? {} : { repeatOf }), ...(fresh === undefined ? {} : { fresh }) } });
  });
