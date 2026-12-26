import { InstalledChromes, locate } from "@ownmcp/browser/locator";
import type { AccountConnectState, ConnectPhase, RunningConnect } from "@ownmcp/contracts/connect";
import type { CatalogError, InputInvalidReason } from "@ownmcp/contracts/errors";
import { markOf } from "@ownmcp/core/account";
import { type Attempt, type AttemptEvent, next } from "@ownmcp/core/connect";
import { asksToWait, cooldownUntil } from "@ownmcp/core/dispatcher";
import { type Cooldown, isSilent } from "@ownmcp/core/executor";
import type { CompiledRecipe } from "@ownmcp/format/document";
import type { Person } from "@ownmcp/mirror/fence";
import { Cause, Clock, Context, DateTime, Deferred, Duration, Effect, Exit, Fiber, Latch, Layer, Option, Result, Schedule, Scope } from "effect";
import { AccountTurns } from "./account-turns.ts";
import { AccountRegistry, type Registered, Recipes } from "./accounts.ts";
import { Candidates } from "./candidates.ts";
import { unknownIntegration } from "./catalog-actions.ts";
import { described, storeLockedBy } from "./daemon.ts";
import { AccountLease, type SignInPause, SignInPaused, type WindowEnd, type WindowFailure } from "./dispatch.ts";
import { DeviceJournal, DeviceStores, FenceStore } from "./platform.ts";
import { isConnected } from "./publication-rule.ts";
import { RecipeRegistry } from "./registry.ts";
import { type Confirmed, forgottenOn, pauseNameOf, type Prepared, type Published, SavedAccounts } from "./saved-accounts.ts";
import { unknownAccount } from "./settings-actions.ts";
import { besideSaved, foundIn, refusedWith, type Reports, type SignInEvidence, type SignInFinding, signInOrigin, strangerRemoved } from "./sign-in-finding.ts";

export type ConnectTarget = { readonly integration: string; readonly label?: string | undefined } | { readonly account: string };

export type Connects = {
  readonly start: (target: ConnectTarget) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly follow: (attempt: string, known?: ConnectPhase) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly present: (attempt: string) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly cancel: (attempt: string) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly running: Effect.Effect<ReadonlyArray<RunningConnect>>;
  readonly ended: (account: string) => Effect.Effect<void>;
  readonly repairs: (account: string) => Effect.Effect<boolean>;
  readonly between: <A, E, R>(integration: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly removed: Effect.Effect<void>;
};

type Event = AttemptEvent<SignInEvidence>;

type Add = { readonly kind: "add"; readonly integration: string; readonly recipe: CompiledRecipe; readonly label: string | undefined };

type Repair = { readonly kind: "repair"; readonly integration: string; readonly recipe: CompiledRecipe; readonly account: string; readonly connection: number; readonly connected: boolean };

type Held = {
  readonly attempt: string;
  readonly target: Add | Repair;
  readonly steps: Deferred.Deferred<Fiber.Fiber<void>>;
  readonly finished: Latch.Latch;
  state: Attempt<SignInEvidence>;
  changed: Latch.Latch;
  endedAt: number;
};

type Way = {
  readonly key: string;
  readonly prepare: Effect.Effect<{ readonly look: boolean }, CatalogError, Scope.Scope>;
  readonly found: (reports: Reports) => Effect.Effect<SignInFinding, CatalogError>;
  readonly publish: (person: Person) => Effect.Effect<Event, CatalogError>;
  readonly event: (event: Event) => Effect.Effect<Event>;
};

const receiptUnavailable: CatalogError = { _tag: "ReceiptUnavailable" };

const limitReached: CatalogError = { _tag: "AccountLimitReached" };

const recipeRemoved: CatalogError = { _tag: "RecipeRemoved" };

const sessionUnavailable: CatalogError = { _tag: "SessionUnavailable", signIn: true };

const chromeSilent: CatalogError = { _tag: "SessionUnavailable", signIn: true, reason: "chromeSilent" };

const networkUnavailable: CatalogError = { _tag: "NetworkUnavailable" };

const refusedAt = (path: string, text: string, reason?: InputInvalidReason): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: [path], ...(reason === undefined ? {} : { reason }) });

