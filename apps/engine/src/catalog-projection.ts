import type { Input } from "@ownmcp.dev/actions/registry";
import { type CatalogError, invalidInput } from "@ownmcp.dev/contracts/errors";
import { calling } from "@ownmcp.dev/core/call-order";
import type { Dispatched } from "@ownmcp.dev/core/dispatcher";
import { type Authorities, listed } from "@ownmcp.dev/core/grant";
import { isJournaled, outputOf, type ToolDefinition } from "@ownmcp.dev/core/tool";
import { Effect, Option, Schema } from "effect";
import { accountsRead } from "./accounts.ts";
import { PlatformDispatcher } from "./dispatch.ts";
import { fencedFor } from "./policy.ts";
import type { Caller } from "./profiles.ts";

const JsonSchemaDocument = Schema.Record(Schema.String, Schema.Json);

export const documentOf = (schema: Schema.Top) => {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  return Effect.orDie(Schema.decodeUnknownEffect(JsonSchemaDocument)(Object.keys(definitions).length === 0 ? root : { ...root, $defs: definitions }));
};

const controlNames = ["account", "intentId", "repeatOf", "fresh"] as const;

const nestedControl = (name: string): CatalogError => ({
  _tag: "InputInvalid",
  details: [{ origin: "core", text: "The tool input takes no account, intentId, repeatOf or fresh; give account, intentId, repeatOf and fresh beside input." }],
  paths: [`/input/${name}`],
});

const intentRequired: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "A write takes an intent id, or repeatOf with the attempt that the user wants sent again." }], paths: ["/intentId"] };

const unknownTool = (tool: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text: "No tool of this name is in catalog list." }, { origin: "caller", text: tool }], paths: ["/tool"] });

const storeLocked: CatalogError = { _tag: "StoreLocked" };

const toolInputOf = (definition: ToolDefinition, input: Schema.JsonObject) =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(definition.input), { onExcessProperty: "error" })(input).pipe(
    Effect.mapError((issue): CatalogError => {
      const refused = invalidInput(issue);
      return { ...refused, paths: (refused.paths ?? []).map((path) => `/input${path}`) };
    }),
  );

const outcomeUnknown: CatalogError = { _tag: "OutcomeUnknown" };

const fittedOutput = (definition: ToolDefinition, { value, attemptId }: Dispatched) =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(outputOf(definition)), { onExcessProperty: "error" })(value).pipe(
    Effect.orDie,
    Effect.catchDefect(() => {
      const defect = new Error(`The tool ${definition.name} returned a value outside its output schema.`);
      return definition.annotations.readOnlyHint && attemptId === undefined ? Effect.die(defect) : Effect.andThen(Effect.logError(defect.message), Effect.fail(outcomeUnknown));
    }),
  );

export const runTool = (caller: Caller, { tool, account, input, intentId, repeatOf, fresh }: Input<"tool call">) =>
  calling(() => Effect.gen(function* () {
    const nested = controlNames.find((name) => Object.hasOwn(input, name));
    if (nested !== undefined) return yield* Effect.fail(nestedControl(nested));
    const platform = yield* PlatformDispatcher;
    const definition = yield* platform.definitionOf(tool);
    if (Option.isNone(definition)) return yield* Effect.andThen(accountsRead, Effect.flatMap(platform.refusalOf({ tool, ...(account === undefined ? {} : { account }) }, caller), (refusal) => Effect.fail(refusal)));
    if (isJournaled(definition.value) && intentId === undefined && repeatOf === undefined) return yield* Effect.fail(intentRequired);
    yield* toolInputOf(definition.value, input);
    const controls = { ...(intentId === undefined ? {} : { intentId }), ...(repeatOf === undefined ? {} : { repeatOf }), ...(fresh === undefined ? {} : { fresh }) };
    const dispatched = yield* platform.call({ tool, ...(account === undefined ? {} : { account }), input, controls }, caller);
    yield* fittedOutput(definition.value, dispatched);
    const { value, attemptId, observation } = dispatched;
    return { result: value, ...(attemptId === undefined ? {} : { attemptId }), ...(observation === undefined ? {} : { observation }) };
  }));

const shownIn = (current: Authorities) => ("grant" in current ? listed(current.grant, current.accounts, current.tools) : current.tools);

const visibleTo = (caller: Caller) =>
  Effect.gen(function* () {
    yield* accountsRead;
    const fenced = yield* fencedFor(caller);
    return yield* fenced((current) => Effect.succeed(shownIn(current))).pipe(Effect.catchTag("Expired", () => Effect.fail(storeLocked)));
  });

export const listTools = (caller: Caller) =>
  Effect.gen(function* () {
    const platform = yield* PlatformDispatcher;
    const described = yield* Effect.forEach(yield* visibleTo(caller), ({ name, integration, effect }) =>
      Effect.flatMap(
        platform.definitionOf(name),
        Option.match({
          onNone: () => Effect.succeed([]),
          onSome: ({ description, input }) => Effect.map(documentOf(input), (schema) => [{ name, integration, description, effect, input: schema }]),
        }),
      ),
    );
    return { tools: described.flat() };
  });

export const callTool = (caller: Caller, request: Input<"catalog call">) =>
  Effect.gen(function* () {
    const visible = yield* visibleTo(caller);
    if (!visible.some(({ name }) => name === request.tool)) return yield* Effect.fail(unknownTool(request.tool));
    return yield* runTool(caller, request);
  });
