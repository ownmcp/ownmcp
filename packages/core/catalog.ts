import { Effect, type Schema, Stream, SubscriptionRef } from "effect";
import { type Meta, type ReadTool, requiresUserInteraction, type ToolDefinition, type WriteTool } from "./tool.ts";

export type Resource = {
  readonly uri: `ui://${string}`;
  readonly name: string;
  readonly mimeType: string;
  readonly text: string;
};

export type PublishedTool = WriteTool | (ReadTool & { readonly annotations: { readonly destructiveHint: false } });

export type Tools = ReadonlyMap<string, PublishedTool>;

export type Catalog = {
  readonly resources: readonly Resource[];
  readonly tools: Stream.Stream<Tools>;
  readonly add: (tool: ToolDefinition) => Effect.Effect<void>;
  readonly remove: (name: string) => Effect.Effect<void>;
};

const copiedMeta = (meta: Meta): Meta => Object.fromEntries(Object.entries(meta).map(([key, value]) => [key, copied(value)]));

const isList = (value: Schema.JsonArray | Schema.JsonObject): value is Schema.JsonArray => Array.isArray(value);

const copied = (value: Schema.Json): Schema.Json => {
  if (typeof value !== "object" || value === null) return value;
  return isList(value) ? value.map(copied) : copiedMeta(value);
};

const published = ({ name, title, description, input, output, annotations, meta }: ToolDefinition): readonly [string, PublishedTool] => {
  const { readOnlyHint, idempotentHint, openWorldHint } = annotations;
  const described = { name, ...(title === undefined ? {} : { title }), description, input, output };
  const idempotent = idempotentHint === undefined ? {} : { idempotentHint };
  if (readOnlyHint === true) {
    const read = { readOnlyHint, destructiveHint: false as const, ...idempotent, ...(openWorldHint === undefined ? {} : { openWorldHint }) };
    return [name, { ...described, annotations: read, ...(meta === undefined ? {} : { meta: copiedMeta(meta) }) }];
  }
  const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: true, ...idempotent } as const;
  return [name, { ...described, annotations: write, meta: { ...(meta === undefined ? {} : copiedMeta(meta)), [requiresUserInteraction]: true } }];
};

export const makeCatalog = Effect.fnUntraced(function* (contents: { readonly tools: readonly ToolDefinition[]; readonly resources: readonly Resource[] }) {
  const tools = yield* SubscriptionRef.make<Tools>(new Map(contents.tools.map(published)));
  const catalog: Catalog = {
    resources: contents.resources.map(({ uri, name, mimeType, text }) => ({ uri, name, mimeType, text })),
    tools: SubscriptionRef.changes(tools),
    add: (tool) => SubscriptionRef.update(tools, (current) => new Map([...current, published(tool)])),
    remove: (name) => SubscriptionRef.update(tools, (current) => new Map([...current].filter(([held]) => held !== name))),
  };
  return catalog;
});