const remaining = ({ account, held }: Registered) => {
  if (held?._tag === "Deleting") return Effect.fail(refusedAt("/account", "This account is being deleted. A new sign-in adds a new account.", "accountDeleting"));
  return held?._tag === "Erased" ? Effect.fail(unknownAccount(account)) : Effect.void;
};

const refused = (error: CatalogError): Event => ({ _tag: "Refused", error });

const endedByEngine: Event = { _tag: "Cancel", by: "engine" };

const absent = Effect.fail<CatalogError>({ _tag: "StoreLocked" });

export const Connects = Context.Reference<Connects>("ownmcp/engine/Connects", {
  defaultValue: () => ({ start: () => absent, follow: () => Effect.fail(receiptUnavailable), present: () => Effect.fail(receiptUnavailable), cancel: () => Effect.fail(receiptUnavailable), running: Effect.succeed([]), ended: () => Effect.void, repairs: () => Effect.succeed(false), between: (_, work) => work, removed: Effect.void }),
});

const followWithin = Duration.seconds(25);

type Asking = { readonly again: number; readonly within: Duration.Duration };

const beforeWindow: Asking = { again: 0, within: Duration.seconds(15) };

const afterWindow: Asking = { again: 2, within: Duration.seconds(60) };

const betweenAsks = Schedule.spaced(Duration.seconds(1));

const openWithin = Duration.seconds(90);

const keptFor = Duration.toMillis(Duration.seconds(600));

const windowError = (failure: WindowFailure): CatalogError => {
  if (failure._tag === "SignInPaused") return failure.error;
  return failure._tag === "ChromeMissing" ? { _tag: "BrowserMissing", reason: failure.reason } : sessionUnavailable;
};

const cooldownError = ({ until, untilOrigin }: Cooldown): CatalogError => refusedWith({ _tag: "Throttled", until, untilOrigin });

const windowClosed: { readonly [E in WindowEnd]: Event } = { personClosed: { _tag: "WindowClosed", by: "person" }, engineClosed: { _tag: "WindowClosed", by: "engine" }, chromeEnded: { _tag: "WindowClosed", by: "chrome" }, chromeSilent: refused(sessionUnavailable), scopeClosed: endedByEngine };

const publicationOf = (answer: Published | Confirmed): Event => {
  switch (answer._tag) {
    case "Connected":
      return { _tag: "Published", account: answer.account };
    case "AlreadyConnected":
      return refused(limitReached);
    case "Ended":
      return { _tag: "Superseded" };
    case "Refused":
      if (answer.reason === "limit") return refused(limitReached);
      return answer.reason === "exists" ? refused({ _tag: "StoreRefused" }) : { _tag: "Superseded" };
  }
};

const isFailing = (event: Event) => event._tag === "Refused" || (event._tag === "Found" && (event.finding._tag === "Nobody" || event.finding._tag === "Unknown"));

const isNamed = (event: Event) => event._tag === "Refused" && event.error._tag === "InputInvalid";

const isOver = ({ state }: Held) => state._tag === "Ended";

const phaseOf = ({ state, attempt }: Held, busy: boolean): Result.Result<AccountConnectState, CatalogError> => {
  switch (state._tag) {
    case "Preparing":
    case "Looking":
    case "Opening":
      return Result.succeed({ state: "opening", attempt, ...(busy ? { wait: "running_action" } : {}) });
    case "Clearing":
      return Result.succeed(state.before === "window" ? { state: "opening", attempt, ...(busy ? { wait: "running_action" } : {}) } : { state: "checking", attempt });
    case "Waiting":
      return Result.succeed({ state: "waiting", attempt, finish: state.finish, ...(state.cooldown === undefined ? {} : { cooldown: { until: DateTime.makeUnsafe(state.cooldown.until), untilOrigin: state.cooldown.untilOrigin } }) });
    case "Checking":
    case "Publishing":
      return Result.succeed({ state: "checking", attempt });
    case "Ended":
      switch (state.result._tag) {
        case "Connected":
          return Result.succeed({ state: "connected", attempt, account: state.result.account });
        case "Cancelled":
          return Result.succeed({ state: "cancelled", attempt, by: state.result.by });
        case "Failed":
          return Result.fail(state.result.error);
      }
  }
};

