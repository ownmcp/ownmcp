import { catalogList } from "@ownmcp/actions/registry";
import { catalog, type CatalogError, invalidInput } from "@ownmcp/contracts/errors";
import { Effect, JsonSchema, Result, Schema, SchemaRepresentation } from "effect";
import { engine } from "$lib/shell.ts";
import type { Inputs, ListedTools } from "./routes.ts";

export const CatalogTool = catalogList.successSchema.fields.tools.value;

export type CatalogTool = typeof CatalogTool.Type;

export const listCatalog = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["catalog list"]({}), ({ tools }) => tools)));

type Document = CatalogTool["input"];

const strict = { onExcessProperty: "error" } as const;

const unreadable: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "The input schema of this tool cannot be read." }], paths: ["/input"] };

const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const propertiesOf = (input: Document): Schema.JsonObject => {
  const properties = input["properties"];
  return isObject(properties) ? properties : {};
};

export const fieldNames = (tool: CatalogTool) => Object.keys(propertiesOf(tool.input));

const isList = (property: Schema.Json | undefined) => isObject(property) && property["type"] === "array";

const treeOf = (inputs: Inputs, properties: Schema.JsonObject | null): Schema.JsonObject => {
  const known = (key: string) => properties === null || Object.hasOwn(properties, key);
  const grouped = new Map<string, ReadonlyArray<string>>();
  for (const [key, value] of inputs) if (value !== "" || !known(key)) grouped.set(key, [...(grouped.get(key) ?? []), value]);
  return Object.fromEntries(
    [...grouped].map(([key, values]) => {
      const [only, ...more] = values;
      return [key, only !== undefined && more.length === 0 && !isList(properties?.[key]) ? only : values];
    }),
  );
};

const objectRooted = (schema: Schema.Top, input: Document): schema is Schema.Codec<Schema.JsonObject, Schema.JsonObject> => input["type"] === "object";

const schemaOf = (input: Document) =>
  Result.flatMap(
    Result.try({ try: () => SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(input), { patterns: "apply" }), catch: () => unreadable }),
    (schema) => (objectRooted(schema, input) ? Result.succeed(schema) : Result.fail(unreadable)),
  );

const decoded = (input: Document, inputs: Inputs) =>
  Result.flatMap(schemaOf(input), (schema) =>
    Result.mapError(
      Result.flatMap(Schema.decodeUnknownResult(Schema.toCodecStringTree(schema), strict)(treeOf(inputs, propertiesOf(input))), Schema.encodeUnknownResult(Schema.toCodecJson(schema))),
      (issue): CatalogError => invalidInput(issue),
    ),
  );

export const fits = (tool: CatalogTool, inputs: Inputs) => Result.isSuccess(decoded({ ...tool.input, required: [] }, inputs));

export const listedIn =
  (tools: ReadonlyArray<CatalogTool>): ListedTools =>
  ({ integration, name, inputs }) =>
    tools.some((tool) => tool.integration === integration && tool.name === name && fits(tool, inputs));

const ToolInput = Schema.Record(Schema.String, Schema.Json);

export const inputFor = (tool: CatalogTool | null, inputs: Inputs): Result.Result<Schema.JsonObject, CatalogError> =>
  tool === null
    ? Result.succeed(treeOf(inputs, null))
    : Result.flatMap(decoded(tool.input, inputs), (value) => Result.mapError(Schema.decodeUnknownResult(ToolInput)(value), (): CatalogError => unreadable));

export const failureText = (error: CatalogError) =>
  [catalog[error._tag].summary, ...(error._tag === "InputInvalid" ? error.details.filter(({ origin }) => origin === "core").map(({ text }) => text) : [])].join(" ");
