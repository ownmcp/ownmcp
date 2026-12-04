import { catalog, CatalogError } from "@ownmcp/contracts/errors";
import { Console, Context, Effect, FileSystem, Option, Runtime, Schema, Stdio, Stream } from "effect";
import { Command, Flag } from "effect/cli";
import { OpenRpc } from "effect/rpc";
import { type ActionName, type Actions, actions, CommandPath } from "./registry.ts";

export type Call<E, R> = (name: ActionName, input: unknown) => Effect.Effect<unknown, CatalogError | E, R>;

export class ActionFailed extends Schema.TaggedError<ActionFailed>()("ActionFailed", { error: CatalogError }) {
  override readonly [Runtime.errorReported] = false;
  override get [Runtime.errorExitCode]() {
    return this.error._tag === "DesktopAppNotRunning" ? 3 : 1;
  }
}

const isCatalogError = Schema.is(CatalogError);

const Fields = Schema.Struct({
  properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ type: Schema.optionalKey(Schema.Json) }))),
});

type Scalar = "string" | "boolean" | "number";

const scalarOf = (type: Schema.Json | undefined): Scalar | undefined => {
  if (type === "string") return "string";
  if (type === "boolean") return "boolean";
  if (type === "number" || type === "integer") return "number";
  return undefined;
};

const scalarFields = (rpc: Actions): ReadonlyArray<readonly [string, Scalar]> => {
  const { schema } = Schema.toJsonSchemaDocument(Schema.toCodecJson(rpc.payloadSchema));
  const { properties = {} } = Schema.decodeUnknownSync(Fields)(schema);
  return Object.entries(properties).flatMap(([name, property]) => {
    const scalar = scalarOf(property.type);
    return scalar === undefined ? [] : [[name, scalar] as const];
  });
};

const invalid = (message: string) => new ActionFailed({ error: { _tag: "InputInvalid", message } });

const valueOf = (name: string, scalar: Scalar, text: string): Effect.Effect<Schema.Json, ActionFailed> => {
  if (scalar === "string") return Effect.succeed(text);
  if (scalar === "boolean") return text === "true" || text === "false" ? Effect.succeed(text === "true") : Effect.fail(invalid(`--${name} takes true or false.`));
  const number = Number(text);
  return text.trim() !== "" && Number.isFinite(number) ? Effect.succeed(number) : Effect.fail(invalid(`--${name} takes a number.`));
};

const parsed = (text: string, source: string) =>
  Effect.try({ try: (): unknown => JSON.parse(text), catch: () => invalid(`The input from ${source} is no JSON.`) });

const inputFrom = (source: string) =>
  Effect.gen(function* () {
    if (source === "-") {
      const stdio = yield* Stdio.Stdio;
      const text = yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString, Effect.mapError(() => invalid("Standard input cannot be read.")));
      return yield* parsed(text, "standard input");
    }
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(source).pipe(Effect.mapError(() => invalid(`The file ${source} cannot be read.`)));
    return yield* parsed(text, source);
  });

const encodeError = Schema.encodeSync(CatalogError);

const shown = (value: unknown, json: boolean) => (json ? JSON.stringify(value) : JSON.stringify(value, null, 2));

export const failureText = (error: CatalogError) => `${error._tag} (${catalog[error._tag].code}): ${catalog[error._tag].summary}`;

const commandOf = <E, R>(rpc: Actions, call: Call<E, R>) => {
  const fields = scalarFields(rpc);
  const config = {
    json: Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Prints the result as one line of JSON.")),
    input: Flag.String("input").pipe(Flag.withDescription("Reads the whole input as JSON from a file, or from standard input with -."), Flag.optional),
    fields: Object.fromEntries(fields.map(([name]) => [name, Flag.String(name).pipe(Flag.optional)])),
  };
  const path = Context.get(rpc.annotations, CommandPath);
  const name = path.at(-1) ?? rpc._tag;
  return Command.make(name, config, ({ json, input, fields: given }) =>
    Effect.gen(function* () {
      const flagged = fields.flatMap(([field, scalar]) => Option.match(given[field] ?? Option.none(), { onNone: () => [], onSome: (text) => [[field, scalar, text] as const] }));
      if (Option.isSome(input) && flagged.length > 0) return yield* invalid("Give the input either with --input or with field flags.");
      const value = Option.isSome(input)
        ? yield* inputFrom(input.value)
        : Object.fromEntries(yield* Effect.forEach(flagged, ([field, scalar, text]) => Effect.map(valueOf(field, scalar, text), (decoded) => [field, decoded] as const)));
      const result = yield* call(rpc._tag, value).pipe(Effect.mapError((error) => (isCatalogError(error) ? new ActionFailed({ error }) : error)));
      yield* Console.log(shown(result, json));
    }).pipe(
      Effect.tapError((failure) => {
        if (!(failure instanceof ActionFailed)) return Effect.void;
        const { error } = failure;
        return json ? Console.log(JSON.stringify({ error: { ...encodeError(error), code: catalog[error._tag].code } })) : Console.error(failureText(error));
      }),
    ),
  ).pipe(Command.withDescription(Option.getOrElse(Context.getOption(rpc.annotations, OpenRpc.Description), () => path.join(" "))));
};

export const actionCommands = <E, R>(call: Call<E, R>) => {
  const rpcs = [...actions.requests.values()];
  const nouns = [...new Set(rpcs.map((rpc) => Context.get(rpc.annotations, CommandPath)[0] ?? rpc._tag))];
  return nouns.map((noun) => {
    const members = rpcs.filter((rpc) => Context.get(rpc.annotations, CommandPath)[0] === noun);
    const [only] = members;
    if (members.length === 1 && only !== undefined && Context.get(only.annotations, CommandPath).length === 1) return commandOf(only, call);
    return Command.make(noun).pipe(Command.withSubcommands(members.map((rpc) => commandOf(rpc, call))));
  });
};