const make = Effect.gen(function* () {
  const registry = yield* AccountRegistry;
  const turns = yield* AccountTurns;
  const leases = yield* AccountLease;
  const candidates = yield* Candidates;
  const fence = yield* FenceStore;
  const stores = yield* DeviceStores;
  const journal = yield* DeviceJournal;
  const recipes = yield* Recipes;
  const saved = yield* SavedAccounts;
  const registered = yield* RecipeRegistry;
  const chromes = yield* InstalledChromes;
  const attempts = new Map<string, Held>();
  const changing = new Map<string, Latch.Latch>();
  let stopping = false;

  const chromeThere = Effect.mapError(Effect.provideService(locate, InstalledChromes, chromes), ({ reason }): CatalogError => ({ _tag: "BrowserMissing", reason }));

  const seenIn = (held: Held) => phaseOf(held, held.target.kind === "repair" && turns.busy(held.target.account));

  const seen = (held: Held) => Effect.suspend(() => Effect.fromResult(seenIn(held)));

  const moved = (held: Held, event: Event) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const state = next(held.state, event);
      if (state === held.state) return false;
      held.state = state;
      held.endedAt = now;
      const { changed } = held;
      held.changed = Latch.makeUnsafe();
      changed.openUnsafe();
      return true;
    });

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      stopping = true;
      return Effect.forEach(attempts.values(), (held) => moved(held, endedByEngine), { discard: true });
    }),
  );

  const untilStopped = (work: Effect.Effect<void>) => Effect.catchCause(work, (cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.failCause(cause)));

  const chromesEnded = Effect.suspend(() => (stopping ? untilStopped(Effect.interruptible(Effect.never)) : Effect.void));

  const heldOf = (attempt: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      for (const held of attempts.values()) if (isOver(held) && held.finished.isOpen() && now - held.endedAt > keptFor) attempts.delete(held.attempt);
      const held = attempts.get(attempt);
      return held === undefined || (isOver(held) && now - held.endedAt > keptFor) ? Effect.fail(receiptUnavailable) : Effect.succeed(held);
    });

  const among = (holds: (target: Add | Repair) => boolean) => [...attempts.values()].filter(({ target }) => holds(target));

  const repairsOf = (account: string) => among((held) => held.kind === "repair" && held.account === account);

  const addsOf = (integration: string) => among((held) => held.kind === "add" && held.integration === integration);

  const joinedBy = (target: Add | Repair) => {
    if (target.kind === "add") return among((held) => held.integration === target.integration && (held.kind === "add" || !held.connected));
    return [...repairsOf(target.account), ...(target.connected ? [] : addsOf(target.integration))];
  };

  const formerOf = (target: Add | Repair) => (target.kind === "repair" ? repairsOf(target.account) : among((held) => held.kind === "repair" && held.integration === target.integration));

  const liveIn = (held: ReadonlyArray<Held>) => held.find((one) => !isOver(one));

  const logged = (what: string, work: Effect.Effect<void, CatalogError>) => Effect.catch(work, (error) => Effect.logWarning(`${what}: ${described(error)}.`));

  const closed = (former: ReadonlyArray<Held>) => Effect.forEach(former, ({ finished }) => finished.await, { discard: true });

  const adding = (key: string, { integration, recipe, label }: Add, former: ReadonlyArray<Held>): Way => {
    let prepared: Prepared | undefined;
    return {
      key,
      prepare: Effect.andThen(
        closed(former),
        Effect.uninterruptible(
          Effect.gen(function* () {
            const made = yield* saved.prepare(integration);
            prepared = made;
            yield* Effect.addFinalizer(() => Effect.andThen(Effect.andThen(untilStopped(leases.retire(key)), chromesEnded), logged("The end of a sign-in could not be stored", saved.abandon(made.attempt))));
            yield* candidates.hold({ ...made, account: key });
            return { look: false };
          }),
        ),
      ),
      found: (reports) => Effect.succeed(foundIn(recipe, recipes.sameIdOf(recipe), reports)),
      publish: (person) => (prepared === undefined ? Effect.die(new Error("No account is prepared for this sign-in.")) : Effect.map(saved.publish(prepared, person, "one", label), publicationOf)),
      event: Effect.succeed,
    };
  };

  const repairing = ({ account, integration, recipe, connection }: Repair, former: ReadonlyArray<Held>): Way => {
    const rowOf = Effect.map(registry.known, (rows) => rows.find((row) => row.account === account));
    const resting = Effect.flatMap(Effect.orElseSucceed(rowOf, () => undefined), (row) => {
      const held = row?.held;
      if (held?._tag !== "Active" && held?._tag !== "Paused") return leases.retire(account);
      return held._tag === "Paused" || markOf(held) !== undefined ? leases.rest(account) : Effect.void;
    });
    return {
      key: account,
      prepare: Effect.gen(function* () {
        yield* closed(former);
        yield* stores.ensure;
        yield* saved.inSettledTurn(account, Effect.void);
        const row = yield* rowOf;
        if (row !== undefined) yield* remaining(row);
        if ((yield* fence.use((held) => held.pending)).some((held) => held.account === account)) return yield* Effect.fail(refusedAt("/account", "OwnMCP still deletes data of this account. Try again once that is done.", "dataDeleting"));
        if (row?.held?.connection !== connection) return yield* Effect.fail(sessionUnavailable);
        const identity = (yield* fence.use((held) => held.identities)).find((held) => held.account === account);
        if (identity === undefined) return yield* Effect.fail<CatalogError>({ _tag: "AccountIdentityUnverified" });
        yield* Effect.addFinalizer(() => resting);
        yield* candidates.hold({ account, integration, bindings: identity.bindings, folder: identity.folder });
        return { look: markOf((yield* rowOf)?.held) !== "AccountCheckpoint" };
      }),
      found: (reports) => {
        const finding = foundIn(recipe, recipes.sameIdOf(recipe), reports);
        return finding._tag === "Expected" ? Effect.map(fence.use((held) => held.compared(account, finding.person)), (comparison) => besideSaved(account, finding, comparison)) : Effect.succeed(finding);
      },
      publish: (person) => Effect.map(saved.confirm(account, connection, "one", person), publicationOf),
      event: (event) => (isFailing(event) && !isNamed(event) ? Effect.match(rowOf, { onFailure: () => event, onSuccess: (row) => (row?.held?.connection === connection ? event : endedByEngine) }) : Effect.succeed(event)),
    };
  };

  const pauseNames = (target: ConnectTarget) =>
    "account" in target
      ? Effect.succeed([target.account])
      : Effect.map(Effect.all([registry.known, fence.use((held) => held.identities)]), ([rows, identities]) => [pauseNameOf(target.integration), ...forgottenOn(target.integration, rows, identities)]);

  const pauseIn = (target: ConnectTarget) => Effect.flatMap(pauseNames(target), (names) => Effect.mapError(journal.use((held) => held.longestCooldown(names)), storeLockedBy));

  const pauseAtStart = (target: ConnectTarget) => Effect.orElseSucceed(pauseIn(target), () => undefined);

  const pauseAfter = (target: ConnectTarget, after: number) => Effect.catch(Effect.flatMap(pauseNames(target), (names) => journal.use((held) => held.cooldownAfter(names, after))), () => Effect.never);

  const pauseOf = (target: Add | Repair): SignInPause => {
    const name = target.kind === "add" ? pauseNameOf(target.integration) : target.account;
    return {
      over: Effect.mapError(
        Effect.flatMap(pauseIn(target), (cooldown) => (cooldown === undefined ? Effect.void : Effect.fail(cooldownError(cooldown)))),
        (error) => new SignInPaused({ error }),
      ),
      begins: pauseAfter(target, 0),
      at: (origin) => ({
        unpaused: Effect.catch(journal.use((held) => held.cooled(name, origin)), (failure) => (failure._tag === "CoolingDown" ? Effect.fail(failure) : Effect.void)),
        heard: (reply) => {
          if (!asksToWait(reply)) return Effect.void;
          const stored = Effect.flatMap(cooldownUntil(reply), (cooldown) => journal.use((held) => held.coolDown(name, origin, cooldown)));
          return Effect.uninterruptible(logged("The wait that a site asked for in a sign-in could not be stored", Effect.mapError(stored, storeLockedBy)));
        },
      }),
    };
  };

  const identified = (key: string, pause: SignInPause, { again, within }: Asking) => {
    const over = Effect.mapError(pause.over, ({ error }) => error);
    const asked = Effect.mapError(leases.identify(key, pause), (failure) => (isSilent(failure) ? chromeSilent : sessionUnavailable));
    return Effect.flatMap(
      Effect.timeoutOption(Effect.retry(Effect.andThen(over, asked), { times: again, schedule: betweenAsks, while: (error) => error === sessionUnavailable }), within),
      Option.match({ onNone: () => Effect.fail(networkUnavailable), onSome: Effect.succeed }),
    );
  };

  const found = (way: Way, pause: SignInPause, asking: Asking) =>
    Effect.matchEffect(identified(way.key, pause, asking), { onFailure: (error) => Effect.succeed<SignInFinding>({ _tag: "Unknown", error }), onSuccess: way.found }).pipe(Effect.map((finding): Event => ({ _tag: "Found", finding })));

  const opened = (key: string, origin: string, pause: SignInPause) =>
    Effect.timeoutOption(Effect.mapError(leases.window(key, origin, pause), windowError), openWithin).pipe(
      Effect.flatMap(Option.match({ onNone: () => Effect.fail(sessionUnavailable), onSome: (window) => Effect.succeed<Event>({ _tag: "Opened", window }) })),
    );

  const eventOf = (held: Held, way: Way, restore: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>): Effect.Effect<Event, CatalogError, Scope.Scope> => {
    const { state, target } = held;
    const pause = pauseOf(target);
    switch (state._tag) {
      case "Preparing":
        return Effect.map(restore(way.prepare), ({ look }) => ({ _tag: "Prepared", look }));
      case "Looking":
        return restore(found(way, pause, beforeWindow));
      case "Clearing":
        return Effect.as(Effect.mapError(strangerRemoved(leases, state.other), () => sessionUnavailable), { _tag: "Cleared" });
      case "Opening":
        return restore(opened(way.key, signInOrigin(target.recipe), pause));
      case "Waiting": {
        const { ended, asksNoMore } = state.window;
        const closing = Effect.map(ended, (end) => windowClosed[end]);
        const paused = Effect.map(pauseAfter(target, state.cooldown?.until ?? 0), (cooldown): Event => ({ _tag: "Paused", cooldown }));
        const silent = Effect.map(asksNoMore, (refusal): Event => (refusal?._tag === "Throttled" ? { _tag: "Paused", cooldown: { until: refusal.until, untilOrigin: refusal.untilOrigin } } : { _tag: "AsksNoMore", refusal: refusal && refusedWith(refusal) }));
        return restore(Effect.raceAllFirst([closing, paused, ...(state.finish === "automatic" ? [silent] : [])]));
      }
      case "Checking":
        return Effect.flatMap(Clock.currentTimeMillis, (now) => {
          const refusal = state.cooldown !== undefined && state.cooldown.until > now ? cooldownError(state.cooldown) : state.refusal;
          return refusal === undefined ? restore(found(way, pause, afterWindow)) : Effect.succeed<Event>({ _tag: "Found", finding: { _tag: "Unknown", error: refusal } });
        });
      case "Publishing":
        return recipes.isWithdrawn(target.recipe) ? Effect.fail(recipeRemoved) : way.publish(state.person);
      case "Ended":
        return Effect.never;
    }
  };

  const stepsOf = (held: Held, way: Way) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        while (!isOver(held)) {
          const publishes = held.state._tag === "Publishing";
          const event = yield* Effect.catch(eventOf(held, way, restore), (error) => Effect.succeed(refused(error)));
          yield* moved(held, publishes ? event : recipes.isWithdrawn(held.target.recipe) ? refused(recipeRemoved) : yield* way.event(event));
        }
      }),
    );

  const run = (held: Held, way: Way) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const steps = yield* Effect.forkChild(Scope.provide(stepsOf(held, way), scope));
        yield* Deferred.succeed(held.steps, steps);
        yield* Effect.exit(restore(Fiber.await(steps)));
        yield* Fiber.interrupt(steps);
        const exit = yield* Fiber.await(steps);
        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
          yield* Effect.logError(`A sign-in ended with a defect: ${described(Cause.squash(exit.cause))}.`);
          yield* moved(held, refused({ _tag: "OutcomeUnknown" }));
        }
        yield* moved(held, endedByEngine);
        yield* Scope.close(scope, Exit.void);
      }),
    );

  const unchanging = (integration: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const change = changing.get(integration);
      return change === undefined ? Effect.void : Effect.andThen(change.await, unchanging(integration));
    });

  const isCurrent = ({ integration, recipe }: Add | Repair) => !changing.has(integration) && Option.contains(recipes.of(integration), recipe);

  const begun = (target: Add | Repair, cooldown: Cooldown | undefined, again: Effect.Effect<AccountConnectState, CatalogError>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (!isCurrent(target)) return restore(again);
        const live = liveIn(joinedBy(target));
        if (live !== undefined) return seen(live);
        if (cooldown !== undefined) return Effect.fail(cooldownError(cooldown));
        const held: Held = {
          attempt: Bun.randomUUIDv7(),
          target,
          steps: Deferred.makeUnsafe(),
          finished: Latch.makeUnsafe(),
          state: { _tag: "Preparing" },
          changed: Latch.makeUnsafe(),
          endedAt: 0,
        };
        const former = formerOf(target);
        attempts.set(held.attempt, held);
        const way = target.kind === "add" ? adding(held.attempt, target, former) : repairing(target, former);
        const working = Effect.map(leases.fork(way.key, run(held, way)), (fiber) => fiber.addObserver(() => held.finished.openUnsafe()));
        return Effect.andThen(working, seen(held));
      }),
    );

  const started = (target: Add | Repair, again: Effect.Effect<AccountConnectState, CatalogError>) =>
    Effect.gen(function* () {
      const cooldown = yield* pauseAtStart(target);
      if (cooldown === undefined) yield* chromeThere;
      return yield* begun(target, cooldown, again);
    });

  const signedInWith = (integration: string, path: string, missing: CatalogError) => {
    const recipe = recipes.of(integration);
    if (Option.isNone(recipe)) return Effect.fail(Option.isSome(recipes.known(integration)) ? recipes.missing(integration) : missing);
    return recipe.value.document.auth.kind === "anonymous" ? Effect.fail(refusedAt(path, "This site needs no sign-in.")) : Effect.succeed(recipe.value);
  };

  const placeFree = (rows: ReadonlyArray<Registered>, integration: string) => (rows.some((row) => row.integration === integration && isConnected(row)) ? Effect.fail(limitReached) : Effect.void);

  const startAdd = (integration: string, label: string | undefined): Effect.Effect<AccountConnectState, CatalogError> =>
    Effect.gen(function* () {
      yield* unchanging(integration);
      if (Option.isNone(recipes.of(integration))) yield* registered.loaded(integration);
      const recipe = yield* signedInWith(integration, "/integration", unknownIntegration(integration));
      yield* placeFree(yield* registry.known, integration);
      return yield* started({ kind: "add", integration, recipe, label }, startAdd(integration, label));
    });

  const startRepair = (account: string): Effect.Effect<AccountConnectState, CatalogError> =>
    Effect.gen(function* () {
      const rows = yield* registry.known;
      const row = rows.find((held) => held.account === account);
      if (row === undefined) return yield* Effect.fail(unknownAccount(account));
      if (row.held === undefined) return yield* Effect.fail(refusedAt("/account", "This version does not support this account."));
      yield* remaining(row);
      const { integration } = row;
      yield* unchanging(integration);
      if (Option.isNone(recipes.of(integration))) yield* registered.loaded(integration);
      const recipe = yield* signedInWith(integration, "/account", recipeRemoved);
      if (!isConnected(row)) yield* placeFree(rows, integration);
      return yield* started({ kind: "repair", account, integration, recipe, connection: row.held.connection, connected: isConnected(row) }, startRepair(account));
    });

  const start: Connects["start"] = (target) =>
    Effect.suspend(() => {
      const live = liveIn("account" in target ? repairsOf(target.account) : addsOf(target.integration));
      if (live !== undefined) return seen(live);
      return "account" in target ? startRepair(target.account) : startAdd(target.integration, target.label);
    });

  const finishIn = (held: Held) => (held.state._tag === "Waiting" ? held.state.finish : undefined);

  const cooldownIn = (held: Held) => (held.state._tag === "Waiting" ? held.state.cooldown : undefined);

  const another = (held: Held, known: ConnectPhase) => {
    const [finish, cooldown] = [finishIn(held), cooldownIn(held)];
    const moves: Effect.Effect<void> = Effect.suspend(() => {
      const phase = seenIn(held);
      return Result.isSuccess(phase) && phase.success.state === known && finishIn(held) === finish && cooldownIn(held) === cooldown ? Effect.andThen(held.changed.await, moves) : Effect.void;
    });
    return moves;
  };

  const follow: Connects["follow"] = (attempt, known) =>
    Effect.gen(function* () {
      const held = yield* heldOf(attempt);
      if (known !== undefined) yield* Effect.interruptible(Effect.timeoutOption(another(held, known), followWithin));
      return yield* seen(held);
    });

  const present: Connects["present"] = (attempt) =>
    Effect.gen(function* () {
      const held = yield* heldOf(attempt);
      if (held.state._tag === "Waiting") yield* held.state.window.raise;
      return yield* seen(held);
    });

  const stoppedBy = (held: Held, event: Event) =>
    Effect.flatMap(moved(held, event), (moves) => (moves ? Effect.asVoid(Effect.forkDetach(Effect.flatMap(Deferred.await(held.steps), Fiber.interrupt))) : Effect.void));

  const stopped = (held: Held, by: "caller" | "engine") => stoppedBy(held, { _tag: "Cancel", by });

  const removed: Connects["removed"] = Effect.suspend(() =>
    Effect.forEach(
      [...attempts.values()].filter(({ target, state }) => recipes.isWithdrawn(target.recipe) && state._tag !== "Publishing"),
      (held) => stoppedBy(held, refused(recipeRemoved)),
      { discard: true },
    ),
  );

  const between: Connects["between"] = (integration, work) =>
    Effect.uninterruptibleMask((restore) => {
      const entered: Effect.Effect<Latch.Latch> = Effect.suspend(() => {
        const running = among((target) => target.integration === integration).filter(({ finished }) => !finished.isOpen());
        if (changing.has(integration)) return Effect.andThen(unchanging(integration), entered);
        if (running.length > 0) return Effect.andThen(closed(running), entered);
        const over = Latch.makeUnsafe();
        changing.set(integration, over);
        return Effect.succeed(over);
      });
      return Effect.flatMap(restore(entered), (over) =>
        Effect.ensuring(
          restore(work),
          Effect.sync(() => {
            changing.delete(integration);
            over.openUnsafe();
          }),
        ),
      );
    });

  const ended: Connects["ended"] = (account) =>
    Effect.suspend(() => {
      const held = repairsOf(account);
      return Effect.andThen(Effect.forEach(held, (one) => stopped(one, "engine"), { discard: true }), closed(held));
    });

  const repairs: Connects["repairs"] = (account) => Effect.sync(() => repairsOf(account).some(({ finished }) => !finished.isOpen()));

  const cancel: Connects["cancel"] = (attempt) =>
    Effect.gen(function* () {
      const held = yield* heldOf(attempt);
      yield* stopped(held, "caller");
      return yield* seen(held);
    });

  const running: Connects["running"] = Effect.sync(() =>
    [...attempts.values()].flatMap((held): ReadonlyArray<RunningConnect> => {
      const { attempt, target } = held;
      const phase = seenIn(held);
      if (Result.isFailure(phase) || phase.success.state === "connected" || phase.success.state === "cancelled") return [];
      return [{ attempt, integration: target.integration, ...(target.kind === "repair" ? { account: target.account } : {}), state: phase.success.state }];
    }),
  );

  return { start, follow, present, cancel, running, ended, repairs, between, removed } satisfies Connects;
});

export const layerConnects = Layer.effect(Connects)(make);
