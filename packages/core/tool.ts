import type { Schema } from "effect";

export type Meta = { readonly [key: string]: Schema.Json };

export type ReadAnnotations = {
  readonly readOnlyHint: true;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
};

export type WriteAnnotations = {
  readonly readOnlyHint: false;
  readonly destructiveHint: true;
  readonly openWorldHint: true;
  readonly idempotentHint?: boolean;
};

export type JsonObject = { readonly [key: string]: unknown };

type Described = {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly input: Schema.Codec<unknown, JsonObject>;
  readonly output: Schema.Codec<unknown, JsonObject>;
  readonly meta?: Meta;
};

export type ReadTool = Described & { readonly annotations: ReadAnnotations };

export type WriteTool = Described & { readonly annotations: WriteAnnotations; readonly journaled?: true };

export type ToolDefinition = ReadTool | WriteTool;

export const isJournaled = (tool: ToolDefinition): tool is WriteTool & { readonly journaled: true } => !tool.annotations.readOnlyHint && "journaled" in tool && tool.journaled === true;
