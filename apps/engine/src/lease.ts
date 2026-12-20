import { type AppChromeExecutor, bindAppChrome } from "@ownmcp/browser/executor";
import { locate } from "@ownmcp/browser/locator";
import { processTable } from "@ownmcp/browser/processes";
import { accountLayout, accountLayouts, clearLeftovers, type Layout, legacyLayout, type ProcessTable, readRecord, settledRows } from "@ownmcp/browser/profile";
import { type Generation, generation } from "@ownmcp/browser/supervisor";
import { type Executor, type ExecutorFailure, type LeaseFailure, SessionUnavailable } from "@ownmcp/core/executor";
import { compileRecipe } from "@ownmcp/core/recipe";
import { Clock, Deferred, Duration, Effect, Exit, Layer, Option, Result, Schema, Scope } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { AccountSource, Recipes } from "./accounts.ts";
import { AccountLease } from "./dispatch.ts";

export type Tab = { readonly origin: string; readonly subject: string; readonly evaluate: (expression: string) => Effect.Effect<unknown, SessionUnavailable> };

export type SignIn = (tab: Tab) => Effect.Effect<void, SessionUnavailable>;

type Chrome = { readonly generation: Generation; readonly executors: ReadonlyMap<string, Executor>; readonly end: Effect.Effect<void> };

const Created = Schema.Struct({ targetId: Schema.String });
const Attached = Schema.Struct({ sessionId: Schema.String });
const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });

const loadWithin = Duration.seconds(10);

const recoverWithin = Duration.seconds(1);

const recovered = (layout: Layout, name: string, rows: ProcessTable, fresh: ProcessTable, deadline: number) =>
  Effect.matchEffect(
    Effect.flatMap(Clock.currentTimeMillis, (now) => clearLeftovers(layout, process.platform, rows, Duration.millis(Math.max(0, deadline - now)), Duration.zero, fresh)),
    {
      onFailure: (failure) => Effect.logWarning(`chrome of ${name} not recovered: ${failure._tag}, ${failure._tag === "ProfileHeld" ? failure.reason : failure.detail}`),
      onSuccess: (ended) => (ended === 0 ? Effect.void : Effect.logInfo(`chrome of ${name} recovered: ${ended} processes ended`)),
    },
  );

const tabOn = (chrome: Generation, origin: string, unavailable: SessionUnavailable) =>
  Effect.gen(function* () {
    const { targetId } = yield* Effect.flatMap(chrome.call("Target.createTarget", { url: `${origin}/`, background: true }), Schema.decodeUnknownEffect(Created));
    const { sessionId } = yield* Effect.flatMap(chrome.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Attached));
    const evaluate = (expression: string) =>
      Effect.map(Effect.flatMap(chrome.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId), Schema.decodeUnknownEffect(Evaluated)), ({ result }) => result.value);
    const loaded = Effect.orElseSucceed(evaluate(`document.readyState === "complete" && location.origin === ${JSON.stringify(origin)}`), () => false);
    const ready = yield* Effect.timeoutOption(
      Effect.gen(function* () {
        while ((yield* loaded) !== true) yield* Effect.sleep(Duration.millis(100));
      }),
      loadWithin,
    );
    if (Option.isNone(ready)) return yield* unavailable;
    return { targetId, evaluate: (expression: string) => Effect.mapError(evaluate(expression), () => unavailable) };
  }).pipe(Effect.mapError(() => unavailable));

