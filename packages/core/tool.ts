import type { SettingsRead } from "@ownmcp/contracts/errors";
import { Schema } from "effect";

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
  readonly advertised?: Schema.Codec<unknown, JsonObject>;
  readonly output: Schema.Codec<unknown, JsonObject>;
  readonly meta?: Meta;
  readonly revisionRead?: SettingsRead;
};

export type ReadTool = Described & { readonly annotations: ReadAnnotations };

export type WriteTool = Described & { readonly annotations: WriteAnnotations; readonly journaled?: true };

export type ToolDefinition = ReadTool | WriteTool;

export const Receipt = Schema.Struct({ duplicateOf: Schema.String, outcome: Schema.Literals(["committed", "rejected", "not_sent"]) });

export type Receipt = typeof Receipt.Type;

export const isJournaled = (tool: ToolDefinition): tool is WriteTool & { readonly journaled: true } => !tool.annotations.readOnlyHint && "journaled" in tool && tool.journaled === true;

export const outputOf = (tool: ToolDefinition): Schema.Codec<unknown, unknown> => (isJournaled(tool) ? Schema.Union([tool.output, Receipt]) : tool.output);
