import { type Controls, readControlProperties } from "@ownmcp/contracts/controls";
import type { ToolResultError } from "@ownmcp/contracts/errors";
import { type Binding, type Dispatched, type DispatcherOf, layerDispatch, makeSession, type Settings, SettingsUnavailable } from "@ownmcp/core/dispatcher";
import { ExecutorLease, type SessionUnavailable } from "@ownmcp/core/executor";
import { type Authorities, authorize, type Fenced, grantDenied, type Scope as CallerScope, scopeOf } from "@ownmcp/core/grant";
import type { Journal } from "@ownmcp/core/journal";
import { MirrorAnswers } from "@ownmcp/core/mirror-answers";
import { MirrorPages } from "@ownmcp/core/mirror-pages";
import { compileRecipe, type CompiledTools } from "@ownmcp/core/recipe";
import type { JsonObject, ToolDefinition } from "@ownmcp/core/tool";
import type { CompiledRecipe } from "@ownmcp/format/document";
import { Context, Deferred, Effect, type JsonSchema, Layer, Option, Result, Schema, SchemaRepresentation, Scope } from "effect";
import { AccountTurns } from "./account-turns.ts";
import { AccountSource, type Enrolled } from "./accounts.ts";
import { type Offer, Offered } from "./offered.ts";
import { DispatchJournal } from "./platform.ts";
import { fencedFor, principalFor } from "./policy.ts";
import { SettingsStores } from "./settings.ts";
import type { Caller } from "./profiles.ts";
import { viewsOf, withView } from "./views.ts";

export class NoSignIn extends Schema.TaggedError<NoSignIn>()("NoSignIn", { account: Schema.String }) {}

export class WindowOpen extends Schema.TaggedError<WindowOpen>()("WindowOpen", { account: Schema.String }) {}

export type WindowFailure = NoSignIn | WindowOpen | SessionUnavailable;

export type WindowEnd = "personClosed" | "scopeClosed" | "chromeEnded";

export type SignInWindow = { readonly ended: Effect.Effect<WindowEnd>; readonly raise: Effect.Effect<void> };

export class AccountLease extends Context.Service<
  AccountLease,
  {
    readonly leaseOf: (account: string) => ExecutorLease["Service"];
    readonly window: (account: string, origin: string) => Effect.Effect<SignInWindow, WindowFailure, Scope.Scope>;
  }
>()("ownmcp/engine/AccountLease") {}

export type PlatformCall = { readonly tool: string; readonly account?: string; readonly input: Schema.JsonObject; readonly controls: Controls };

type Platform = {
  readonly call: (call: PlatformCall, caller: Caller) => Effect.Effect<Dispatched, ToolResultError>;
  readonly definitionOf: (tool: string) => Effect.Effect<Option.Option<ToolDefinition>>;
};

export const PlatformDispatcher = Context.Reference<Platform>("ownmcp/engine/PlatformDispatcher", {
  defaultValue: () => ({ call: () => Effect.fail(grantDenied), definitionOf: () => Effect.succeedNone }),
});

const storeLocked: ToolResultError = { _tag: "StoreLocked" };

const compiled = (recipe: CompiledRecipe, account: string, device: string, subject: string | undefined) =>
  Result.match(compileRecipe(recipe, { account, device, generation: 0, subject }), {
    onSuccess: Effect.succeed,
    onFailure: (failure) => Effect.die(new Error(`The recipe of ${recipe.document.id} does not compile: ${failure._tag}.`)),
  });

type ToolBindings = { readonly [tool: string]: Binding };

const boundFor = (enrolled: Enrolled, recipe: CompiledRecipe, device: string) =>
  Effect.gen(function* () {
    const subjectOf = (origin: string) => enrolled.bindings.find((binding) => binding.origin === origin)?.subject;
    const subjects = [...new Set([...recipe.origins.keys()].map(subjectOf))];
    const bySubject = new Map<string | undefined, CompiledTools>();
    for (const subject of subjects) bySubject.set(subject, yield* compiled(recipe, enrolled.account, device, subject));
    const [first] = bySubject.values();
    if (first === undefined) return yield* Effect.die(new Error(`The recipe of ${recipe.document.id} declares no origin.`));
    const bindings: { [tool: string]: Binding } = {};
    for (const [tool, binding] of Object.entries(first.bindings)) bindings[tool] = bySubject.get(subjectOf(binding.origin))?.bindings[tool] ?? binding;
    return bindings;
  });

const definitionsIn = (offers: ReadonlyArray<Offer>) => offers.flatMap(({ tools }) => (Result.isSuccess(tools) ? tools.success.definitions : []));

const choicesOf = (current: Authorities, tool: string) =>
  current.accounts.flatMap((resource) => (resource.kind === "account" && Result.isSuccess(authorize(current, { tool, account: resource.account })) ? [resource.account] : []));

const selected = (current: Authorities, tool: string): Effect.Effect<string, ToolResultError> => {
  const choices = [...new Set(choicesOf(current, tool))];
  const [only, ...others] = choices;
  if (only === undefined) return Effect.fail(grantDenied);
  return others.length === 0 ? Effect.succeed(only) : Effect.fail({ _tag: "AccountRequired", choices });
};

