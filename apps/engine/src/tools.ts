import type { ToolResultError } from "@ownmcp/contracts/errors";
import { type Catalog, makeCatalog, type Resource } from "@ownmcp/core/catalog";
import type { Dispatcher } from "@ownmcp/core/dispatcher";
import type { ToolDefinition } from "@ownmcp/core/tool";
import { Effect, Schema } from "effect";

export type EngineTool = {
  readonly definition: ToolDefinition;
  readonly desktopControl?: true;
  readonly run: (input: Schema.Json) => Effect.Effect<Schema.Json, ToolResultError>;
};

export const engineTool = <const Definition extends ToolDefinition>(
  definition: Definition,
  handler: (input: Definition["input"]["Type"]) => Effect.Effect<Definition["output"]["Type"], ToolResultError>,
): EngineTool => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(definition.input), { onExcessProperty: "error" });
  const encode = Schema.encodeEffect(Schema.toCodecJson(definition.output));
  return {
    definition,
    run: (input) =>
      decode(input).pipe(
        Effect.mapError((issue): ToolResultError => ({ _tag: "InputInvalid", details: [{ origin: "core", text: issue.message }] })),
        Effect.flatMap(handler),
        Effect.flatMap((output) => Effect.orDie(encode(output))),
      ),
  };
};

export type Toolbox = {
  readonly catalog: Catalog;
  readonly dispatcher: Dispatcher;
  readonly add: (tool: EngineTool) => Effect.Effect<void>;
  readonly desktopControl: (name: string) => boolean;
};

export const makeToolbox = Effect.fnUntraced(function* (contents: { readonly tools: readonly EngineTool[]; readonly resources: readonly Resource[] }) {
  const catalog = yield* makeCatalog({ tools: contents.tools.map((tool) => tool.definition), resources: contents.resources });
  const handlers = new Map(contents.tools.map((tool) => [tool.definition.name, tool.run]));
  const controlled = new Set(contents.tools.filter((tool) => tool.desktopControl).map((tool) => tool.definition.name));
  const toolbox: Toolbox = {
    catalog,
    dispatcher: {
      dispatch: ({ tool, input }) => handlers.get(tool)?.(input) ?? Effect.die(new Error(`The engine holds no handler for the tool ${tool}.`)),
    },
    add: (tool) =>
      Effect.andThen(
        Effect.sync(() => {
          handlers.set(tool.definition.name, tool.run);
          if (tool.desktopControl) controlled.add(tool.definition.name);
          else controlled.delete(tool.definition.name);
        }),
        catalog.add(tool.definition),
      ),
    desktopControl: (name) => controlled.has(name),
  };
  return toolbox;
});
