import { Wanted } from "@ownmcp.dev/actions/registry";
import { ChromeRefused } from "@ownmcp.dev/browser/errors";
import type { Generation } from "@ownmcp.dev/browser/supervisor";
import type { AttemptRequest } from "@ownmcp.dev/contracts/attempt";
import { type Controls, readControlProperties } from "@ownmcp.dev/contracts/controls";
import { CatalogError, type ToolResultError } from "@ownmcp.dev/contracts/errors";
import { markOf } from "@ownmcp.dev/core/account";
import { type Dispatched, layerDispatch, type Settings, SettingsUnavailable, type WhileOpen } from "@ownmcp.dev/core/dispatcher";
import { AccountMarked, AccountPaused, ConnectionReplaced, type Cooldown, ExecutorLease, type LeaseCheck, type LeaseFailure, RecipeWithdrawn, type SessionRequest, type SessionUnavailable } from "@ownmcp.dev/core/executor";
import { type Authorities, authorize, type Fenced, grantDenied, idOf, resourceLevel, type Scope as CallerScope, scopeOf } from "@ownmcp.dev/core/grant";
import type { Journal } from "@ownmcp.dev/core/journal";
import { MirrorAnswers } from "@ownmcp.dev/core/mirror-answers";
import { MirrorPages } from "@ownmcp.dev/core/mirror-pages";
import type { JsonObject, ToolDefinition } from "@ownmcp.dev/core/tool";
import { Clock, Context, Deferred, type Duration, Effect, Exit, Fiber, type JsonSchema, Layer, Logger, Option, References, Result, Scheduler, Schema, SchemaRepresentation, Scope, Semaphore } from "effect";
import { AccountTurns } from "./account-turns.ts";
import { AccountRegistry, AccountSource, type Enrolled, Installed, Recipes } from "./accounts.ts";
import { ConnectionLimit } from "./log.ts";
import { type DispatcherFor, type Offer, Offered, type Provider, type ProviderDispatcher, type WriteAt } from "./offered.ts";
import { DispatchJournal } from "./platform.ts";
import { connectionFor, fencedFor, fencedOverKnown, principalFor } from "./policy.ts";
import { SettingsStores } from "./settings.ts";
import type { Caller, Connection } from "./profiles.ts";
import type { SitePlace } from "./site-profiles.ts";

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

export type TabRules = { readonly opens: (address: string) => boolean; readonly shows: (address: string) => boolean };

export type RecordingStanding = "signedIn" | "signedOut" | "unknown" | "none" | "otherAccount";

export type RecordedPage = { readonly address: string; readonly origin: string | undefined; readonly isEmpty: boolean };

export type RecordingTab = {
  readonly page: Effect.Effect<RecordedPage, SessionUnavailable>;
  readonly standing: Effect.Effect<RecordingStanding>;
  readonly generation: Generation;
  readonly current: Effect.Effect<Option.Option<Pick<Generation, "directory">>>;
  readonly target: string;
  readonly refused: Effect.Effect<ReadonlyArray<string>>;
  readonly gone: Effect.Effect<void>;
};

export type PageLoads = (origin: string) => Effect.Effect<void>;

export type PersonAnswer = { readonly report: SignInReport | undefined; readonly known: string | undefined; readonly isSameSignIn: boolean };

export type PersonAnswers = ReadonlyMap<string, PersonAnswer>;

export type PersonDoubt = { readonly settled: Effect.Effect<void> };

export type RecordingLease = {
  readonly holdsSignIn: Effect.Effect<boolean>;
  readonly doubt: Effect.Effect<PersonDoubt | undefined>;
  readonly doubted: Effect.Effect<void>;
  readonly answers: (loads: PageLoads) => Effect.Effect<PersonAnswers, LeaseFailure>;
  readonly tab: (rules: TabRules) => Effect.Effect<RecordingTab, LeaseFailure, Scope.Scope>;
  readonly show: (address: string) => Effect.Effect<Pick<SignInWindow, "ended" | "raise">, WindowFailure, Scope.Scope>;
};

export class AccountLease extends Context.Service<
  AccountLease,
  {
    readonly leaseOf: (account: string) => ExecutorLease["Service"];
    readonly window: (account: string, origin: string, pause?: SignInPause) => Effect.Effect<SignInWindow, WindowFailure, Scope.Scope>;
    readonly recording: (account: string) => Effect.Effect<RecordingLease, SessionUnavailable, Scope.Scope>;
    readonly siteRecording: (site: SitePlace) => Effect.Effect<RecordingLease, SessionUnavailable, Scope.Scope>;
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
  readonly check: (attempt: AttemptRequest, caller: Caller) => Effect.Effect<void, CatalogError>;
};

