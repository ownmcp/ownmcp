import { Effect, type Schema, Stream, SubscriptionRef } from "effect";
import { isJournaled, type Meta, type ReadTool, type ToolDefinition, uriOf, type WriteTool } from "./tool.ts";

export type PublishedTool = WriteTool | (ReadTool & { readonly annotations: { readonly destructiveHint: false } });

export type Tools = ReadonlyMap<string, PublishedTool>;

export type Catalog = {
  readonly tools: Stream.Stream<Tools>;
  readonly change: (change: { readonly added: readonly ToolDefinition[]; readonly removed: readonly string[] }) => Effect.Effect<void>;
  readonly add: (tool: ToolDefinition) => Effect.Effect<void>;
  readonly remove: (name: string) => Effect.Effect<void>;
};

const copiedMeta = (meta: Meta): Meta => Object.fromEntries(Object.entries(meta).map(([key, value]) => [key, copied(value)]));

const isList = (value: Schema.JsonArray | Schema.JsonObject): value is Schema.JsonArray => Array.isArray(value);

const copied = (value: Schema.Json): Schema.Json => {
  if (typeof value !== "object" || value === null) return value;
  return isList(value) ? value.map(copied) : copiedMeta(value);
};

const withUi = (meta: Meta | undefined, ui: Meta): Meta => {
  const declared = meta?.["ui"];
  return { ...meta, ui: { ...(typeof declared === "object" && declared !== null && !isList(declared) ? declared : {}), ...ui } };
};

const published = (tool: ToolDefinition): readonly [string, PublishedTool] => {
  const { name, title, description, input, output, annotations, meta: declared, revisionRead, view } = tool;
  const { readOnlyHint, idempotentHint, openWorldHint } = annotations;
  const meta = declared === undefined ? undefined : copiedMeta(declared);
  const described = { name, ...(title === undefined ? {} : { title }), description, input, output, ...(revisionRead === undefined ? {} : { revisionRead }) };
  const idempotent = idempotentHint === undefined ? {} : { idempotentHint };
  if (readOnlyHint === true) {
    const read = { readOnlyHint, destructiveHint: false as const, ...idempotent, ...(openWorldHint === undefined ? {} : { openWorldHint }) };
    if (view !== undefined) return [name, { ...described, annotations: read, meta: withUi(meta, { resourceUri: uriOf(view) }), view }];
    return [name, { ...described, annotations: read, ...(meta === undefined ? {} : { meta }) }];
  }
  const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: true, ...idempotent } as const;
  return [name, { ...described, annotations: write, meta: withUi(meta, { visibility: ["model"] }), ...(isJournaled(tool) ? { journaled: true as const } : {}) }];
};

export const makeCatalog = Effect.fnUntraced(function* (contents: { readonly tools: readonly ToolDefinition[] }) {
  const tools = yield* SubscriptionRef.make<Tools>(new Map(contents.tools.map(published)));
  const change: Catalog["change"] = ({ added, removed }) => {
    const gone = new Set(removed);
    return SubscriptionRef.update(tools, (current) => new Map([...[...current].filter(([name]) => !gone.has(name)), ...added.map(published)]));
  };
  const catalog: Catalog = {
    tools: SubscriptionRef.changes(tools),
    change,
    add: (tool) => change({ added: [tool], removed: [] }),
    remove: (name) => change({ added: [], removed: [name] }),
  };
  return catalog;
});
