import { core, coreFields, type CoreType } from "@ownmcp.dev/contracts/core";
import { Schema } from "effect";
import { type Located, mapSchema, resolve, within } from "./inclusion.ts";
import { isObject } from "./input.ts";
import type { Json } from "./source.ts";

const JsonObject = Schema.Record(Schema.String, Schema.Json);
const decodeEmitted = Schema.decodeUnknownSync(Schema.Struct({ schema: JsonObject, definitions: JsonObject }));

const formOf = (type: CoreType): Located => {
  const { schema, definitions } = decodeEmitted(Schema.toJsonSchemaDocument(Schema.toEncoded(core[type])));
  const root = resolve(schema, definitions);
  const forms = isObject(root) && Array.isArray(root["anyOf"]) ? root["anyOf"] : [root];
  const fields = coreFields[type];
  const form = forms.find((candidate) => {
    const properties = isObject(candidate) ? candidate["properties"] : undefined;
    return isObject(properties) && fields.every((name) => Object.hasOwn(properties, name));
  });
  return { schema: isObject(form) ? { ...form, required: fields } : false, definitions };
};

const closed = (schema: Json) => mapSchema(schema, (node) => (Object.hasOwn(node, "properties") ? { ...node, additionalProperties: false } : node));

export const coreGaps = (entity: Json, type: CoreType) => {
  const schema = closed(entity);
  const definitions = isObject(schema) && isObject(schema["$defs"]) ? schema["$defs"] : {};
  return within({ schema, definitions }, formOf(type), false).filter(({ inconclusive }) => inconclusive !== true);
};