export const PlatformDispatcher = Context.Reference<Platform>("ownmcp/engine/PlatformDispatcher", {
  defaultValue: () => ({ call: () => Effect.fail(grantDenied), definitionOf: () => Effect.succeedNone, refusalOf: () => Effect.succeed(grantDenied), check: () => Effect.fail(grantDenied) }),
});

const storeLocked: ToolResultError = { _tag: "StoreLocked" };

const recipeRemoved: ToolResultError = { _tag: "RecipeRemoved" };

const definitionsIn = (offers: ReadonlyArray<Offer>) => offers.flatMap(({ tools }) => Result.getOrElse(tools, () => []));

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

const readsAsNotSent: ReadonlyArray<ToolResultError["_tag"]> = ["NetworkUnavailable", "UpstreamChanged", "RequestDenied", "DeviceBusy", "AttemptRejected"];

type Ask = (dispatcher: ProviderDispatcher) => Effect.Effect<Dispatched, ToolResultError>;

class SessionClosed extends Schema.TaggedError<SessionClosed>()("SessionClosed", {}) {}

type Kept = { readonly dispatch: (enrolled: Enrolled, provider: Provider, ask: Ask) => Effect.Effect<Dispatched, ToolResultError | SessionClosed>; readonly close: Effect.Effect<void> };

const callsAtOnce = Number.MAX_SAFE_INTEGER;

const CallConnection = Context.Reference<Connection>("ownmcp/engine/CallConnection", { defaultValue: () => ({ open: () => false, during: (refused) => () => Effect.fail(refused) }) });

