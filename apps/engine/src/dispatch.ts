import { ChromeRefused } from "@ownmcp.dev/browser/errors";
import { type Controls, readControlProperties } from "@ownmcp.dev/contracts/controls";
import { CatalogError, type ToolResultError } from "@ownmcp.dev/contracts/errors";
import { markOf } from "@ownmcp.dev/core/account";
import { type Binding, type Dispatched, type DispatcherOf, layerDispatch, makeSession, type Settings, SettingsUnavailable, type WhileOpen } from "@ownmcp.dev/core/dispatcher";
import { AccountMarked, AccountPaused, ConnectionReplaced, type Cooldown, ExecutorLease, RecipeWithdrawn, type SessionRequest, type SessionUnavailable } from "@ownmcp.dev/core/executor";
import { type Authorities, authorize, type Fenced, grantDenied, idOf, resourceLevel, type Scope as CallerScope, scopeOf } from "@ownmcp.dev/core/grant";
import type { Journal } from "@ownmcp.dev/core/journal";
import { said } from "@ownmcp.dev/core/log";
import { MirrorAnswers } from "@ownmcp.dev/core/mirror-answers";
import { MirrorPages } from "@ownmcp.dev/core/mirror-pages";
import { compileRecipe, type CompiledTools } from "@ownmcp.dev/core/recipe";
import type { JsonObject, ToolDefinition } from "@ownmcp.dev/core/tool";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Clock, Context, Deferred, type Duration, Effect, Exit, Fiber, type JsonSchema, Layer, Logger, Option, References, Result, Scheduler, Schema, SchemaRepresentation, Scope, Semaphore } from "effect";
import { AccountTurns } from "./account-turns.ts";
import { AccountRegistry, AccountSource, type Enrolled, Installed, Recipes } from "./accounts.ts";
import { ConnectionLimit } from "./log.ts";
import { type Offer, Offered } from "./offered.ts";
import { DispatchJournal } from "./platform.ts";
import { connectionFor, fencedFor, fencedOverKnown, principalFor } from "./policy.ts";
import { SettingsStores } from "./settings.ts";
import type { Caller, Connection } from "./profiles.ts";
import { viewsOf, withView } from "./views.ts";

export class NoSignIn extends Schema.TaggedError<NoSignIn>()("NoSignIn", { account: Schema.String }) {}

export class WindowOpen extends Schema.TaggedError<WindowOpen>()("WindowOpen", { account: Schema.String }) {}

export class ChromeMissing extends Schema.TaggedError<ChromeMissing>()("ChromeMissing", { account: Schema.String, reason: ChromeRefused.fields.reason }) {}

export class FolderKept extends Schema.TaggedError<FolderKept>()("FolderKept", { account: Schema.String }) {}

export class SignInPaused extends Schema.TaggedError<SignInPaused>()("SignInPaused", { error: CatalogError }) {}

export type SignInPause = {
  readonly over: Effect.Effect<void, SignInPaused>;
  readonly begins: Effect.Effect<Cooldown>;
  readonly at: (origin: string) => Pick<SessionRequest, "unpaused" | "heard">;
};

export const noPause: SignInPause = { over: Effect.void, begins: Effect.never, at: () => ({}) };

export type WindowFailure = NoSignIn | WindowOpen | ChromeMissing | SessionUnavailable | SignInPaused;

export type WindowEnd = "personClosed" | "engineClosed" | "scopeClosed" | "chromeEnded" | "chromeSilent";

export type SignInRefusal = { readonly _tag: "Denied" } | ({ readonly _tag: "Throttled" } & Cooldown);

export type SignInWindow = { readonly ended: Effect.Effect<WindowEnd>; readonly asksNoMore: Effect.Effect<SignInRefusal | undefined>; readonly raise: Effect.Effect<void> };

export type SignInReport =
  | { readonly _tag: "Subject"; readonly subject: string }
  | { readonly _tag: "SignedOut" | "Checkpoint" | "NoSubject" | "Changed" }
  | SignInRefusal;

export class AccountLease extends Context.Service<
  AccountLease,
  {
    readonly leaseOf: (account: string) => ExecutorLease["Service"];
    readonly window: (account: string, origin: string, pause?: SignInPause) => Effect.Effect<SignInWindow, WindowFailure, Scope.Scope>;
    readonly identify: (account: string, pause?: SignInPause) => Effect.Effect<ReadonlyMap<string, SignInReport>, NoSignIn | SessionUnavailable>;
    readonly forget: (account: string) => Effect.Effect<void, FolderKept | SessionUnavailable>;
    readonly rest: (account: string) => Effect.Effect<void>;
    readonly retire: (account: string) => Effect.Effect<void>;
    readonly renew: (accounts: ReadonlyArray<string>, change?: () => void, within?: Duration.Duration) => Effect.Effect<void>;
    readonly fork: <A, E>(account: string, work: Effect.Effect<A, E>) => Effect.Effect<Fiber.Fiber<A, E>>;
  }
