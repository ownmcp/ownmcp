import type { SettingsRead } from "@ownmcp.dev/contracts/errors";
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

export type ViewRead = {
  readonly contents: readonly [
    {
      readonly uri: string;
      readonly mimeType: string;
      readonly text: string;
      readonly _meta: { readonly ui: { readonly csp: { readonly connectDomains: readonly []; readonly resourceDomains: readonly []; readonly frameDomains: readonly [] } } };
    },
  ];
};

export type View = { readonly name: string; readonly read: ViewRead; readonly meta: (output: Schema.Json) => Meta; readonly refusal: (sentence: string) => Meta };

export type ReadTool = Described & { readonly annotations: ReadAnnotations; readonly view?: View };

export type WriteTool = Described & { readonly annotations: WriteAnnotations; readonly journaled?: true; readonly view?: never };

export type ToolDefinition = ReadTool | WriteTool;

export const Receipt = Schema.Struct({ duplicateOf: Schema.String, outcome: Schema.Literal("committed") });

export type Receipt = typeof Receipt.Type;

export const isJournaled = (tool: ToolDefinition): tool is WriteTool & { readonly journaled: true } => !tool.annotations.readOnlyHint && "journaled" in tool && tool.journaled === true;

export const uriOf = (view: View) => view.read.contents[0].uri;

export const outputOf = (tool: ToolDefinition): Schema.Codec<unknown, unknown> => (isJournaled(tool) ? Schema.Union([tool.output, Receipt]) : tool.output);
