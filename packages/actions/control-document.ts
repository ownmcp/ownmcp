import { JsonSchema, Schema, SchemaRepresentation } from "effect";
import { Rpc } from "effect/rpc";
import { control } from "./control.ts";

export const controlSchemaFile = new URL("./control.schema.json", import.meta.url);

const capitalized = (word: string) => `${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()}`;

export const rustIdentifier = (name: string) => (name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/gu) ?? []).map(capitalized).join("");

export const rootNames = (method: string) => {
  const type = method
    .split(".")
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join("");
  return { params: `${type}Params`, result: `${type}Result`, cause: `${type}Cause` };
};

const Definitions = Schema.Record(Schema.String, Schema.Json);

type Definitions = typeof Definitions.Type;

const references = (value: Schema.Json): ReadonlyArray<string> => {
  if (Array.isArray(value)) return value.flatMap(references);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, member]) => (key === "$ref" && typeof member === "string" ? [member] : references(member)));
};

const prefix = "#/definitions/";

export const assemble = (roots: ReadonlyArray<readonly [string, Schema.Json]>, shared: Definitions) => {
  const definitions: Record<string, Schema.Json> = { ...shared };
  for (const [name, root] of roots) {
    if (Object.hasOwn(definitions, name)) throw new Error(`The definition ${name} exists twice.`);
    definitions[name] = root;
  }
  const named = new Map<string, string>();
  for (const name of Object.keys(definitions)) {
    const identifier = rustIdentifier(name);
    const other = named.get(identifier);
    if (other !== undefined) throw new Error(`The definitions ${other} and ${name} are both ${identifier} in Rust.`);
    named.set(identifier, name);
  }
  for (const reference of references(definitions)) {
    if (!reference.startsWith(prefix) || !Object.hasOwn(definitions, reference.slice(prefix.length))) throw new Error(`The reference ${reference} has no target.`);
  }
  return { $schema: JsonSchema.META_SCHEMA_URI_DRAFT_07, definitions };
};

const AnyOf = Schema.Struct({ anyOf: Schema.Array(Schema.Json) });

export const controlSchema = () => {
  const named = [...control.requests.values()].flatMap((rpc) => {
    const exit = Rpc.exitSchema(rpc);
    const names = rootNames(rpc._tag);
    return [
      [names.params, rpc.payloadSchema],
      [names.result, exit.value],
      [names.cause, Schema.Cause(exit.error, exit.defect)],
    ] as const;
  });
  const asts = named.map(([, schema]) => Schema.toCodecJson(schema).ast);
  const [first, ...rest] = asts;
  if (first === undefined) throw new Error("The control group holds no method.");
  const document = SchemaRepresentation.toJsonSchemaMultiDocument(SchemaRepresentation.toRepresentations([first, ...rest]), { onExcessProperty: "error" });
  const lowered = JsonSchema.toDocumentDraft07({ dialect: "draft-2020-12", schema: { anyOf: [...document.schemas] }, definitions: document.definitions });
  const roots = Schema.decodeUnknownSync(AnyOf)(lowered.schema).anyOf;
  return assemble(
    named.map(([name], index) => {
      const root = roots[index];
      if (root === undefined) throw new Error(`The lowered document holds no root for ${name}.`);
      return [name, root] as const;
    }),
    Schema.decodeUnknownSync(Definitions)(lowered.definitions),
  );
};

export const renderControlSchema = () => `${JSON.stringify(controlSchema(), null, 2)}\n`;

if (import.meta.main) await Bun.write(controlSchemaFile, renderControlSchema());
