import { Schema } from "effect";

export type EffectClass = "read" | "write";

export type Declaration = {
  readonly effect: EffectClass;
  readonly input: Schema.Codec<unknown, unknown>;
  readonly output: Schema.Codec<unknown, unknown>;
};

type Word<Text extends string> = Text extends "" | `${string} ${string}` ? never : Text;

export type ActionNameForm<Name extends string> = Name extends "schema"
  ? Name
  : Name extends `${infer Noun} ${infer Verb}`
    ? [Word<Noun>, Word<Verb>] extends [never, unknown] | [unknown, never]
      ? never
      : Name
    : never;

const declare = <const Declarations extends Record<string, Declaration>>(
  declarations: Declarations & { readonly [Name in keyof Declarations]: Name extends ActionNameForm<Name & string> ? Declaration : never },
) => declarations;

const JsonSchemaDocument = Schema.Record(Schema.String, Schema.Json);

const Settings = Schema.Struct({ autostart: Schema.Boolean });

export const registry = declare({
  schema: {
    effect: "read",
    input: Schema.Struct({ action: Schema.optionalKey(Schema.String) }),
    output: Schema.Union([
      Schema.Struct({ names: Schema.Array(Schema.String) }),
      Schema.Struct({ name: Schema.String, effect: Schema.Literals(["read", "write"]), input: JsonSchemaDocument, output: JsonSchemaDocument }),
    ]),
  },
  "status show": {
    effect: "read",
    input: Schema.Struct({}),
    output: Schema.Struct({ version: Schema.String }),
  },
  "settings show": {
    effect: "read",
    input: Schema.Struct({}),
    output: Settings,
  },
  "settings set": {
    effect: "write",
    input: Settings,
    output: Settings,
  },
});

export type Registry = typeof registry;

export type ActionName = keyof Registry;

export type Input<A extends ActionName> = Registry[A]["input"]["Type"];

export type Output<A extends ActionName> = Registry[A]["output"]["Type"];
