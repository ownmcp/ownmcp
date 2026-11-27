import { JsonSchema, Schema, SchemaRepresentation } from "effect";
import { OpenRpc, Rpc } from "effect/rpc";
import { control } from "./control.ts";

export const controlDocumentFile = new URL("./control.openrpc.json", import.meta.url);

export const controlCausesFile = new URL("./control.causes.json", import.meta.url);

const rendered = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export const renderControlDocument = () => rendered(OpenRpc.fromRpcGroup(control, { info: { title: "OwnMCP shell control", version: "1" } }));

const rpcs = [...control.requests.values()];

export const causeName = (method: string) => `${method.split(".").map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join("")}Cause`;

const causeOf = (rpc: (typeof rpcs)[number]) => {
  const exit = Rpc.exitSchema(rpc);
  return Schema.toCodecJson(Schema.Cause(exit.error, exit.defect)).ast;
};

export const renderControlCauses = () => {
  const [first, ...rest] = rpcs.map(causeOf);
  if (first === undefined) throw new Error("The control group holds no method.");
  const document = SchemaRepresentation.toJsonSchemaMultiDocument(SchemaRepresentation.toRepresentations([first, ...rest]), { onExcessProperty: "error" });
  const lowered = JsonSchema.toDocumentDraft07({ dialect: "draft-2020-12", schema: { anyOf: [...document.schemas] }, definitions: document.definitions });
  const roots = Schema.decodeUnknownSync(Schema.Struct({ anyOf: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }))(lowered.schema).anyOf;
  const definitions: Record<string, unknown> = { ...lowered.definitions };
  rpcs.forEach((rpc, index) => {
    const name = causeName(rpc._tag);
    if (name in definitions) throw new Error(`The definition ${name} exists twice.`);
    definitions[name] = roots[index];
  });
  return rendered({ $schema: JsonSchema.META_SCHEMA_URI_DRAFT_07, definitions });
};

if (import.meta.main) {
  await Bun.write(controlDocumentFile, renderControlDocument());
  await Bun.write(controlCausesFile, renderControlCauses());
}
