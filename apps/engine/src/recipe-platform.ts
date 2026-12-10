import { invalidInput } from "@ownmcp/contracts/errors";
import { type Dispatcher, makeDispatcher, type ReadBinding, type WriteBinding } from "@ownmcp/core/dispatcher";
import { type Executor, SessionExecutor } from "@ownmcp/core/executor";
import { type Answer, MirrorAnswers, type Stored } from "@ownmcp/core/mirror-answers";
import type { CompiledRecipe } from "@ownmcp/format/document";
import { Effect, Layer, Option, Schema, Scope, Semaphore } from "effect";
import type { Digest } from "effect/crypto";
import { Accounts, callerAuthorities, PlatformDispatch, PlatformTools, WriteJournal } from "./admission.ts";
import { Principal } from "./profiles.ts";
import { budgetOf, type RecipeTool } from "./recipe-tools.ts";

type Journal = Parameters<typeof makeDispatcher>[0];

export type ConnectedAccount = { readonly account: string; readonly executor: Executor };

export type RecipePlatform = {
  readonly recipe: CompiledRecipe;
  readonly tools: ReadonlyArray<RecipeTool>;
  readonly journal: Journal;
  readonly accounts: ReadonlyArray<ConnectedAccount>;
};

const isObject = (value: Schema.Json): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const withoutAccount = (input: Schema.Json): Schema.Json => {
  if (!isObject(input)) return input;
  const { account: _account, ...content } = input;
  return content;
};

export const layerMirrorAnswersInMemory = Layer.effect(MirrorAnswers)(
  Effect.sync(() => {
    const held = new Map<string, Stored>();
    const at = (account: string, entity: string, key: string) => JSON.stringify([account, entity, key]);
    return MirrorAnswers.of({
      get: (account, entity, key) => Effect.sync(() => Option.map(Option.fromUndefinedOr(held.get(at(account, entity, key))), ({ body, readAt, epoch }): Answer => ({ body, readAt, epoch }))),
      put: (account, entity, key, answer) => Effect.sync(() => void held.set(at(account, entity, key), answer)),
    });
  }),
);

export const layerRecipePlatform = ({ recipe, tools, journal, accounts }: RecipePlatform) => {
  const integration = recipe.document.id;
  const services = Layer.mergeAll(
    Layer.succeed(Accounts)({ current: Effect.succeed(accounts.map(({ account }) => ({ account, integration }))) }),
    Layer.succeed(PlatformTools)({ current: Effect.succeed(tools.map(({ definition, effect }) => ({ name: definition.name, effect, integration }))) }),
    Layer.succeed(WriteJournal)({ find: () => Effect.succeed(Option.none()) }),
  );
  const dispatch = Layer.effect(PlatformDispatch)(
    Effect.gen(function* () {
      const context = yield* Effect.context<Accounts | PlatformTools | Digest.Digest | MirrorAnswers>();
      const scope = yield* Scope.Scope;
      const budget = budgetOf(recipe);
      const decoders = new Map(tools.map(({ definition }) => [definition.name, Schema.decodeUnknownEffect(Schema.toCodecJson(definition.input), { onExcessProperty: "error" })]));
      const dispatchers = new Map<string, Dispatcher>();
      const lock = Semaphore.makeUnsafe(1);
      const dispatcherFor = (connected: ConnectedAccount, profile: string) =>
        lock.withPermit(
          Effect.gen(function* () {
            const at = JSON.stringify([connected.account, profile]);
            const known = dispatchers.get(at);
            if (known !== undefined) return known;
            const bindings: { readonly [tool: string]: ReadBinding | WriteBinding } = Object.fromEntries(tools.map(({ definition, bindingFor }) => [definition.name, bindingFor(connected.account)]));
            const authorities = Effect.orDie(callerAuthorities.pipe(Effect.provideService(Principal, Option.some(profile)), Effect.provideContext(context)));
            const made = yield* makeDispatcher<never>(journal, budget, bindings, { account: connected.account, scope: profile, authorities }).pipe(
              Scope.provide(scope),
              Effect.provideService(SessionExecutor, connected.executor),
              Effect.provideContext(context),
              Effect.orDie,
            );
            dispatchers.set(at, made);
            return made;
          }),
        );
      return PlatformDispatch.of({
        dispatch: (authority, input) =>
          Effect.gen(function* () {
            const decode = decoders.get(authority.tool);
            const connected = accounts.find(({ account }) => account === authority.account);
            if (decode === undefined || connected === undefined) return yield* Effect.fail({ _tag: "SessionUnavailable" } as const);
            yield* Effect.mapError(decode(input), invalidInput);
            const dispatcher = yield* dispatcherFor(connected, authority.principal.profile);
            return yield* dispatcher.dispatch({ tool: authority.tool, input: withoutAccount(input) });
          }),
      });
    }),
  );
  return Layer.mergeAll(services, dispatch.pipe(Layer.provide(services)));
};
