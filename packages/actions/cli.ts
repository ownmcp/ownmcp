import { type Controls, splitControls } from "@ownmcp.dev/contracts/controls";
import { catalog, CatalogError, type Detail, invalidInputFor, pointerOf, reasonsOf } from "@ownmcp.dev/contracts/errors";
import { Console, Context, Effect, FileSystem, Option, Result, Runtime, Schema, Stdio, Stream } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import { OpenRpc, type RpcGroup } from "effect/rpc";
import { CommandPath, type Declared, entriesOf, exitsOf, isEnvelope, isJournaledAction, reportOf, revisionReadOf, takesStepFlags } from "./registry.ts";

export type FromCommand = { readonly secretStdin: boolean; readonly way: string | undefined };

export type Call<E, R> = (name: string, input: unknown, controls: Controls, command: FromCommand) => Effect.Effect<unknown, CatalogError | E, R>;

export class ActionFailed extends Schema.TaggedError<ActionFailed>()("ActionFailed", { error: CatalogError }) {
  override readonly [Runtime.errorReported] = false;
  override get [Runtime.errorExitCode]() {
    return this.error._tag === "DesktopAppNotRunning" ? 3 : 1;
  }
}

class ActionExit extends Schema.TaggedError<ActionExit>()("ActionExit", { code: Schema.Int }) {
  override readonly [Runtime.errorReported] = false;
  override get [Runtime.errorExitCode]() {
    return this.code;
  }
}

const isCatalogError = Schema.is(CatalogError);

const Property = Schema.Struct({ $ref: Schema.optionalKey(Schema.String), type: Schema.optionalKey(Schema.Json), enum: Schema.optionalKey(Schema.Array(Schema.Json)), description: Schema.optionalKey(Schema.String) });

const Properties = Schema.optionalKey(Schema.Record(Schema.String, Property));

const Definitions = Schema.Record(Schema.String, Property);

const referred = "#/$defs/";

const Fields = Schema.Struct({ properties: Properties, anyOf: Schema.optionalKey(Schema.Array(Schema.Struct({ properties: Properties }))) });

type Scalar = "string" | "boolean" | "number";

type Field = { readonly name: string; readonly scalar: Scalar; readonly choices: ReadonlyArray<string>; readonly description: string | undefined };

const scalarOf = (type: Schema.Json | undefined): Scalar | undefined => {
  if (type === "string") return "string";
  if (type === "boolean") return "boolean";
  if (type === "number" || type === "integer") return "number";
  return undefined;
};

const scalarFields = (rpc: Declared): ReadonlyArray<Field> => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(Schema.toCodecJson(rpc.payloadSchema));
  const named = Schema.decodeUnknownSync(Definitions)(definitions);
  const { properties = {}, anyOf = [] } = Schema.decodeUnknownSync(Fields)(schema);
  const candidates = [properties, ...anyOf.map((member) => member.properties ?? {})].flatMap((held) =>
    Object.entries(held).flatMap(([name, given]) => {
      const property = given.$ref?.startsWith(referred) === true ? (named[given.$ref.slice(referred.length)] ?? given) : given;
      const scalar = scalarOf(property.type);
      return scalar === undefined ? [] : [{ name, scalar, choices: scalar === "string" ? (property.enum ?? []).map(String) : [], description: property.description }];
    }),
  );
  const scalars = Map.groupBy(candidates, ({ name }) => name);
  return [...scalars].flatMap(([, [first, ...rest]]) => {
    if (first === undefined || rest.some(({ scalar }) => scalar !== first.scalar)) return [];
    const each = [first, ...rest].map(({ choices }) => choices);
    return [{ ...first, choices: each.some((choices) => choices.length === 0) ? [] : [...new Set(each.flat())] }];
  });
};

const invalid = (diagnostic: string, ...input: ReadonlyArray<string>) =>
  new ActionFailed({ error: { _tag: "InputInvalid", details: [{ origin: "core", text: diagnostic }, ...input.map((text): Detail => ({ origin: "caller", text }))], paths: [] } });