const CallRecipe = Context.Reference<Offer | undefined>("ownmcp/engine/CallRecipe", { defaultValue: () => undefined });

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

    const called = Effect.flatMap(CallRecipe, (offer) => (offer === undefined ? Effect.die(new Error("No recipe is set for this call.")) : Effect.succeed(offer)));

    const installedFor = (account: string) => Effect.flatMap(called, ({ isWithdrawn }) => (isWithdrawn() ? Effect.fail(new RecipeWithdrawn({ account })) : Effect.void));

    const unmarked = (account: string) =>
      Effect.flatMap(Effect.orElseSucceed(known, () => []), (rows) => {
        const mark = markOf(rows.find((row) => row.account === account)?.held);
        return mark === undefined ? Effect.void : Effect.fail(new AccountMarked({ account, mark }));
      });

    const opened = (enrolled: Enrolled, { session }: Provider, scope: CallerScope, rights: { readonly authorities: Fenced; readonly afterSend: Fenced }, journal: Journal) => {
      const { account } = enrolled;
      const settings: Settings = (use) => stores.permitted(account, Effect.flatMap(Effect.mapError(Effect.flatMap(called, ({ provider }) => stores.snapshot(account, provider.limits)), (error) => new SettingsUnavailable(error._tag === "SqlError" || error._tag === "StorageFull" ? {} : { told: error })), use));
      const whileOpen = turns.whileOpen(account, open(enrolled));
      const inConnection: WhileOpen = (work) => Effect.flatMap(CallConnection, ({ during }) => during(new AccountPaused({ account }))(whileOpen(work)));
      const leased = (origin: string, check: LeaseCheck) => Effect.flatMap(called, ({ provider }) => provider.leaseOf(leases, account).acquire(origin, check));
      return session(source.device, journal, settings, { account, scope, ...rights, whileOpen: inConnection, wanted: Effect.flatten(Wanted), unmarked: Effect.andThen(installedFor(account), unmarked(account)) }).pipe(
        Effect.provideService(ExecutorLease, { acquire: (origin, check) => inItsOwnFiber(inConnection(Effect.updateContext(leased(origin, check), (current: Context.Context<Scope.Scope>) => Context.merge(own, current)))) }),
        Effect.provideService(MirrorAnswers, answers),
        Effect.provideService(MirrorPages, pages),
        Effect.provide(layerDispatch),
        Effect.orDie,
      );
    };

    const keptOver = (connection: number, build: Effect.Effect<DispatcherFor, never, Scope.Scope>) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(lifetime, "sequential");
        const dispatcherFor = yield* Scope.provide(build, scope);
        const running = yield* Semaphore.make(callsAtOnce);
        let closed = false;
        const dispatch: Kept["dispatch"] = (enrolled, provider, ask) =>
          running.withPermit(
            Effect.suspend((): Effect.Effect<Dispatched, ToolResultError | SessionClosed> => (closed || enrolled.connection !== connection ? Effect.fail(new SessionClosed()) : Effect.flatMap(dispatcherFor(provider, enrolled), ask))),
          );
        const close = running.withPermits(callsAtOnce)(Effect.andThen(Effect.sync(() => (closed = true)), Scope.close(scope, Exit.void)));
        return { dispatch, close } satisfies Kept;
      });

    const sessionOf = (key: string, connection: number, build: Effect.Effect<DispatcherFor, never, Scope.Scope>) =>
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
        const offer = (yield* offered.current).find(({ provider }) => provider.id === enrolled?.integration);
        const effect = offer?.provider.tools.find(({ name }) => name === tool)?.effect;
        if (enrolled === undefined || offer === undefined || Result.isFailure(offer.tools) || effect === undefined) return yield* Effect.fail(grantDenied);
        return { enrolled, offer, reads: effect === "read" };
      });

    const accountFor = (tool: string, intentId: string | undefined, scope: CallerScope, fenced: Fenced) =>
      Effect.gen(function* () {
        const { choices, writing } = yield* fenced((current) => Effect.succeed({ choices: [...new Set(choicesOf(current, tool))], writing: writes(current, tool) })).pipe(Effect.catchTag("Expired", () => Effect.fail(storeLocked)));
        if (choices.length === 0) return yield* Effect.fail(grantDenied);
        const attempted = writing && intentId !== undefined ? yield* journals.use((journal) => Effect.orDie(journal.accountsOf(scope, intentId))) : [];
        return yield* selected(choices, attempted);
      });

    const refusalOver = (tool: string, account: string | undefined, everKnown: Fenced, ran?: Offer) =>
      Effect.gen(function* () {
        const known = yield* source.known;
        const { usable, shown } = yield* everKnown((current) => Effect.succeed({ usable: choicesOf(current, tool), shown: known.filter((row) => row.account === account && knows(current, row.account)) }));
        const left = known.flatMap(({ state, account }) => (state === "disconnected" || state === "deleting" ? [account] : []));
        const [first, ...others] = left.filter((each) => usable.includes(each) && (account === undefined || each === account));
        if (first !== undefined) return { _tag: "AccountDisconnected", accounts: [first, ...others] } satisfies ToolResultError;
        const removed = shown.find(({ state, integration }) => state !== "deleting" && state !== "erased" && (Option.isNone(installed.integrationOf(integration)) || ran?.isWithdrawn() === true));
        return removed === undefined ? grantDenied : recipes.missing(removed.integration);
      }).pipe(Effect.orElseSucceed((): ToolResultError => grantDenied));

    const explained =
      (tool: string, account: string | undefined, everKnown: Fenced, ran?: Offer) =>
      <A, R>(work: Effect.Effect<A, ToolResultError, R>) =>
        Effect.catchTag(work, "GrantDenied", () => Effect.flatMap(refusalOver(tool, account, everKnown, ran), (refusal) => Effect.fail(refusal)));

    const refusalOf: Platform["refusalOf"] = ({ tool, account }, caller) => Effect.flatMap(Effect.provideContext(fencedOverKnown(caller), policy), (everKnown) => refusalOver(tool, account, everKnown));

    const actingFor = (caller: Caller) =>
      Effect.gen(function* () {
        const principal = principalFor(caller);
        if (Result.isFailure(principal)) return yield* Effect.fail(principal.failure);
        const scope = scopeOf(principal.success);
        const afterSend = yield* Effect.provideContext(fencedOverKnown(caller), policy);
        const fenced = yield* Effect.provideContext(fencedFor(caller), policy);
        const connection = yield* Effect.provideContext(connectionFor(caller), policy);
        const wanted = yield* Wanted;
        return { principal: principal.success, scope, fenced, afterSend, connection, wanted };
      });

    const asked = ({ principal, scope, fenced, afterSend, connection, wanted }: Effect.Success<ReturnType<typeof actingFor>>, tool: string, account: string, journal: Journal, ask: Ask) => {
      const key = JSON.stringify([account, scope, principal]);
      const sent = (): Effect.Effect<Dispatched, ToolResultError> =>
        Effect.gen(function* () {
          const { enrolled, offer, reads } = yield* enrolledFor(account, tool);
          const session = yield* sessionOf(key, enrolled.connection, opened(enrolled, offer.provider, scope, { authorities: fenced, afterSend }, journal));
          return yield* session.dispatch(enrolled, offer.provider, ask).pipe(
            Effect.provideService(CallConnection, connection),
            Effect.provideService(Wanted, wanted),
            Effect.provideService(CallRecipe, offer),
            Effect.updateContext((current: Context.Context<never>) => Context.pick(...ofTheRuntime)(current)),
            Effect.catchTag("SessionClosed", sent),
            Effect.filterOrFail(
              () => !reads || !offer.isWithdrawn(),
              () => recipeRemoved,
            ),
            explained(tool, account, afterSend, offer),
          );
        });
      return sent().pipe(
        explained(tool, account, afterSend),
        Effect.mapError((error) => (error._tag === "AccountPaused" && !connection.open() ? grantDenied : error)),
      );
    };

    const call = ({ tool, account, input, controls }: PlatformCall, caller: Caller) =>
      Effect.gen(function* () {
        const acting = yield* actingFor(caller);
        const { scope, fenced, afterSend } = acting;
        const chosen = account ?? (yield* accountFor(tool, controls.intentId, scope, fenced).pipe(explained(tool, undefined, afterSend)));
        return yield* journals.use((journal) => asked(acting, tool, chosen, journal, ({ dispatch }) => dispatch({ tool, input: { ...input, ...controls } })));
      });

    const attemptIn = (journal: Journal, scope: CallerScope, request: AttemptRequest) =>
      request.attemptId === undefined
        ? Effect.map(journal.attemptByIntent(request.account, scope, request.intentId), Option.map((found) => ({ ...found, account: request.account })))
        : Effect.map(journal.attemptInScope(scope, request.attemptId), Option.map((found) => ({ ...found, id: request.attemptId })));

    const lookupOf = (write: WriteAt) =>
      Effect.map(source.known, (rows) => {
        const row = rows.find((held) => held.account === write.account && held.state !== "deleting" && held.state !== "erased");
        return row === undefined ? undefined : Option.getOrUndefined(installed.integrationOf(row.integration))?.lookup?.(write);
      });

    const check: Platform["check"] = (request, caller) =>
      Effect.gen(function* () {
        const acting = yield* actingFor(caller);
        yield* journals.use((journal) =>
          Effect.gen(function* () {
            const found = Option.getOrUndefined(yield* Effect.orDie(attemptIn(journal, acting.scope, request)));
            if (found === undefined || found.tool === null || found.attempt.state !== "maybe_committed") return;
            const { id, tool, account } = found;
            const lookup = yield* lookupOf({ tool, account, attempt: id });
            if (lookup === undefined) return;
            const { value } = yield* asked(acting, tool, account, journal, ({ lookUp }) => lookUp(tool, lookup)).pipe(
              Effect.catchIf(({ _tag }) => readsAsNotSent.includes(_tag), ({ _tag }) => Effect.as(Effect.logWarning(`The lookup of a write of account ${account} ended with ${_tag}, so the write stays unclear.`), { value: null })),
            );
            if (value !== null) yield* journal.settle(id, { outcome: "committed", value }, "succeeded").pipe(Effect.catchTag("NotSettleable", () => Effect.void), Effect.orDie);
          }),
        );
      });

    const definitionOf = (tool: string) => Effect.map(offered.current, (offers) => Option.fromUndefinedOr(definitionsIn(offers).find(({ name }) => name === tool)));

    const platform: Platform = { call, definitionOf, refusalOf, check };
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
  const refused = offers.flatMap(({ provider, tools }) => (Result.isFailure(tools) ? [{ integration: provider.id, reason: tools.failure }] : []));
  const served = offers.filter(({ tools }) => Result.isSuccess(tools));
  const published = served.flatMap((offer) => definitionsIn([offer]).map((definition) => ({ provider: offer.provider, definition: offer.provider.withView(definition) })));
  const refusedViews = served.flatMap(({ provider }) => provider.refusedViews().map((view) => ({ integration: provider.id, ...view })));
  const tools = yield* Effect.forEach(published, ({ provider, definition }) => Effect.map(selectable(definition), (definition) => ({ provider, definition })));
  return { tools, refused, refusedViews };
});
