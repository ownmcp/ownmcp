import type { Schema } from "effect";
import type { JsonObject, requiresUserInteraction, ToolDefinition } from "./tool.ts";

type Holds<T extends true> = T;
type Accepted<T> = [T] extends [ToolDefinition] ? true : false;
type Refused<T> = [T] extends [ToolDefinition] ? false : true;

type Described = {
  readonly name: "settings set";
  readonly description: "Sets the settings.";
  readonly input: Schema.Codec<unknown, JsonObject>;
  readonly output: Schema.Codec<unknown, JsonObject>;
};
type Interaction = { readonly meta: { readonly [requiresUserInteraction]: true } };
type WriteHints = { readonly readOnlyHint: false; readonly destructiveHint: true; readonly openWorldHint: true };
type Write<Hints, Meta = Interaction> = Described & Meta & { readonly annotations: Hints };
type Shaped = Schema.Struct<{ readonly value: Schema.String }>;
type Read<Input, Output = Shaped> = Omit<Described, "input" | "output"> & { readonly input: Input; readonly output: Output; readonly annotations: { readonly readOnlyHint: true } };

export type AWriteToolWithTheHintsAndTheInteractionFlagIsAccepted = Holds<Accepted<Write<WriteHints & { readonly idempotentHint: true }>>>;
export type AWriteToolWithoutDestructiveHintIsRefused = Holds<Refused<Write<Omit<WriteHints, "destructiveHint">>>>;
export type AWriteToolWithoutOpenWorldHintIsRefused = Holds<Refused<Write<Omit<WriteHints, "openWorldHint">>>>;
export type AWriteToolThatIsNotDestructiveIsRefused = Holds<Refused<Write<Omit<WriteHints, "destructiveHint"> & { readonly destructiveHint: false }>>>;
export type AWriteToolWithoutTheInteractionFlagIsRefused = Holds<Refused<Write<WriteHints, { readonly meta: { readonly ui: { readonly resourceUri: "ui://a/b" } } }>>>;
export type AWriteToolWithoutMetaIsRefused = Holds<Refused<Write<WriteHints, unknown>>>;
export type AToolWithoutAnnotationsIsRefused = Holds<Refused<Described>>;
export type AReadToolWithoutMetaIsAccepted = Holds<Accepted<Described & { readonly annotations: { readonly readOnlyHint: true } }>>;
export type AToolWithAStructInputAndOutputIsAccepted = Holds<Accepted<Read<Shaped, Shaped>>>;
export type AToolWithAStringInputIsRefused = Holds<Refused<Read<Schema.String>>>;
export type AToolWithANumberInputIsRefused = Holds<Refused<Read<Schema.Number>>>;
export type AToolWithAnArrayInputIsRefused = Holds<Refused<Read<Schema.$Array<Schema.String>>>>;
export type AToolWithAStringOutputIsRefused = Holds<Refused<Read<Shaped, Schema.String>>>;
export type AToolWithANumberOutputIsRefused = Holds<Refused<Read<Shaped, Schema.Number>>>;
export type AToolWithAnArrayOutputIsRefused = Holds<Refused<Read<Shaped, Schema.$Array<Schema.String>>>>;