const invalidField = (name: string, diagnostic: string) => new ActionFailed({ error: { _tag: "InputInvalid", details: [{ origin: "core", text: diagnostic }], paths: [pointerOf([name])] } });

const anyOf = (choices: ReadonlyArray<string>) => (choices.length < 3 ? choices.join(" or ") : `${choices.slice(0, -1).join(", ")}, or ${choices.at(-1)}`);

const takenBy = ({ scalar, choices }: Field) => {
  if (scalar === "boolean") return "true or false";
  if (scalar === "number") return "a number";
  return choices.length === 0 ? undefined : anyOf(choices);
};

const readAs = ({ scalar, choices }: Field, text: string) => {
  if (scalar === "string") return choices.length === 0 || choices.includes(text) ? text : undefined;
  if (scalar === "boolean") return text === "true" || text === "false" ? text === "true" : undefined;
  const number = Number(text);
  return text.trim() !== "" && Number.isFinite(number) ? number : undefined;
};

const valueOf = (field: Field, text: string): Effect.Effect<Schema.Json, ActionFailed> => {
  const value = readAs(field, text);
  return value === undefined ? Effect.fail(invalidField(field.name, `--${field.name} takes ${takenBy(field)}.`)) : Effect.succeed(value);
};

const flagOf = (field: Field) => {
  const flag = Flag.String(field.name);
  const taken = takenBy(field);
  const described = [field.description, taken === undefined ? undefined : `Takes ${taken}.`].filter((text) => text !== undefined).join(" ");
  return (described === "" ? flag : flag.pipe(Flag.withDescription(described))).pipe(Flag.optional);
};

const controlsOf = (intentId: Option.Option<string>): Effect.Effect<Controls, ActionFailed> => {
  if (Option.isNone(intentId)) return Effect.succeed({});
  return Result.match(splitControls({ intentId: intentId.value }), { onFailure: (error) => Effect.fail(new ActionFailed({ error })), onSuccess: ({ controls }) => Effect.succeed(controls) });
};

const parsed = (text: string, refusal: ActionFailed) => Effect.try({ try: (): Schema.Json => JSON.parse(text), catch: () => refusal });

const windowsEndOfInput = "\u001a";

const inputFrom = (source: string) =>
  Effect.gen(function* () {
    if (source === "-") {
      const stdio = yield* Stdio.Stdio;
      const typed = yield* stdio.stdinIsTerminal;
      const text = yield* stdio.stdin.pipe(Stream.decodeText(), Stream.takeWhile((line) => !typed || !line.startsWith(windowsEndOfInput)), Stream.mkString, Effect.mapError(() => invalid("Standard input cannot be read.")));
      return yield* parsed(text, invalid("Standard input holds no JSON."));
    }
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(source).pipe(Effect.mapError(() => invalid("The file cannot be read.", source)));
    return yield* parsed(text, invalid("The file holds no JSON.", source));
  });

const encodeError = Schema.encodeSync(CatalogError);

const shown = (value: unknown, json: boolean) => (json ? JSON.stringify(value) : JSON.stringify(value, null, 2));

export const failureText = (error: CatalogError) => [`${error._tag} (${catalog[error._tag].code}): ${catalog[error._tag].summary}`, ...reasonsOf(error)].join("\n");

const tagOf = (failure: unknown) => (typeof failure === "object" && failure !== null && "_tag" in failure && typeof failure._tag === "string" ? failure._tag : "Unknown");

const machineError = (failure: unknown) => (failure instanceof ActionFailed ? { ...encodeError(failure.error), code: catalog[failure.error._tag].code } : { _tag: tagOf(failure) });

const strict = { onExcessProperty: "error" } as const;

const pathOf = (rpc: Declared) => Context.get(rpc.annotations, CommandPath);

type Given = {
  readonly json: boolean;
  readonly input: Option.Option<string>;
  readonly intentId: Option.Option<string>;
  readonly switches: { readonly [name: string]: boolean };
  readonly words: { readonly [name: string]: Option.Option<string> };
  readonly fields: { readonly [name: string]: Option.Option<string> };
};

