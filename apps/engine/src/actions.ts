import type { CatalogError } from "@ownmcp/contracts/errors";
import { actions, effectOf, layerRunningWrites } from "@ownmcp/actions/registry";
import { Effect, Layer, Ref, Schema } from "effect";
import { showStatus } from "./status.ts";

const JsonSchemaDocument = Schema.Record(Schema.String, Schema.Json);

const documentOf = (schema: Schema.Top) => {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema);
  return Effect.orDie(Schema.decodeUnknownEffect(JsonSchemaDocument)(Object.keys(definitions).length === 0 ? root : { ...root, $defs: definitions }));
};

const describe = (name: string) => {
  const rpc = actions.requests.get(name);
  if (rpc === undefined) return Effect.fail<CatalogError>({ _tag: "InputInvalid", message: `No action is named ${name}.` });
  return Effect.all({ name: Effect.succeed(rpc._tag), effect: Effect.succeed(effectOf(rpc)), input: documentOf(rpc.payloadSchema), output: documentOf(rpc.successSchema) });
};

export const layerActions = Layer.mergeAll(
  actions.toLayer(
    Effect.map(Ref.make({ autostart: false }), (settings) =>
      actions.of({
        schema: ({ action }) => (action === undefined ? Effect.succeed({ names: [...actions.requests.keys()] }) : describe(action)),
        "status show": showStatus,
        "settings show": () => Ref.get(settings),
        "settings set": (input) => Ref.setAndGet(settings, input),
      }),
    ),
  ),
  layerRunningWrites,
);
