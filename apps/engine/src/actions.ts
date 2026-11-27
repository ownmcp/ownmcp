import type { CatalogError } from "@ownmcp/contracts/errors";
import { actions, effectOf, layerRunningWrites } from "@ownmcp/actions/registry";
import { Effect, Layer, Schema } from "effect";
import { showStatus } from "./status.ts";
import { ShellControl } from "./supervised.ts";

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
    actions.of({
      schema: ({ action }) => (action === undefined ? Effect.succeed({ names: [...actions.requests.keys()] }) : describe(action)),
      "status show": showStatus,
      "settings show": () =>
        Effect.gen(function* () {
          const shell = yield* ShellControl;
          return { autostart: yield* shell.autostart };
        }),
      "settings set": ({ autostart }) =>
        Effect.gen(function* () {
          const shell = yield* ShellControl;
          return { autostart: yield* shell.setAutostart(autostart) };
        }),
    }),
  ),
  layerRunningWrites,
);