type Flagged = ReadonlyArray<readonly [Field, string]>;

const fromFlags = (flagged: Flagged) =>
  Effect.map(
    Effect.forEach(flagged, ([field, text]) => Effect.map(valueOf(field, text), (decoded) => [field.name, decoded] as const)),
    (entries): Schema.JsonObject => Object.fromEntries(entries),
  );

const secretWord = "secret-stdin";

const wayWord = "way";

const besideInput = "--secret-stdin reads the value of the step, so give the input with field flags and without --input.";

const besideWay = "--way picks another way to sign in and --secret-stdin gives a value, so give one of them.";

const misused = (cause: string) => Effect.fail(new CliError.UserError({ cause, userMessage: cause }));

const aloneWithSecret = ({ input, words }: Given) => {
  if (Option.isSome(input)) return misused(besideInput);
  return Option.isSome(words[wayWord] ?? Option.none()) ? misused(besideWay) : Effect.void;
};

const optionalField = (name: string, value: Option.Option<Schema.Json>) => Option.match(value, { onNone: () => ({}), onSome: (held) => ({ [name]: held }) });

const commandOf = <E, R>(rpc: Declared, word: string, call: Call<E, R>) => {
  const enveloped = isEnvelope(rpc);
  const fields = scalarFields(rpc).filter(({ name }) => !enveloped || name !== "intentId");
  const reported = reportOf(rpc);
  const exits = exitsOf(rpc);
  const decodeInput = Schema.decodeUnknownEffect(Schema.toCodecJson(rpc.payloadSchema), strict);
  const encodeOutput = Schema.encodeEffect(Schema.toCodecJson(rpc.successSchema));
  const jsonFlag = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Prints the result as one line of JSON."));
  const inputFlag = Flag.String("input").pipe(
    Flag.withDescription(enveloped ? "Reads the tool input as JSON from a file, or from standard input with -." : "Reads the whole input as JSON from a file, or from standard input with -."),
    Flag.optional,
  );
  const intentFlag = Flag.String("intent-id").pipe(Flag.withDescription("Names the intent of this write: a retry with the same id and input sends only if no earlier attempt since the start of the journal could have reached the site."));
  const fieldFlags = Object.fromEntries(fields.map((field) => [field.name, flagOf(field)]));
  const secretFlag = Flag.Boolean(secretWord).pipe(Flag.withDefault(false), Flag.withDescription("Reads the value of a secret step from standard input to its end, for a script with a password manager."));
  const switches: { readonly [name: string]: Flag.Flag<boolean> } = takesStepFlags(rpc) ? { [secretWord]: secretFlag } : {};
  const wayFlag = Flag.String(wayWord).pipe(Flag.withDescription("Picks another way to sign in by its id, one of the ways of the step that --step names."), Flag.optional);
  const words: { readonly [name: string]: Flag.Flag<Option.Option<string>> } = takesStepFlags(rpc) ? { [wayWord]: wayFlag } : {};
  const payloadOf = (input: Option.Option<string>, intentId: Option.Option<string>, flagged: Flagged) =>
    Effect.gen(function* () {
      const read = Option.isSome(input) ? Option.some(yield* inputFrom(input.value)) : Option.none<Schema.Json>();
      if (enveloped) return { ...(yield* fromFlags(flagged)), ...optionalField("input", read), ...optionalField("intentId", intentId) };
      if (Option.isSome(read) && flagged.length > 0) return yield* invalid("Give the input either with --input or with field flags.");
      return Option.isSome(read) ? read.value : yield* fromFlags(flagged);
    });
  const ran = ({ json, input, intentId, switches: switched, words: named, fields: given }: Given) =>
    Effect.gen(function* () {
      const flagged = fields.flatMap((field) => Option.match(given[field.name] ?? Option.none(), { onNone: () => [], onSome: (text) => [[field, text] as const] }));
      const value = yield* payloadOf(input, intentId, flagged);
      const controls = enveloped ? {} : yield* controlsOf(intentId);
      const decoded = yield* decodeInput(value).pipe(Effect.mapError((issue) => new ActionFailed({ error: invalidInputFor(revisionReadOf(rpc))(issue) })));
      const result = yield* call(rpc._tag, decoded, controls, { secretStdin: switched[secretWord] === true, way: Option.getOrUndefined(named[wayWord] ?? Option.none()) }).pipe(Effect.mapError((error) => (isCatalogError(error) ? new ActionFailed({ error }) : error)));
      const encoded = yield* encodeOutput(result).pipe(Effect.mapError(() => new ActionFailed({ error: { _tag: "OutcomeUnknown" } })));
      const report = reported(result, decoded);
      yield* Console.log(json || report === undefined ? shown(encoded, json) : report);
      return exits?.reply(result) ?? 0;
    }).pipe(
      Effect.tapError((failure) => {
        if (json) return Console.log(JSON.stringify({ error: machineError(failure) }));
        return failure instanceof ActionFailed ? Console.error(failureText(failure.error)) : Effect.void;
      }),
      Effect.mapError((failure) => (exits !== undefined && failure instanceof ActionFailed ? new ActionExit({ code: exits.failure }) : failure)),
      Effect.flatMap((code) => (code === 0 ? Effect.void : Effect.fail(new ActionExit({ code })))),
    );
  const run = (given: Given) => Effect.andThen(given.switches[secretWord] === true ? aloneWithSecret(given) : Effect.void, ran(given));
  const journaled = isJournaledAction(rpc);
  const flags = { json: jsonFlag, input: inputFlag, switches, words, fields: fieldFlags };
  const command =
    journaled || enveloped
      ? Command.make(word, { ...flags, intentId: journaled ? intentFlag.pipe(Flag.map(Option.some)) : intentFlag.pipe(Flag.optional) }, run)
      : Command.make(word, flags, (given) => run({ ...given, intentId: Option.none() }));
  return command.pipe(Command.withDescription(Option.getOrElse(Context.getOption(rpc.annotations, OpenRpc.Description), () => pathOf(rpc).join(" "))));
};