export const layerChromeLease = (data: string, signIn: SignIn = () => Effect.void, table: ProcessTable = processTable()) =>
  Layer.effect(AccountLease)(
    Effect.gen(function* () {
      const layouts: ReadonlyArray<readonly [Layout, string]> = [...(yield* accountLayouts(data)).map((layout) => [layout, `account ${layout.account}`] as const), [legacyLayout(data), "the legacy profile"]];
      const recorded = yield* Effect.filter(layouts, ([layout]) => Effect.map(readRecord(layout), Option.isSome));
      const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(recoverWithin);
      const rows = yield* Effect.cached(settledRows(process.platform, recorded.map(([layout]) => layout), recoverWithin, table));
      for (const [layout, name] of recorded) yield* recovered(layout, name, rows, table, deadline);
      const source = yield* AccountSource;
      const recipes = yield* Recipes;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const lifetime = yield* Effect.scope;
      const chromes = new Map<string, Deferred.Deferred<Chrome, LeaseFailure>>();
      const live = new Map<string, Generation>();

      const probesOf = (account: string) =>
        Effect.gen(function* () {
          const unavailable = new SessionUnavailable({ account });
          const enrolled = (yield* source.current).find((held) => held.account === account);
          const recipe = enrolled === undefined ? Option.none() : recipes.of(enrolled.integration);
          if (enrolled === undefined || Option.isNone(recipe)) return yield* unavailable;
          return yield* Effect.forEach([...recipe.value.origins.keys()], (origin) =>
            Effect.gen(function* () {
              const subject = enrolled.bindings.find((binding) => binding.origin === origin)?.subject;
              const compiled = compileRecipe(recipe.value, { account, device: source.device, generation: 0, subject });
              if (Result.isFailure(compiled)) return yield* Effect.die(new Error(`The recipe of ${recipe.value.document.id} does not compile: ${compiled.failure._tag}.`));
              const proof = compiled.success.probes[origin];
              if (proof === undefined) return yield* Effect.die(new Error(`The recipe of ${recipe.value.document.id} declares no probe for ${origin}.`));
              return { origin, subject, proof };
            }),
          );
        });

      const watched = (executor: AppChromeExecutor, end: Effect.Effect<void>): Executor => {
        const ending = <A>(effect: Effect.Effect<A, ExecutorFailure>) => Effect.tapError(effect, (failure) => (failure._tag === "SessionChanged" ? Effect.asVoid(Effect.forkIn(end, lifetime)) : Effect.void));
        return { prepare: (request) => ending(executor.prepare(request)), read: (request) => ending(executor.read(request)), write: (request) => ending(executor.write(request)) };
      };

      const started = (account: string, made: Deferred.Deferred<Chrome, LeaseFailure>) =>
        Effect.gen(function* () {
          const unavailable = new SessionUnavailable({ account });
          const bindings = yield* probesOf(account);
          const { executable } = yield* Effect.mapError(locate, () => unavailable);
          const scope = yield* Scope.fork(lifetime, "sequential");
          let launched: Generation | undefined;
          yield* Scope.addFinalizer(
            scope,
            Effect.suspend(() =>
              launched === undefined ? Effect.void : Effect.flatMap(launched.stopped, ({ step, resolved }) => Effect.logInfo(`chrome of account ${account} stopped at step ${step}${resolved ? "" : ", processes left"}`)),
            ),
          );
          return yield* Effect.gen(function* () {
            const chrome = yield* generation({ executable, layout: accountLayout(data, account), admission: Effect.void }).pipe(
              Scope.provide(scope),
              Effect.tapError((failure) => Effect.logWarning(`chrome of account ${account} not started: ${failure._tag}`)),
              Effect.mapError(() => unavailable),
            );
            launched = chrome;
            const retired = yield* Effect.cached(
              Effect.uninterruptible(
                Effect.andThen(
                  Scope.close(scope, Exit.void),
                  Effect.sync(() => {
                    if (chromes.get(account) === made) chromes.delete(account);
                  }),
                ),
              ),
            );
            const end = Effect.andThen(
              Effect.sync(() => {
                if (live.get(account) === chrome) live.delete(account);
              }),
              retired,
            );
            const current = Effect.sync(() => Option.fromUndefinedOr(live.get(account)));
            const executors = new Map<string, Executor>();
            for (const { origin, subject, proof } of bindings) {
              const tab = yield* tabOn(chrome, origin, unavailable);
              if (subject === undefined) continue;
              yield* signIn({ origin, subject, evaluate: tab.evaluate });
              executors.set(origin, watched(yield* bindAppChrome({ generation: chrome, current, target: tab.targetId, account, subject, origin, proof }), end));
            }
            live.set(account, chrome);
            yield* Effect.forkIn(Effect.andThen(chrome.ended, end), lifetime);
            return { generation: chrome, executors, end } satisfies Chrome;
          }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const chromeOf = (account: string): Effect.Effect<Chrome, LeaseFailure> =>
        Effect.suspend(() => {
          const known = chromes.get(account);
          const ready = (made: Deferred.Deferred<Chrome, LeaseFailure>) =>
            Effect.flatMap(Deferred.await(made), (chrome) => (live.get(account) === chrome.generation ? Effect.succeed(chrome) : Effect.andThen(chrome.end, chromeOf(account))));
          if (known !== undefined) return ready(known);
          const made = Deferred.makeUnsafe<Chrome, LeaseFailure>();
          chromes.set(account, made);
          const start = Effect.flatMap(Effect.exit(started(account, made)), (exit) =>
            Effect.andThen(
              Effect.sync(() => {
                if (Exit.isFailure(exit) && chromes.get(account) === made) chromes.delete(account);
              }),
              Deferred.done(made, exit),
            ),
          );
          return Effect.andThen(Effect.forkIn(start, lifetime), ready(made));
        });

      return {
        leaseOf: (account) => ({
          acquire: (origin) => Effect.flatMap(chromeOf(account), (chrome) => Option.match(Option.fromUndefinedOr(chrome.executors.get(origin)), { onNone: () => Effect.fail(new SessionUnavailable({ account })), onSome: Effect.succeed })),
        }),
      };
    }),
  );
