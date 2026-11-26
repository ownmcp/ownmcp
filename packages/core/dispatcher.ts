import type { ToolResultError } from "@ownmcp/contracts/errors";
import type { Effect, Schema } from "effect";

export type ToolCall = { readonly tool: string; readonly input: Schema.Json };

export type Dispatcher = {
  readonly dispatch: (call: ToolCall) => Effect.Effect<Schema.Json, ToolResultError>;
};