type Branch = { readonly leaf: Option.Option<Declared>; readonly children: ReadonlyMap<string, Branch> };

const branchesOf = (rpcs: readonly Declared[], depth: number): ReadonlyMap<string, Branch> => {
  const wordOf = (rpc: Declared) => pathOf(rpc)[depth] ?? rpc._tag;
  return new Map(
    [...new Set(rpcs.map(wordOf))].map((word) => {
      const members = rpcs.filter((rpc) => wordOf(rpc) === word);
      const ends = (rpc: Declared) => pathOf(rpc).length <= depth + 1;
      return [word, { leaf: Option.fromUndefinedOr(members.find(ends)), children: branchesOf(members.filter((rpc) => !ends(rpc)), depth + 1) }];
    }),
  );
};

const third = <E, R>(branches: ReadonlyMap<string, Branch>, call: Call<E, R>) => [...branches].flatMap(([word, { leaf }]) => (Option.isSome(leaf) ? [commandOf(leaf.value, word, call)] : []));

const second = <E, R>(branches: ReadonlyMap<string, Branch>, call: Call<E, R>) =>
  [...branches].map(([word, { leaf, children }]) => (Option.isSome(leaf) ? commandOf(leaf.value, word, call) : Command.make(word).pipe(Command.withSubcommands(third(children, call)))));

type Nouns = { readonly [noun: string]: string };

const first = <E, R>(branches: ReadonlyMap<string, Branch>, call: Call<E, R>, nouns: Nouns) =>
  [...branches].map(([word, { leaf, children }]) => (Option.isSome(leaf) ? commandOf(leaf.value, word, call) : Command.make(word).pipe(Command.withSubcommands(second(children, call)), Command.withDescription(nouns[word] ?? word))));

export const actionCommands = <Rpcs extends Declared, E, R>(group: RpcGroup.RpcGroup<Rpcs>, call: Call<E, R>, nouns: Nouns = {}) =>
  first(branchesOf([...group.requests.values()].filter((rpc) => entriesOf(rpc).includes("cli")), 0), call, nouns);
