import { invalidInputFor, type ToolResultError } from "@ownmcp.dev/contracts/errors";
import { type Catalog, makeCatalog } from "@ownmcp.dev/core/catalog";
import type { Dispatched, ToolCall } from "@ownmcp.dev/core/dispatcher";
import type { ToolDefinition, View } from "@ownmcp.dev/core/tool";
import { Effect, Schema } from "effect";
import type { Principal } from "./profiles.ts";

export type EngineTool = {
  readonly definition: ToolDefinition;
  readonly desktopControl?: true;
  readonly provider?: true;
  readonly run: (input: Schema.Json) => Effect.Effect<Dispatched, ToolResultError, Principal>;
};

export const engineTool = <const Definition extends ToolDefinition>(
  definition: Definition,
  handler: (input: Definition["input"]["Type"]) => Effect.Effect<Definition["output"]["Type"], ToolResultError, Principal>,
): EngineTool => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(definition.input), { onExcessProperty: "error" });
  const encode = Schema.encodeEffect(Schema.toCodecJson(definition.output));
  return {
    definition,
    run: (input) =>
      decode(input).pipe(
        Effect.mapError(invalidInputFor(definition.revisionRead)),
        Effect.flatMap(handler),
        Effect.flatMap((output) => Effect.orDie(encode(output))),
        Effect.map((value): Dispatched => ({ value })),
      ),
  };
};

export type Toolbox = {
  readonly catalog: Catalog;
  readonly dispatcher: { readonly dispatch: (call: ToolCall) => Effect.Effect<Dispatched, ToolResultError, Principal> };
  readonly add: (tool: EngineTool) => Effect.Effect<void>;
  readonly change: (change: { readonly added: ReadonlyArray<EngineTool>; readonly removed: ReadonlyArray<string> }) => Effect.Effect<void>;
  readonly desktopControl: (name: string) => boolean;
  readonly provider: (name: string) => boolean;
  readonly reads: (name: string) => boolean;
  readonly isWithdrawn: (view: View) => boolean;
};

export const makeToolbox = Effect.fnUntraced(function* (contents: { readonly tools: readonly EngineTool[] }) {
  const catalog = yield* makeCatalog({ tools: contents.tools.map((tool) => tool.definition) });
  const handlers = new Map(contents.tools.map((tool) => [tool.definition.name, tool.run]));
  const controlled = new Set(contents.tools.filter((tool) => tool.desktopControl).map((tool) => tool.definition.name));
  const providers = new Set(contents.tools.filter((tool) => tool.provider).map((tool) => tool.definition.name));
  const reading = new Set(contents.tools.filter((tool) => tool.definition.annotations.readOnlyHint).map((tool) => tool.definition.name));
  const change: Toolbox["change"] = ({ added, removed }) =>
    Effect.andThen(
      Effect.sync(() => {
        for (const tool of added) {
          handlers.set(tool.definition.name, tool.run);
          if (tool.desktopControl) controlled.add(tool.definition.name);
          else controlled.delete(tool.definition.name);
          if (tool.provider) providers.add(tool.definition.name);
          else providers.delete(tool.definition.name);
          if (tool.definition.annotations.readOnlyHint) reading.add(tool.definition.name);
          else reading.delete(tool.definition.name);
        }
      }),
      catalog.change({ added: added.map(({ definition }) => definition), removed }),
    );
  const toolbox: Toolbox = {
    catalog,
    dispatcher: {
      dispatch: ({ tool, input }) => handlers.get(tool)?.(input) ?? Effect.die(new Error(`The engine holds no handler for the tool ${tool}.`)),
    },
    change,
    add: (tool) => change({ added: [tool], removed: [] }),
    desktopControl: (name) => controlled.has(name),
    provider: (name) => providers.has(name),
    reads: (name) => reading.has(name),
    isWithdrawn: () => false,
  };
  return toolbox;
});
