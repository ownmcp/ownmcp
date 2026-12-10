import { type InputRefused, splitControls } from "@ownmcp/contracts/controls";
import { invalidInput, type ToolResultError } from "@ownmcp/contracts/errors";
import { type Catalog, makeCatalog, type Resource } from "@ownmcp/core/catalog";
import type { Dispatcher } from "@ownmcp/core/dispatcher";
import type { ToolDefinition } from "@ownmcp/core/tool";
import { Effect, Result, Schema } from "effect";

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
  const contentOf = (input: Schema.Json): Result.Result<Schema.Json, InputRefused> =>
    definition.annotations.readOnlyHint ? Result.succeed(input) : Result.map(splitControls(input), ({ content }) => content);
  return {
    definition,
    run: (input) =>
      Result.match(contentOf(input), {
        onFailure: (refusal) => Effect.fail(refusal),
        onSuccess: (content) =>
          decode(content).pipe(
            Effect.mapError(invalidInput),
            Effect.flatMap(handler),
            Effect.flatMap((output) => Effect.orDie(encode(output))),
          ),
      }),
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