>()("ownmcp/engine/AccountLease") {}

export type PlatformCall = { readonly tool: string; readonly account?: string; readonly input: Schema.JsonObject; readonly controls: Controls };

type Platform = {
  readonly call: (call: PlatformCall, caller: Caller) => Effect.Effect<Dispatched, ToolResultError>;
  readonly definitionOf: (tool: string) => Effect.Effect<Option.Option<ToolDefinition>>;
  readonly refusalOf: (call: Pick<PlatformCall, "tool" | "account">, caller: Caller) => Effect.Effect<ToolResultError>;
};

export const PlatformDispatcher = Context.Reference<Platform>("ownmcp/engine/PlatformDispatcher", {
  defaultValue: () => ({ call: () => Effect.fail(grantDenied), definitionOf: () => Effect.succeedNone, refusalOf: () => Effect.succeed(grantDenied) }),
});

const storeLocked: ToolResultError = { _tag: "StoreLocked" };

const recipeRemoved: ToolResultError = { _tag: "RecipeRemoved" };

const compiled = (recipe: CompiledRecipe, account: string, device: string, subject: string | undefined) =>
  Result.match(compileRecipe(recipe, { account, device, generation: 0, subject }), {
    onSuccess: Effect.succeed,
    onFailure: (failure) => Effect.die(said`The recipe does not compile`.because({ _tag: failure._tag })),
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

const knows = (current: Authorities, account: string) => current.accounts.some((resource) => idOf(resource) === account && (!("grant" in current) || resourceLevel(current.grant, resource) !== "none"));

const writes = (current: Authorities, tool: string) => current.tools.some(({ name, effect }) => name === tool && effect === "write");

const selected = (choices: ReadonlyArray<string>, attempted: ReadonlyArray<string>): Effect.Effect<string, ToolResultError> => {
  const [first, ...more] = attempted;
  if (first !== undefined && more.length === 0) return Effect.succeed(first);
  const offered = first === undefined ? choices : choices.filter((account) => attempted.includes(account));
  const [only, ...others] = offered;
  if (only === undefined) return Effect.fail(grantDenied);
  return first === undefined && others.length === 0 ? Effect.succeed(only) : Effect.fail({ _tag: "AccountRequired", choices: offered });
};

type Request = { readonly tool: string; readonly input: Schema.Json };

class SessionClosed extends Schema.TaggedError<SessionClosed>()("SessionClosed", {}) {}

type Kept = { readonly dispatch: (enrolled: Enrolled, recipe: CompiledRecipe, request: Request) => Effect.Effect<Dispatched, ToolResultError | SessionClosed>; readonly close: Effect.Effect<void> };

const callsAtOnce = Number.MAX_SAFE_INTEGER;

const CallConnection = Context.Reference<Connection>("ownmcp/engine/CallConnection", { defaultValue: () => ({ open: () => false, during: (refused) => () => Effect.fail(refused) }) });

const CallRecipe = Context.Reference<CompiledRecipe | undefined>("ownmcp/engine/CallRecipe", { defaultValue: () => undefined });

const ofTheRuntime = [ConnectionLimit, Clock.Clock, Logger.CurrentLoggers, References.MinimumLogLevel, Scheduler.Scheduler] as const;

const inItsOwnFiber = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.flatMap(Effect.forkDetach(work), Fiber.join);

export const layerPlatformDispatcher = Layer.effect(PlatformDispatcher)(
  Effect.gen(function* () {
    const source = yield* AccountSource;
    const { known } = yield* AccountRegistry;
    const offered = yield* Offered;
    const installed = yield* Installed;
    const recipes = yield* Recipes;
    const leases = yield* AccountLease;
    const journals = yield* DispatchJournal;
    const answers = yield* MirrorAnswers;
    const pages = yield* MirrorPages;
    const stores = yield* SettingsStores;
    const turns = yield* AccountTurns;
    const lifetime = yield* Effect.scope;
    const own = yield* Effect.context<never>();
    const policy = yield* Effect.context<Effect.Services<ReturnType<typeof fencedFor>>>();
    const sessions = new Map<string, { readonly connection: number; readonly made: Deferred.Deferred<Kept> }>();

    const open = ({ account, connection }: Enrolled) =>
      Effect.flatMap(source.current, (enrolled): Effect.Effect<void, AccountPaused | ConnectionReplaced> => {
        const held = enrolled.find((row) => row.account === account);
        if (held === undefined || held.paused) return Effect.fail(new AccountPaused({ account }));
        return held.connection === connection ? Effect.void : Effect.fail(new ConnectionReplaced({ account }));
      });

    const called = Effect.flatMap(CallRecipe, (recipe) => (recipe === undefined ? Effect.die(new Error("No recipe is set for this call.")) : Effect.succeed(recipe)));

    const installedFor = (account: string) => Effect.flatMap(called, (recipe) => (recipes.isWithdrawn(recipe) ? Effect.fail(new RecipeWithdrawn({ account })) : Effect.void));

    const unmarked = (account: string) =>
      Effect.flatMap(Effect.orElseSucceed(known, () => []), (rows) => {
        const mark = markOf(rows.find((row) => row.account === account)?.held);
        return mark === undefined ? Effect.void : Effect.fail(new AccountMarked({ account, mark }));
      });

    const opened = (enrolled: Enrolled, scope: CallerScope, rights: { readonly authorities: Fenced; readonly afterSend: Fenced }, journal: Journal) => {
      const { account } = enrolled;
      const settings: Settings = (use) => stores.permitted(account, Effect.flatMap(Effect.mapError(Effect.flatMap(called, ({ document }) => stores.snapshot(account, document.limits)), (error) => new SettingsUnavailable(error._tag === "SqlError" || error._tag === "StorageFull" ? {} : { told: error })), use));
      const whileOpen = turns.whileOpen(account, open(enrolled));
      const inConnection: WhileOpen = (work) => Effect.flatMap(CallConnection, ({ during }) => during(new AccountPaused({ account }))(whileOpen(work)));
      return makeSession(journal, settings, { account, scope, ...rights, whileOpen: inConnection, unmarked: Effect.andThen(installedFor(account), unmarked(account)) }).pipe(
        Effect.provideService(ExecutorLease, { acquire: (origin) => inItsOwnFiber(inConnection(Effect.updateContext(leases.leaseOf(account).acquire(origin), (current: Context.Context<Scope.Scope>) => Context.merge(own, current)))) }),
        Effect.provideService(MirrorAnswers, answers),
        Effect.provideService(MirrorPages, pages),
        Effect.provide(layerDispatch),
        Effect.orDie,
      );
    };

    const bindingsIn = () => {
      const kept = new WeakMap<CompiledRecipe, { readonly signedIn: string; readonly bindings: ToolBindings }>();
      return (enrolled: Enrolled, recipe: CompiledRecipe) =>
        Effect.gen(function* () {
          const signedIn = JSON.stringify(enrolled.bindings);
          const known = kept.get(recipe);
          if (known?.signedIn === signedIn) return known.bindings;
          const bindings = yield* boundFor(enrolled, recipe, source.device);
          kept.set(recipe, { signedIn, bindings });
          return bindings;
        });
    };

    const keptOver = (connection: number, build: Effect.Effect<DispatcherOf, never, Scope.Scope>) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(lifetime, "sequential");
        const dispatcherOf = yield* Scope.provide(build, scope);
        const bindingsOf = bindingsIn();
        const running = yield* Semaphore.make(callsAtOnce);
        let closed = false;
        const dispatch: Kept["dispatch"] = (enrolled, recipe, request) =>
          running.withPermit(
            Effect.suspend((): Effect.Effect<Dispatched, ToolResultError | SessionClosed> => (closed || enrolled.connection !== connection ? Effect.fail(new SessionClosed()) : Effect.flatMap(bindingsOf(enrolled, recipe), (bindings) => dispatcherOf<never>(bindings).dispatch(request)))),
          );
        const close = running.withPermits(callsAtOnce)(Effect.andThen(Effect.sync(() => (closed = true)), Scope.close(scope, Exit.void)));
        return { dispatch, close } satisfies Kept;
      });

    const sessionOf = (key: string, connection: number, build: Effect.Effect<DispatcherOf, never, Scope.Scope>) =>
      Effect.suspend(() => {
        const known = sessions.get(key);
        if (known !== undefined && known.connection >= connection) return Deferred.await(known.made);
        const made = Deferred.makeUnsafe<Kept>();
        sessions.set(key, { connection, made });
        const building = Effect.gen(function* () {
          const former = known === undefined ? undefined : yield* Effect.exit(Deferred.await(known.made));
          if (former !== undefined && Exit.isSuccess(former)) yield* former.value.close;
          return yield* keptOver(connection, build);
        });
        return Effect.andThen(Effect.forkIn(Effect.exit(Effect.onExit(building, (exit) => Deferred.done(made, exit))), lifetime), Deferred.await(made));
      });

    const enrolledFor = (account: string, tool: string) =>
      Effect.gen(function* () {
        const enrolled = (yield* source.current).find((held) => held.account === account);
        const offer = (yield* offered.current).find(({ integration }) => integration === enrolled?.integration);
        if (enrolled === undefined || offer === undefined || Result.isFailure(offer.tools) || !Object.hasOwn(offer.recipe.document.tools, tool)) return yield* Effect.fail(grantDenied);
        return { enrolled, recipe: offer.recipe };
      });

    const accountFor = (tool: string, intentId: string | undefined, scope: CallerScope, fenced: Fenced) =>
      Effect.gen(function* () {
        const { choices, writing } = yield* fenced((current) => Effect.succeed({ choices: [...new Set(choicesOf(current, tool))], writing: writes(current, tool) })).pipe(Effect.catchTag("Expired", () => Effect.fail(storeLocked)));
        if (choices.length === 0) return yield* Effect.fail(grantDenied);
        const attempted = writing && intentId !== undefined ? yield* journals.use((journal) => Effect.orDie(journal.accountsOf(scope, intentId))) : [];
        return yield* selected(choices, attempted);
      });

    const refusalOver = (tool: string, account: string | undefined, everKnown: Fenced, ran?: CompiledRecipe) =>
      Effect.gen(function* () {
        const known = yield* source.known;
        const { usable, shown } = yield* everKnown((current) => Effect.succeed({ usable: choicesOf(current, tool), shown: known.filter((row) => row.account === account && knows(current, row.account)) }));
        const left = known.flatMap(({ state, account }) => (state === "disconnected" || state === "deleting" ? [account] : []));
        const [first, ...others] = left.filter((each) => usable.includes(each) && (account === undefined || each === account));
        if (first !== undefined) return { _tag: "AccountDisconnected", accounts: [first, ...others] } satisfies ToolResultError;
        const removed = shown.find(({ state, integration }) => state !== "deleting" && state !== "erased" && (Option.isNone(installed.integrationOf(integration)) || (ran !== undefined && recipes.isWithdrawn(ran))));
        return removed === undefined ? grantDenied : recipes.missing(removed.integration);
      }).pipe(Effect.orElseSucceed((): ToolResultError => grantDenied));

    const explained =
      (tool: string, account: string | undefined, everKnown: Fenced, ran?: CompiledRecipe) =>
      <A, R>(work: Effect.Effect<A, ToolResultError, R>) =>
        Effect.catchTag(work, "GrantDenied", () => Effect.flatMap(refusalOver(tool, account, everKnown, ran), (refusal) => Effect.fail(refusal)));

    const refusalOf: Platform["refusalOf"] = ({ tool, account }, caller) => Effect.flatMap(Effect.provideContext(fencedOverKnown(caller), policy), (everKnown) => refusalOver(tool, account, everKnown));

    const call = ({ tool, account, input, controls }: PlatformCall, caller: Caller) =>
      Effect.gen(function* () {
        const principal = principalFor(caller);
        if (Result.isFailure(principal)) return yield* Effect.fail(principal.failure);
        const scope = scopeOf(principal.success);
        const afterSend = yield* Effect.provideContext(fencedOverKnown(caller), policy);
        const fenced = yield* Effect.provideContext(fencedFor(caller), policy);
        const connection = yield* Effect.provideContext(connectionFor(caller), policy);
        const chosen = account ?? (yield* accountFor(tool, controls.intentId, scope, fenced).pipe(explained(tool, undefined, afterSend)));
        return yield* journals.use((journal) =>
          Effect.gen(function* () {
            const key = JSON.stringify([chosen, scope, principal.success]);
            const sent = (): Effect.Effect<Dispatched, ToolResultError> =>
              Effect.gen(function* () {
                const { enrolled, recipe } = yield* enrolledFor(chosen, tool);
                const session = yield* sessionOf(key, enrolled.connection, opened(enrolled, scope, { authorities: fenced, afterSend }, journal));
                const reads = recipe.document.tools[tool]?.task.kind !== "tokenThenWrite";
                return yield* session.dispatch(enrolled, recipe, { tool, input: { ...input, ...controls } }).pipe(
                  Effect.provideService(CallConnection, connection),
                  Effect.provideService(CallRecipe, recipe),
                  Effect.updateContext((current: Context.Context<never>) => Context.pick(...ofTheRuntime)(current)),
                  Effect.catchTag("SessionClosed", sent),
                  Effect.filterOrFail(
                    () => !reads || !recipes.isWithdrawn(recipe),
                    () => recipeRemoved,
                  ),
                  explained(tool, chosen, afterSend, recipe),
                );
              });
            return yield* sent();
          }),
        ).pipe(
          explained(tool, chosen, afterSend),
          Effect.mapError((error) => (error._tag === "AccountPaused" && !connection.open() ? grantDenied : error)),
        );
      });

    const definitionOf = (tool: string) => Effect.map(offered.current, (offers) => Option.fromUndefinedOr(definitionsIn(offers).find(({ name }) => name === tool)));

    const platform: Platform = { call, definitionOf, refusalOf };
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