export const layerPlatformDispatcher = Layer.effect(PlatformDispatcher)(
  Effect.gen(function* () {
    const source = yield* AccountSource;
    const offered = yield* Offered;
    const leases = yield* AccountLease;
    const journals = yield* DispatchJournal;
    const answers = yield* MirrorAnswers;
    const pages = yield* MirrorPages;
    const stores = yield* SettingsStores;
    const turns = yield* AccountTurns;
    const lifetime = yield* Effect.scope;
    const policy = yield* Effect.context<Effect.Services<ReturnType<typeof fencedFor>>>();
    const sessions = new Map<string, Deferred.Deferred<DispatcherOf>>();
    const compiledFor = new WeakMap<CompiledRecipe, Map<string, ToolBindings>>();

    const pausedNow = (account: string) => Effect.map(source.current, (enrolled) => enrolled.some((held) => held.account === account && held.paused));

    const bindingsOf = (enrolled: Enrolled, recipe: CompiledRecipe) =>
      Effect.gen(function* () {
        const kept = compiledFor.get(recipe) ?? new Map<string, ToolBindings>();
        compiledFor.set(recipe, kept);
        const key = JSON.stringify([enrolled.account, enrolled.bindings]);
        const bindings = kept.get(key) ?? (yield* boundFor(enrolled, recipe, source.device));
        kept.set(key, bindings);
        return bindings;
      });

    const opened = (account: string, scope: CallerScope, fenced: Fenced, journal: Journal) => {
      const settings: Settings = (use) => stores.permitted(account, Effect.flatMap(Effect.mapError(stores.snapshot(account), () => new SettingsUnavailable()), use));
      return makeSession(journal, settings, { account, scope, authorities: fenced, whileOpen: turns.whileOpen(account, pausedNow(account)) }).pipe(
        Effect.provideService(ExecutorLease, leases.leaseOf(account)),
        Effect.provideService(MirrorAnswers, answers),
        Effect.provideService(MirrorPages, pages),
        Effect.provide(layerDispatch),
        Effect.orDie,
        Scope.provide(lifetime),
      );
    };

    const sessionOf = (key: string, build: Effect.Effect<DispatcherOf>) =>
      Effect.suspend(() => {
        const known = sessions.get(key);
        if (known !== undefined) return Deferred.await(known);
        const made = Deferred.makeUnsafe<DispatcherOf>();
        sessions.set(key, made);
        return Effect.andThen(Effect.uninterruptible(Effect.flatMap(Effect.exit(build), (exit) => Deferred.done(made, exit))), Deferred.await(made));
      });

    const enrolledFor = (account: string, tool: string) =>
      Effect.gen(function* () {
        const enrolled = (yield* source.current).find((held) => held.account === account);
        const offer = (yield* offered.current).find(({ integration }) => integration === enrolled?.integration);
        if (enrolled === undefined || offer === undefined || Result.isFailure(offer.tools) || !Object.hasOwn(offer.recipe.document.tools, tool)) return yield* Effect.fail(grantDenied);
        return { enrolled, recipe: offer.recipe };
      });

    const call = ({ tool, account, input, controls }: PlatformCall, caller: Caller) =>
      Effect.gen(function* () {
        const principal = principalFor(caller);
        if (Result.isFailure(principal)) return yield* Effect.fail(principal.failure);
        const scope = scopeOf(principal.success);
        const fenced = yield* Effect.provideContext(fencedFor(caller), policy);
        const chosen = account ?? (yield* fenced((current) => selected(current, tool)).pipe(Effect.catchTag("Expired", () => Effect.fail(storeLocked))));
        return yield* journals.use((journal) =>
          Effect.gen(function* () {
            const { enrolled, recipe } = yield* enrolledFor(chosen, tool);
            const bindings = yield* bindingsOf(enrolled, recipe);
            const dispatcherOf = yield* sessionOf(JSON.stringify([chosen, scope, principal.success]), opened(chosen, scope, fenced, journal));
            return yield* dispatcherOf<never>(bindings).dispatch({ tool, input: { ...input, ...controls } });
          }),
        );
      });

    const definitionOf = (tool: string) => Effect.map(offered.current, (offers) => Option.fromUndefinedOr(definitionsIn(offers).find(({ name }) => name === tool)));

    const platform: Platform = { call, definitionOf };
    return platform;
  }),
);

const objectRooted = (codec: Schema.Top, document: JsonSchema.JsonSchema): codec is Schema.Codec<unknown, JsonObject> => document["type"] === "object";

const withProperties = <T extends ToolDefinition>(definition: T, added: JsonObject) =>
  Effect.gen(function* () {
    const { dialect, schema, definitions } = Schema.toJsonSchemaDocument(definition.input, { onExcessProperty: "error" });
    const properties = schema["properties"];
    const published = { ...schema, properties: { ...(typeof properties === "object" && properties !== null ? properties : {}), ...added } };
    const input = SchemaRepresentation.fromJsonSchemaDocument({ dialect, schema: published, definitions });
    if (!objectRooted(input, published)) return yield* Effect.die(new Error(`The input of the tool ${definition.name} is no object.`));
    const tool: T = { ...definition, input };
    return tool;
  });

const selectable = (definition: ToolDefinition) => withProperties(definition, { account: { type: "string" }, ...(definition.annotations.readOnlyHint ? readControlProperties : {}) });

export const withoutAccount = <T extends ToolDefinition>(definition: T) => Effect.map(withProperties(definition, { account: false }), ({ input }): T => ({ ...definition, advertised: input }));

export const platformDefinitions = Effect.gen(function* () {
  const offers = yield* (yield* Offered).current;
  const refused = offers.flatMap(({ integration, tools }) => (Result.isFailure(tools) ? [{ integration, reason: tools.failure }] : []));
  const served = offers.filter(({ tools }) => Result.isSuccess(tools));
  const published = served.flatMap((offer) => definitionsIn([offer]).map((definition) => ({ recipe: offer.recipe, definition: withView(offer.recipe)(definition) })));
  const refusedViews = served.flatMap(({ integration, recipe }) => viewsOf(recipe).refused.map((view) => ({ integration, ...view })));
  const tools = yield* Effect.forEach(published, ({ recipe, definition }) => Effect.map(selectable(definition), (definition) => ({ recipe, definition })));
  return { tools, refused, refusedViews };
});
