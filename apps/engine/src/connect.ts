import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { ProvenIdentity } from "@ownmcp.dev/bridge-sdk/identity";
import { InstalledChromes, locate } from "@ownmcp.dev/browser/locator";
import { type AccountConnectState, ConnectPhase, PhoneNumber, type RunningConnect, type StepField } from "@ownmcp.dev/contracts/connect";
import { CatalogError, type InputInvalidReason } from "@ownmcp.dev/contracts/errors";
import { markOf } from "@ownmcp.dev/core/account";
import { type Attempt, type AttemptEvent, next } from "@ownmcp.dev/core/connect";
import { asksToWait, cooldownUntil } from "@ownmcp.dev/core/dispatcher";
import { type Cooldown, isSilent } from "@ownmcp.dev/core/executor";
import { grantDenied } from "@ownmcp.dev/core/grant";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import type { AcceptedStart, Person, StartRow } from "@ownmcp.dev/mirror/fence";
import { Cause, Clock, Context, DateTime, Deferred, Duration, Effect, Exit, Fiber, Latch, Layer, Option, Redacted, Result, Schedule, Schema, Scope, Semaphore } from "effect";
import { AccountTurns } from "./account-turns.ts";
import { type AccountLimit, AccountRegistry, type Registered, Recipes } from "./accounts.ts";
import { Occupied } from "./busy.ts";
import { Candidates } from "./candidates.ts";
import { unknownIntegration } from "./catalog-actions.ts";
import { described, Mirror, storeLockedBy } from "./daemon.ts";
import { AccountLease, type SignInPause, SignInPaused, type WindowEnd, type WindowFailure } from "./dispatch.ts";
import { DeviceJournal, DeviceStores, FenceStore } from "./platform.ts";
import { isConnected, startCut } from "./publication-rule.ts";
import { RecipeRegistry } from "./registry.ts";
import { type Confirmed, forgottenOn, pauseNameOf, type Prepared, type Published, SavedAccounts, type Session, type SignedIn } from "./saved-accounts.ts";
import { unknownAccount } from "./settings-actions.ts";
import { besideSaved, foundIn, refusedWith, type Reports, type SignInEvidence, type SignInFinding, signInOrigin, strangerRemoved } from "./sign-in-finding.ts";
import { type SignInSource, SignInSources, type StepAnswer, type StepCode } from "./sign-in-steps.ts";
import { argumentsOf, firstUse, idOf, issuedAt, keptFor, type StartReference, startsCleared, storedResult } from "./start-reference.ts";
import { codeOf, cutoffOf, type OpenStep, personOf, type ShownStep, stepping, type Stepping } from "./stepping.ts";

type NewAccount = { readonly integration: string; readonly label?: string | undefined; readonly site?: SiteAddress | undefined };

export type ConnectTarget = NewAccount | { readonly account: string };

export type View = { readonly sees: (account: string) => boolean; readonly manages: (account: string) => boolean };

export type Guest = { readonly profile: string; readonly view: Effect.Effect<View | undefined, CatalogError>; readonly leaves: Effect.Effect<void> };

export type Connects = {
  readonly start: (target: ConnectTarget, attempt?: string) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly follow: (attempt: string, known?: ConnectPhase, step?: string) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly present: (attempt: string, step?: string) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly cancel: (attempt: string) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly running: Effect.Effect<ReadonlyArray<RunningConnect>>;
  readonly startFor: (guest: Guest, target: ConnectTarget, attempt?: string) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly followFor: (guest: Guest, attempt: string, known?: ConnectPhase, step?: string) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly givingUp: (account: string) => <A, E, R>(change: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly ended: (account: string) => Effect.Effect<void>;
  readonly repairs: (account: string) => Effect.Effect<boolean>;
  readonly between: <A, E, R>(integration: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly removed: Effect.Effect<void>;
};

export type PersonSteps = {
  readonly answer: (attempt: string, step: string, values: Readonly<Record<string, Redacted.Redacted<string>>>) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly choose: (attempt: string, step: string, way: string) => Effect.Effect<AccountConnectState, CatalogError>;
  readonly show: (attempt: string, step: string) => Effect.Effect<Redacted.Redacted<StepCode>, CatalogError>;
};

type Event = AttemptEvent<SignInEvidence>;

type Provider = { readonly by: "window"; readonly recipe: CompiledRecipe } | { readonly by: "steps"; readonly source: SignInSource };

type Place = { readonly integration: string; readonly site?: SiteAddress | undefined };

type Add = Place & { readonly kind: "add"; readonly guest?: Guest; readonly provider: Provider; readonly label: string | undefined };

type Repair = Place & { readonly kind: "repair"; readonly provider: Provider; readonly account: string; readonly connection: number; readonly connected: boolean };

type Held = {
  readonly attempt: string;
  readonly target: Add | Repair;
  readonly start: AcceptedStart | undefined;
  stored: boolean;
  readonly steps: Deferred.Deferred<Fiber.Fiber<void>>;
  readonly finished: Latch.Latch;
  readonly readers: Set<string>;
  prepared: boolean;
  showedCode: string | undefined;
  givenUp: number;
  deniedAt: string | undefined;
  state: Attempt<SignInEvidence>;
  changed: Latch.Latch;
  endedAt: number;
};

type Kept = Pick<Held, "attempt" | "start" | "stored" | "readers" | "state" | "changed" | "endedAt"> & { readonly target: Pick<Add, "kind" | "integration"> | Pick<Repair, "kind" | "integration" | "account"> };

type Restore = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

type Path = { readonly event: Effect.Effect<Event, CatalogError, Scope.Scope>; readonly judged: (event: Event) => Effect.Effect<Event>; readonly moved: Effect.Effect<void> };

type Way = {
  readonly key: string;
  readonly prepare: Effect.Effect<{ readonly look: boolean; readonly folder: string }, CatalogError, Scope.Scope>;
  readonly judged: (finding: SignInFinding) => Effect.Effect<SignInFinding, CatalogError>;
  readonly publish: (person: Person, session?: Session) => Effect.Effect<Event, CatalogError>;
  readonly event: (event: Event) => Effect.Effect<Event>;
};

const receiptUnavailable: CatalogError = { _tag: "ReceiptUnavailable" };

const limitReached: CatalogError = { _tag: "AccountLimitReached" };

const recipeRemoved: CatalogError = { _tag: "RecipeRemoved" };

const sessionUnavailable: CatalogError = { _tag: "SessionUnavailable", signIn: true };

const chromeSilent: CatalogError = { _tag: "SessionUnavailable", signIn: true, reason: "chromeSilent" };

const notLoaded: CatalogError = { _tag: "IntegrationUnavailable", reason: "not_loaded" };

const unverified: CatalogError = { _tag: "AccountIdentityUnverified" };

const networkUnavailable: CatalogError = { _tag: "NetworkUnavailable" };

const refusedAt = (path: string, text: string, reason?: InputInvalidReason): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: [path], ...(reason === undefined ? {} : { reason }) });

const remaining = ({ account, held }: Registered): Result.Result<void, CatalogError> => {
  if (held?._tag === "Deleting") return Result.fail(refusedAt("/account", "This account is being deleted. A new sign-in adds a new account.", "accountDeleting"));
  return held?._tag === "Erased" ? Result.fail(unknownAccount(account)) : Result.void;
};

const repairNeeded = ({ account, held }: Registered): Result.Result<void, CatalogError> => {
  switch (held?._tag) {
    case "Disconnected":
      return Result.fail(refusedAt("/account", "This account is disconnected. Ask the user to connect it in the OwnMCP app."));
    case "Paused":
      return Result.fail({ _tag: "AccountPaused" });
    case "Active":
      if (markOf(held) !== undefined || held.unauthorizedAt !== undefined) return Result.void;
      return Result.fail(refusedAt("/account", "The site shows this account as signed in, so a new sign-in changes nothing. Call its tools. If they still answer SignedOut or AccountCheckpoint, ask the user to open the account in the OwnMCP app."));
    default:
      return Result.void;
  }
};

const refused = (error: CatalogError): Event => ({ _tag: "Refused", error });

const endedByEngine: Event = { _tag: "Cancel", by: "engine" };

const wrongStep = refusedAt("/step", "This step is over or asks for something else. Follow the attempt to read its current step.");

const otherArguments = refusedAt("/attempt", "This attempt began with other arguments. Repeat them, or start with a new attempt.");

const notYetValid = refusedAt("/attempt", "The time in this attempt is more than 1 minute after the time of this device. Start with a UUID of version 7 that is made now.");

const wrongValues = refusedAt("/values", "Give one value for each field of this step.");

const wrongNumber = refusedAt("/values", "Give the phone number with its country code, as a plus and digits alone, such as +14155550132.");

const wrongCode = (length: number) => refusedAt("/values", `Give the ${length} digits of the code alone.`);

const isPhoneNumber = Schema.is(PhoneNumber);

const wrongWay = refusedAt("/way", "This step does not offer this way. Follow the attempt to read the ways of its current step.");

const misshapenIn = (values: Readonly<Record<string, Redacted.Redacted<string>>>) => ({ name, kind, length }: StepField) => {
  const given = values[name];
  if (given === undefined) return [];
  const value = Redacted.value(given);
  if (kind === "phone") return isPhoneNumber(value) ? [] : [wrongNumber];
  return kind !== "code" || length === undefined || (value.length === length && /^[0-9]+$/.test(value)) ? [] : [wrongCode(length)];
};

const isSameSet = (one: ReadonlyArray<string>, other: ReadonlyArray<string>) => one.length === other.length && one.every((name) => other.includes(name));

const absent = Effect.fail<CatalogError>({ _tag: "StoreLocked" });

export const Connects = Context.Reference<Connects>("ownmcp/engine/Connects", {
  defaultValue: () => ({ start: () => absent, follow: () => Effect.fail(receiptUnavailable), present: () => Effect.fail(receiptUnavailable), cancel: () => Effect.fail(receiptUnavailable), startFor: () => absent, followFor: () => Effect.fail(receiptUnavailable), givingUp: () => (change) => change, running: Effect.succeed([]), ended: () => Effect.void, repairs: () => Effect.succeed(false), between: (_, work) => work, removed: Effect.void }),
});

export const PersonSteps = Context.Reference<PersonSteps>("ownmcp/engine/PersonSteps", { defaultValue: () => ({ answer: () => Effect.fail(receiptUnavailable), choose: () => Effect.fail(receiptUnavailable), show: () => Effect.fail(receiptUnavailable) }) });

const followWithin = Duration.seconds(25);

type Asking = { readonly again: number; readonly within: Duration.Duration };

const beforeWindow: Asking = { again: 0, within: Duration.seconds(15) };

const afterWindow: Asking = { again: 2, within: Duration.seconds(60) };

const betweenAsks = Schedule.spaced(Duration.seconds(1));

const openWithin = Duration.seconds(90);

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

const isOver = ({ state }: Pick<Held, "state">) => state._tag === "Ended";

const limitOf = (provider: Provider): AccountLimit => (provider.by === "window" ? "one" : provider.source.accounts);

const isAt = (one: Place, other: Place) => one.integration === other.integration && one.site === other.site;

const shownIn = ({ state }: Pick<Held, "state">): ShownStep | undefined => (state._tag === "Stepping" ? { step: state.offer, taken: state.taken } : undefined);

const openIn = (held: Kept, step: string) => {
  const shown = shownIn(held);
  return shown === undefined || shown.taken || shown.step.shown.id !== step ? undefined : shown.step;
};

const asksIn = (held: Kept, step: string) => {
  const open = openIn(held, step);
  return open !== undefined && (open.shown.kind === "input" || open.shown.kind === "unlock") ? { open, fields: open.shown.fields } : undefined;
};

const isRunning = Schema.is(ConnectPhase);

const holdsNothing: ReadonlySet<CatalogError["_tag"]> = new Set(["BrowserMissing", "Cooldown", "RecipeRemoved", "IntegrationUnavailable"]);

const holdsAt = (now: number, { state, prepared, givenUp, endedAt }: Held) => {
  if (state._tag !== "Ended" || now - endedAt >= keptFor) return false;
  switch (state.result._tag) {
    case "Connected":
    case "Expired":
      return false;
    case "Refused":
      return true;
    case "Cancelled":
      return givenUp > 0 || state.result.by !== "engine";
    case "Failed":
      return prepared && !holdsNothing.has(state.result.error._tag);
  }
};

const ErrorText = Schema.fromJsonString(Schema.toCodecJson(CatalogError));

const encodeError = Schema.encodeSync(ErrorText);

const decodeError = Schema.decodeUnknownSync(ErrorText);

const withoutNames = (error: CatalogError, hidden: ReadonlyArray<string>): CatalogError => {
  const text = encodeError(error);
  const named = hidden.filter((account) => text.includes(account));
  return named.length === 0 ? error : decodeError(named.reduce((left, account) => left.replaceAll(`account ${account}`, "an account").replaceAll(account, "an account"), text));
};

const lastIn = (held: ReadonlyArray<Held>) => held.reduce<Held | undefined>((last, one) => (last === undefined || one.endedAt >= last.endedAt ? one : last), undefined);

const callerOf = (guest: Guest | undefined) => (guest === undefined ? "owner" : `profile:${guest.profile}`);

const acceptedStart = ({ attempt, caller, arguments: given }: StartReference, { integration, account, number }: Pick<AcceptedStart, "integration" | "account" | "number">): AcceptedStart => ({ attempt, caller, arguments: given, integration, account, number, issued: issuedAt(attempt) });

const startOn = (reference: StartReference, target: Add | Repair) => acceptedStart(reference, { integration: target.integration, account: target.kind === "repair" ? target.account : null, number: target.kind === "repair" ? target.connection : null });

const phaseOf = ({ state, attempt }: Pick<Held, "state" | "attempt">, busy: boolean, now: number): Result.Result<AccountConnectState, CatalogError> => {
  switch (state._tag) {
    case "Preparing":
    case "Looking":
    case "Opening":
      return Result.succeed({ state: "opening", attempt, ...(busy ? { wait: "running_action" } : {}) });
    case "Clearing":
      return Result.succeed(state.before === "window" ? { state: "opening", attempt, ...(busy ? { wait: "running_action" } : {}) } : { state: "checking", attempt });
    case "Waiting":
      return Result.succeed({ state: "waiting", attempt, finish: state.finish, ...(state.cooldown === undefined ? {} : { cooldown: { until: DateTime.makeUnsafe(state.cooldown.until), untilOrigin: state.cooldown.untilOrigin } }) });
    case "Stepping":
      return Result.succeed(state.taken ? { state: "checking", attempt, step: state.offer.shown } : { state: "step", attempt, step: state.offer.shown, cutoff: cutoffOf(state.offer, now) });
    case "Checking":
    case "Publishing":
      return Result.succeed({ state: "checking", attempt });
    case "Ended":
      switch (state.result._tag) {
        case "Connected":
          return Result.succeed({ state: "connected", attempt, account: state.result.account });
        case "Cancelled":
          return Result.succeed({ state: "cancelled", attempt, by: state.result.by });
        case "Expired":
          return Result.succeed({ state: "expired", attempt, source: state.result.source });
        case "Refused":
          return Result.succeed({ state: "refused", attempt, ...(state.result.reason === undefined ? {} : { reason: state.result.reason }) });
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
  const mirror = yield* Mirror;
  const registered = yield* RecipeRegistry;
  const sources = yield* SignInSources;
  const chromes = yield* InstalledChromes;
  const { during } = yield* Occupied;
  const attempts = new Map<string, Held>();
  const changing = new Map<string, Latch.Latch>();
  const starting = new Map<string, { readonly turn: Semaphore.Semaphore; callers: number }>();
  let stopping = false;

  const chromeThere = Effect.mapError(Effect.provideService(locate, InstalledChromes, chromes), ({ reason }): CatalogError => ({ _tag: "BrowserMissing", reason }));

  const seenIn = (held: Kept, now: number) => phaseOf(held, held.target.kind === "repair" && turns.busy(held.target.account), now);

  const owes = ({ start, stored, state }: Kept) => start !== undefined && !stored && state._tag === "Ended";

  const endStored = (held: Kept): Effect.Effect<void, CatalogError> =>
    Effect.suspend(() => {
      const { start, state, endedAt } = held;
      if (start === undefined || held.stored || state._tag !== "Ended") return Effect.void;
      const given = storedResult(state.result);
      return Effect.uninterruptible(
        Effect.map(fence.use((kept) => kept.startEnded(start, given, endedAt)), ({ result, ended }) => {
          held.stored = true;
          held.endedAt = ended;
          if (!Bun.deepEquals(result, given)) held.state = { _tag: "Ended", result };
        }),
      );
    });

  const told = <A>(held: Kept, read: (now: number) => Result.Result<A, CatalogError>): Effect.Effect<A, CatalogError> =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => (owes(held) ? Effect.andThen(endStored(held), told(held, read)) : Effect.fromResult(read(now))));

  const seen = (held: Kept) => told(held, (now) => seenIn(held, now));

  const logged = (what: string, work: Effect.Effect<void, CatalogError>) => Effect.catch(work, (error) => Effect.logWarning(`${what}: ${described(error)}.`));

  const endsStored = Effect.suspend(() => Effect.forEach([...attempts.values()].filter(owes), (held) => logged("The result of a sign-in could not be stored", endStored(held)), { discard: true }));

  const moved = (held: Held, event: Event) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const state = next(held.state, event);
      if (state === held.state) return false;
      held.state = state;
      held.prepared ||= state._tag !== "Ended";
      if (state._tag === "Stepping" && state.offer.shown.kind === "display") held.showedCode ??= state.offer.shown.place.destination;
      held.endedAt = now;
      const { changed } = held;
      held.changed = Latch.makeUnsafe();
      changed.openUnsafe();
      return true;
    });

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      stopping = true;
      return Effect.andThen(Effect.forEach(attempts.values(), (held) => moved(held, endedByEngine), { discard: true }), endsStored);
    }),
  );

  const untilStopped = (work: Effect.Effect<void>) => Effect.catchCause(work, (cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.failCause(cause)));

  const chromesEnded = Effect.suspend(() => (stopping ? untilStopped(Effect.interruptible(Effect.never)) : Effect.void));

  const settledStart = (start: StartRow) =>
    Effect.gen(function* () {
      const proposed = (yield* fence.use((held) => held.candidates)).find((held) => held.attempt === start.attempt);
      const account = proposed?.account ?? (start.publishing === 1 ? start.account : null);
      if (account !== null) yield* saved.inSettledTurn(account, Effect.void);
      return yield* fence.use((held) => startCut(held, start));
    });

  const storedStart = (attempt: string): Effect.Effect<StartRow | undefined, CatalogError> =>
    Effect.gen(function* () {
      yield* stores.resume;
      return (yield* mirror.current)._tag === "Absent" ? undefined : yield* fence.use((held) => held.start(attempt));
    });

  const past = (attempt: string): Effect.Effect<Kept | undefined, CatalogError> =>
    Effect.gen(function* () {
      const start = yield* storedStart(attempt);
      if (start === undefined) return undefined;
      const { result, ended } = start.result === null || start.ended === null ? yield* settledStart(start) : { result: start.result, ended: start.ended };
      const { caller, integration, account } = start;
      return {
        attempt,
        start,
        stored: true,
        target: account === null ? { kind: "add", integration } : { kind: "repair", integration, account },
        readers: new Set([caller]),
        state: { _tag: "Ended", result },
        changed: Latch.makeUnsafe(),
        endedAt: ended,
      };
    });

  const isGone = (held: Pick<Held, "state" | "endedAt">, now: number) => isOver(held) && now - held.endedAt > keptFor;

  const aloneWith =
    (attempt: string) =>
    <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const held = starting.get(attempt) ?? { turn: Semaphore.makeUnsafe(1), callers: 0 };
          held.callers += 1;
          starting.set(attempt, held);
          return held;
        }),
        ({ turn }) => turn.withPermit(work),
        (held) =>
          Effect.sync(() => {
            held.callers -= 1;
            if (held.callers === 0) starting.delete(attempt);
          }),
      );

  const liveOrPast = (attempt: string): Effect.Effect<Kept | undefined, CatalogError> =>
    Effect.suspend(() => {
      const live = attempts.get(attempt);
      return live === undefined ? past(attempt) : Effect.succeed(live);
    });

  const heldOf = (given: string, caller = callerOf(undefined)): Effect.Effect<Kept, CatalogError> =>
    Effect.gen(function* () {
      const attempt = idOf(given);
      const now = yield* Clock.currentTimeMillis;
      for (const held of attempts.values()) if (held.finished.isOpen() && isGone(held, now) && !owes(held)) attempts.delete(held.attempt);
      const held = attempts.get(attempt) ?? (yield* aloneWith(attempt)(liveOrPast(attempt)));
      if (held === undefined) return yield* Effect.fail(receiptUnavailable);
      if (attempts.get(attempt) !== held) {
        if (held.start?.caller !== caller) return yield* Effect.fail(receiptUnavailable);
      } else if (caller !== callerOf(undefined) && !held.readers.has(caller)) return yield* Effect.andThen(storedStart(attempt), Effect.fail(receiptUnavailable));
      yield* endStored(held);
      return isGone(held, now) ? yield* Effect.fail(receiptUnavailable) : held;
    });

  const replayed = ({ attempt, caller, arguments: given }: StartReference): Effect.Effect<Kept | undefined, CatalogError> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (!attempts.has(attempt) && (yield* mirror.current)._tag === "Unavailable") yield* stores.ensure;
      const kept = yield* liveOrPast(attempt);
      if (kept === undefined) {
        const use = firstUse(attempt, now);
        if (use !== "in time") return yield* Effect.fail(use === "late" ? receiptUnavailable : notYetValid);
        const left = (yield* mirror.current)._tag === "Absent" ? undefined : yield* fence.use((held) => held.newestStartLeft);
        return left !== undefined && issuedAt(attempt) <= left ? yield* Effect.fail(receiptUnavailable) : undefined;
      }
      const { start, readers } = kept;
      if (!(start === undefined ? readers.has(caller) : start.caller === caller)) return yield* Effect.fail(receiptUnavailable);
      yield* endStored(kept);
      if (isGone(kept, now)) return yield* Effect.fail(receiptUnavailable);
      if (start?.arguments !== given) return yield* Effect.fail(otherArguments);
      return kept;
    });

  const named = (reference: StartReference, again: (kept: Kept) => Effect.Effect<AccountConnectState, CatalogError>, first: Effect.Effect<AccountConnectState, CatalogError>) =>
    aloneWith(reference.attempt)(Effect.flatMap(replayed(reference), (kept) => (kept === undefined ? first : again(kept))));

  const among = (holds: (target: Add | Repair) => boolean) => [...attempts.values()].filter(({ target }) => holds(target));

  const repairsOf = (account: string) => among((held) => held.kind === "repair" && held.account === account);

  const addsOf = (place: Place) => among((held) => held.kind === "add" && isAt(held, place));

  const joinedBy = (target: Add | Repair) => {
    const several = limitOf(target.provider) === "several";
    if (target.kind === "add") return several ? addsOf(target) : among((held) => isAt(held, target) && (held.kind === "add" || !held.connected));
    return [...repairsOf(target.account), ...(several || target.connected ? [] : addsOf(target))];
  };

  const formerOf = (target: Add | Repair) => {
    if (target.kind === "repair") return repairsOf(target.account);
    return [...(limitOf(target.provider) === "several" ? [] : among((held) => held.kind === "repair" && isAt(held, target))), ...(target.provider.by === "window" ? [] : addsOf(target).filter(isOver))];
  };

  const liveIn = (held: ReadonlyArray<Held>) => held.find((one) => !isOver(one));

  const rivalOf = (live: Held, reference: StartReference, target: ConnectTarget, follows: boolean) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const error: CatalogError = { _tag: "AttemptActive", ...(follows ? { attempt: live.attempt } : {}) };
        yield* stores.ensure;
        const ended = yield* Clock.currentTimeMillis;
        const start = acceptedStart(reference, { integration: live.target.integration, account: "account" in target ? target.account : null, number: null });
        yield* fence.use((held) => Effect.andThen(startsCleared(held), held.startEnded(start, { _tag: "Failed", error }, ended)));
        return yield* Effect.fail(error);
      }),
    );

  const closed = (former: ReadonlyArray<Held>) => Effect.forEach(former, ({ finished }) => finished.await, { discard: true });

  const prepare = (held: Held, ends: Effect.Effect<void>) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const { integration, site } = held.target;
        const made = yield* saved.prepare(integration, site, held.attempt);
        yield* Effect.addFinalizer(() => Effect.andThen(ends, logged("The end of a sign-in could not be stored", saved.abandon(made.attempt))));
        return made;
      }),
    );

  const adding = (held: Held, { integration, provider, label, guest }: Add, former: ReadonlyArray<Held>): Way => {
    const { attempt } = held;
    let prepared: Prepared | undefined;
    const freed = (account: string, isConnected: boolean) =>
      Effect.gen(function* () {
        if (isConnected && guest !== undefined && (yield* guest.view)?.manages(account) !== true) {
          held.deniedAt = account;
          return yield* Effect.fail(grantDenied);
        }
        yield* ended(account);
      });
    const signedIn = (session: Session | undefined): SignedIn | undefined =>
      session === undefined || provider.by === "window" ? undefined : { session, isFree: (account) => repairsOf(account).every(({ finished }) => finished.isOpen()), freed, away: provider.source.away };
    return {
      key: attempt,
      prepare: Effect.andThen(
        closed(former),
        Effect.uninterruptible(
          Effect.gen(function* () {
            const made = yield* prepare(held, provider.by === "steps" ? Effect.void : Effect.andThen(untilStopped(leases.retire(attempt)), chromesEnded));
            prepared = made;
            if (provider.by === "window") yield* candidates.hold({ ...made, account: attempt });
            return { look: false, folder: made.folder };
          }),
        ),
      ),
      judged: Effect.succeed,
      publish: (person, session) => (prepared === undefined ? Effect.die(new Error("No account is prepared for this sign-in.")) : Effect.map(saved.publish(prepared, person, limitOf(provider), label, signedIn(session)), publicationOf)),
      event: Effect.succeed,
    };
  };

  const repairing = (held: Held, { account, integration, provider, connection }: Repair, former: ReadonlyArray<Held>): Way => {
    let prepared: Prepared | undefined;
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
        if (row !== undefined) yield* Effect.fromResult(remaining(row));
        if ((yield* fence.use((held) => held.pending)).some((held) => held.account === account)) return yield* Effect.fail(refusedAt("/account", "OwnMCP still deletes data of this account. Try again once that is done.", "dataDeleting"));
        if (row?.held?.connection !== connection) return yield* Effect.fail(sessionUnavailable);
        const identity = (yield* fence.use((held) => held.identities)).find((held) => held.account === account);
        if (identity === undefined) return yield* Effect.fail(unverified);
        if (provider.by === "steps") {
          prepared = yield* prepare(held, Effect.void);
          return { look: false, folder: prepared.folder };
        }
        yield* Effect.addFinalizer(() => resting);
        yield* candidates.hold({ account, integration, bindings: identity.bindings, folder: identity.folder });
        return { look: markOf((yield* rowOf)?.held) !== "AccountCheckpoint", folder: identity.folder };
      }),
      judged: (finding) => (finding._tag === "Expected" ? Effect.map(fence.use((held) => held.compared(account, finding.person)), (comparison) => besideSaved(account, finding, comparison)) : Effect.succeed(finding)),
      publish: (person, session) => {
        if (provider.by === "window" || prepared === undefined || session === undefined) return Effect.map(saved.confirm(account, connection, limitOf(provider), person, held.start?.attempt), publicationOf);
        return Effect.map(saved.publish(prepared, person, limitOf(provider), undefined, { session, isFree: () => true, freed: () => Effect.void, away: provider.source.away, repairs: { account, connection } }), publicationOf);
      },
      event: (event) => (isFailing(event) && !isNamed(event) ? Effect.match(rowOf, { onFailure: () => event, onSuccess: (row) => (row?.held?.connection === connection ? event : endedByEngine) }) : Effect.succeed(event)),
    };
  };

  const pauseNames = (target: ConnectTarget) =>
    "account" in target
      ? Effect.succeed([target.account])
      : Effect.map(Effect.all([registry.known, fence.use((held) => held.identities)]), ([rows, identities]) => [pauseNameOf(target.integration, target.site), ...forgottenOn(target.integration, rows, identities)]);

  const pauseIn = (target: ConnectTarget) => Effect.flatMap(pauseNames(target), (names) => Effect.mapError(journal.use((held) => held.longestCooldown(names)), storeLockedBy));

  const pauseAtStart = (target: ConnectTarget) => Effect.orElseSucceed(pauseIn(target), () => undefined);

  const pauseAfter = (target: ConnectTarget, after: number) => Effect.catch(Effect.flatMap(pauseNames(target), (names) => journal.use((held) => held.cooldownAfter(names, after))), () => Effect.never);

  const pausedName = (target: Add | Repair) => (target.kind === "add" ? pauseNameOf(target.integration, target.site) : target.account);

  const pauseStored = (target: Add | Repair, origin: string, cooldown: Cooldown) =>
    Effect.uninterruptible(logged("The wait that a site asked for in a sign-in could not be stored", Effect.mapError(journal.use((held) => held.coolDown(pausedName(target), origin, cooldown)), storeLockedBy)));

  const pauseOf = (target: Add | Repair): SignInPause => {
    const name = pausedName(target);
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
          return Effect.uninterruptible(Effect.flatMap(cooldownUntil(reply), (cooldown) => pauseStored(target, origin, cooldown)));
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

  const found = (way: Way, recipe: CompiledRecipe, pause: SignInPause, asking: Asking) =>
    Effect.matchEffect(identified(way.key, pause, asking), { onFailure: (error) => Effect.succeed<SignInFinding>({ _tag: "Unknown", error }), onSuccess: (reports) => way.judged(foundIn(recipe, recipes.sameIdOf(recipe), reports)) }).pipe(Effect.map((finding): Event => ({ _tag: "Found", finding })));

  const opened = (key: string, origin: string, pause: SignInPause) =>
    Effect.timeoutOption(Effect.mapError(leases.window(key, origin, pause), windowError), openWithin).pipe(
      Effect.flatMap(Option.match({ onNone: () => Effect.fail(sessionUnavailable), onSome: (window) => Effect.succeed<Event>({ _tag: "Opened", window }) })),
    );

  const inWindow = (held: Held, way: Way, recipe: CompiledRecipe, restore: Restore): Effect.Effect<Event, CatalogError, Scope.Scope> => {
    const { state, target } = held;
    const pause = pauseOf(target);
    switch (state._tag) {
      case "Preparing":
        return Effect.map(restore(way.prepare), ({ look }) => ({ _tag: "Prepared", look }));
      case "Looking":
        return restore(found(way, recipe, pause, beforeWindow));
      case "Clearing":
        return Effect.as(Effect.mapError(strangerRemoved(leases, state.other), () => sessionUnavailable), { _tag: "Cleared" });
      case "Opening":
        return restore(opened(way.key, signInOrigin(recipe), pause));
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
          return refusal === undefined ? restore(found(way, recipe, pause, afterWindow)) : Effect.succeed<Event>({ _tag: "Found", finding: { _tag: "Unknown", error: refusal } });
        });
      case "Publishing":
        return recipes.isWithdrawn(recipe) ? Effect.fail(recipeRemoved) : way.publish(state.person);
      case "Stepping":
      case "Ended":
        return Effect.never;
    }
  };

  const windowPath = (held: Held, way: Way, recipe: CompiledRecipe, restore: Restore): Path => ({
    event: Effect.suspend(() => inWindow(held, way, recipe, restore)),
    judged: (event) => (recipes.isWithdrawn(recipe) ? Effect.succeed(refused(recipeRemoved)) : way.event(event)),
    moved: Effect.void,
  });

  const provenBy = (way: Way, integration: string, identity: ProvenIdentity) =>
    Effect.map(way.judged({ _tag: "Expected", person: personOf(integration, identity) }), (finding): Event => {
      switch (finding._tag) {
        case "Expected":
          return { _tag: "Proven", person: finding.person };
        case "Other":
          return refused({ _tag: "AccountIdentityMismatch" });
        case "Unknown":
          return refused(finding.error);
        case "Nobody":
          return refused(unverified);
      }
    });

  const stepPath = (held: Held, way: Way, source: SignInSource, restore: Restore): Path => {
    const { attempt, target } = held;
    const { integration, site } = target;
    let steps: Stepping | undefined;
    let proof: { readonly session: Session; readonly over: Effect.Effect<void> } | undefined;
    const begun = Effect.gen(function* () {
      const { folder } = yield* restore(way.prepare);
      const scope = yield* Scope.fork(yield* Effect.scope);
      const signIn = yield* Scope.provide(restore(source.begin({ attempt, site, account: target.kind === "repair" ? target.account : undefined, folder })), scope);
      held.prepared = true;
      steps = yield* stepping(source, signIn, {
        attempt,
        site,
        shown: () => shownIn(held),
        proven: (identity) =>
          Effect.suspend(() => {
            proof = { session: signIn.session(), over: Scope.close(scope, Exit.void) };
            return provenBy(way, integration, identity);
          }),
        paused: (cooldown) => Effect.as(pauseStored(target, `bridge:${integration}`, cooldown), refused(cooldownError(cooldown))),
      });
      return steps;
    });
    const published = (person: Person) => Effect.ensuring(way.publish(person, proof?.session), proof?.over ?? Effect.void);
    return {
      event: Effect.suspend(() => (held.state._tag === "Publishing" ? published(held.state.person) : Effect.flatMap(steps === undefined ? begun : Effect.succeed(steps), ({ event }) => restore(event)))),
      judged: way.event,
      moved: Effect.suspend(() => (steps === undefined ? Effect.void : restore(steps.moved))),
    };
  };

  const stepsOf = (held: Held, way: Way) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { provider } = held.target;
        const path = provider.by === "window" ? windowPath(held, way, provider.recipe, restore) : stepPath(held, way, provider.source, restore);
        while (!isOver(held)) {
          const publishes = held.state._tag === "Publishing";
          const event = yield* Effect.catch(path.event, (error) => Effect.succeed(refused(error)));
          yield* moved(held, publishes ? event : yield* path.judged(event));
          yield* path.moved;
        }
      }),
    );

  const run = (held: Held, way: Way) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* endsStored;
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
        yield* endsStored;
        yield* Scope.close(scope, Exit.void);
      }),
    );

  const unchanging = (integration: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const change = changing.get(integration);
      return change === undefined ? Effect.void : Effect.andThen(change.await, unchanging(integration));
    });

  const isCurrent = ({ integration, provider }: Add | Repair) => !changing.has(integration) && (provider.by === "window" ? Option.contains(recipes.of(integration), provider.recipe) : Option.contains(sources.of(integration), provider.source));

  const begin = (target: Add | Repair, caller: string, start: AcceptedStart | undefined) => {
    const held: Held = {
      attempt: start?.attempt ?? Bun.randomUUIDv7(),
      target,
      start,
      stored: false,
      steps: Deferred.makeUnsafe(),
      finished: Latch.makeUnsafe(),
      readers: new Set([caller]),
      prepared: false,
      showedCode: undefined,
      givenUp: 0,
      deniedAt: undefined,
      state: { _tag: "Preparing" },
      changed: Latch.makeUnsafe(),
      endedAt: 0,
    };
    const former = formerOf(target);
    attempts.set(held.attempt, held);
    const way = target.kind === "add" ? adding(held, target, former) : repairing(held, target, former);
    return Effect.as(Effect.map(leases.fork(way.key, during(run(held, way))), (fiber) => fiber.addObserver(() => held.finished.openUnsafe())), held);
  };

  type Beside = { readonly restore: Restore; readonly rival: (live: Held, reference: StartReference) => Effect.Effect<AccountConnectState, CatalogError>; readonly again: Effect.Effect<AccountConnectState, CatalogError> };

  const beginsOnce = (target: Add | Repair, caller: string, reference: StartReference | undefined, { restore, rival, again }: Beside, first: (held: Held) => Effect.Effect<AccountConnectState, CatalogError>) =>
    Effect.gen(function* () {
      if (reference === undefined) return yield* Effect.flatMap(begin(target, caller, undefined), first);
      const start = startOn(reference, target);
      yield* restore(stores.ensure);
      yield* fence.use((held) => Effect.andThen(startsCleared(held), held.startAccepted(start)));
      const live = liveIn(joinedBy(target));
      if (live !== undefined) return yield* rival(live, reference);
      if (isCurrent(target)) return yield* Effect.flatMap(begin(target, caller, start), first);
      yield* fence.use((held) => held.startDropped(start.attempt));
      return yield* restore(again);
    });

  const joinedTo = (live: Held, reference: StartReference | undefined, target: ConnectTarget) => (reference === undefined ? seen(live) : rivalOf(live, reference, target, true));

  const begun = (aim: ConnectTarget, target: Add | Repair, reference: StartReference | undefined, cooldown: Cooldown | undefined, again: Effect.Effect<AccountConnectState, CatalogError>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (!isCurrent(target)) return restore(again);
        const live = liveIn(joinedBy(target));
        if (live !== undefined) return joinedTo(live, reference, aim);
        return cooldown === undefined ? beginsOnce(target, callerOf(undefined), reference, { restore, again, rival: (held, given) => rivalOf(held, given, aim, true) }, seen) : Effect.fail(cooldownError(cooldown));
      }),
    );

  const providerOf = (integration: string, path: string, missing: CatalogError): Result.Result<Provider, CatalogError> => {
    const source = sources.of(integration);
    if (Option.isSome(source)) return Result.succeed({ by: "steps", source: source.value });
    const recipe = recipes.of(integration);
    if (Option.isNone(recipe)) return Result.fail(Option.isSome(recipes.known(integration)) ? recipes.missing(integration) : missing);
    return recipe.value.document.auth.kind === "anonymous" ? Result.fail(refusedAt(path, "This site needs no sign-in.")) : Result.succeed({ by: "window", recipe: recipe.value });
  };

  const connectedAt = (rows: ReadonlyArray<Registered>, integration: string) => rows.filter((row) => row.integration === integration && isConnected(row));

  const placeFree = (rows: ReadonlyArray<Registered>, integration: string, provider: Provider): Result.Result<void, CatalogError> => (limitOf(provider) === "one" && connectedAt(rows, integration).length > 0 ? Result.fail(limitReached) : Result.void);

  const addIn = (rows: ReadonlyArray<Registered>, { integration, label, site }: NewAccount) =>
    Result.gen(function* () {
      const provider = yield* providerOf(integration, "/integration", unknownIntegration(integration));
      yield* placeFree(rows, integration, provider);
      return { kind: "add", integration, site, provider, label } satisfies Add;
    });

  const rowIn = (rows: ReadonlyArray<Registered>, account: string) =>
    Result.gen(function* () {
      const row = rows.find((one) => one.account === account);
      if (row === undefined) return yield* Result.fail(unknownAccount(account));
      const { held } = row;
      if (held === undefined) return yield* Result.fail(refusedAt("/account", "This version does not support this account."));
      yield* remaining(row);
      return { ...row, held };
    });

  const repairIn = (rows: ReadonlyArray<Registered>, account: string) =>
    Result.gen(function* () {
      const row = yield* rowIn(rows, account);
      const { integration } = row;
      const provider = yield* providerOf(integration, "/account", recipeRemoved);
      if (!isConnected(row)) yield* placeFree(rows, integration, provider);
      return { kind: "repair", account, integration, provider, connection: row.held.connection, connected: isConnected(row) } satisfies Repair;
    });

  const targetIn = (rows: ReadonlyArray<Registered>, target: ConnectTarget): Result.Result<Add | Repair, CatalogError> => ("account" in target ? repairIn(rows, target.account) : addIn(rows, target));

  const ready = (integration: string) =>
    Effect.andThen(
      unchanging(integration),
      Effect.suspend(() => (Option.isNone(sources.of(integration)) && Option.isNone(recipes.of(integration)) ? registered.loaded(integration, "person") : Effect.void)),
    );

  const started = (target: ConnectTarget, reference: StartReference | undefined): Effect.Effect<AccountConnectState, CatalogError> =>
    Effect.suspend(() => {
      const live = liveIn("account" in target ? repairsOf(target.account) : addsOf(target));
      if (live !== undefined) return joinedTo(live, reference, target);
      return Effect.gen(function* () {
        if ("integration" in target) {
          yield* ready(target.integration);
          yield* Effect.fromResult(providerOf(target.integration, "/integration", unknownIntegration(target.integration)));
        }
        const rows = yield* registry.known;
        if ("account" in target) yield* ready((yield* Effect.fromResult(rowIn(rows, target.account))).integration);
        const found = yield* Effect.fromResult(targetIn(rows, target));
        const cooldown = yield* pauseAtStart(found);
        if (cooldown === undefined && found.provider.by === "window") yield* chromeThere;
        return yield* begun(target, found, reference, cooldown, started(target, reference));
      });
    });

  const referenceOf = (caller: string, target: ConnectTarget, attempt: string | undefined): StartReference | undefined => (attempt === undefined ? undefined : { attempt: idOf(attempt), caller, arguments: argumentsOf(target) });

  const start: Connects["start"] = (target, attempt) => {
    const reference = referenceOf(callerOf(undefined), target, attempt);
    return reference === undefined ? started(target, undefined) : named(reference, seen, started(target, reference));
  };

  type Choice = Result.Result<{ readonly held: Held } | { readonly integration: string; readonly begins: Result.Result<Add | Repair, CatalogError> }, CatalogError>;

  const severalOf = (integration: string) => Option.exists(sources.of(integration), ({ accounts }) => accounts === "several");

  const repairFor = (view: View, rows: ReadonlyArray<Registered>, account: string, now: number): Choice => {
    const row = rows.find((held) => held.account === account);
    if (row === undefined || !view.manages(account)) return Result.fail(grantDenied);
    const same = [...repairsOf(account), ...(isConnected(row) || severalOf(row.integration) ? [] : addsOf(row))];
    const held = liveIn(same) ?? lastIn(same);
    if (held !== undefined && (!isOver(held) || holdsAt(now, held))) return Result.succeed({ held });
    return Result.map(Result.andThen(repairNeeded(row), rowIn(rows, account)), ({ integration }) => ({ integration, begins: repairIn(rows, account) }));
  };

  const deniedIn = (view: View, held: ReadonlyArray<Held>, now: number) => {
    const ofPerson = lastIn(held.filter((one) => isOver(one) && one.target.kind === "add" && one.target.guest === undefined));
    return lastIn(held.filter((one) => one.deniedAt !== undefined && !view.manages(one.deniedAt) && holdsAt(now, one) && one.endedAt >= (ofPerson?.endedAt ?? 0)));
  };

  const addFor = (view: View, rows: ReadonlyArray<Registered>, target: NewAccount, now: number): Choice => {
    const { integration } = target;
    const several = severalOf(integration);
    const connected = several ? [] : connectedAt(rows, integration);
    if (connected.some(({ account }) => !view.sees(account))) return Result.fail(grantDenied);
    const live = liveIn(addsOf(target));
    if (live !== undefined) return Result.succeed({ held: live });
    if (connected.length > 0) return Result.fail(limitReached);
    const same = several ? addsOf(target) : among((other) => isAt(other, target));
    const held = liveIn(same) ?? deniedIn(view, same, now) ?? lastIn(same);
    const isAllowed = held?.deniedAt !== undefined && view.manages(held.deniedAt);
    if (held === undefined || (isOver(held) && (isAllowed || !holdsAt(now, held)))) return Result.succeed({ integration, begins: addIn(rows, target) });
    return held.target.kind === "repair" && !view.manages(held.target.account) ? Result.fail(grantDenied) : Result.succeed({ held });
  };

  const answerTo = (view: View, rows: ReadonlyArray<Registered>, held: Kept, now: number) =>
    Result.mapBoth(seenIn(held, now), {
      onSuccess: (phase): AccountConnectState => (phase.state === "connected" && phase.account !== undefined && !view.sees(phase.account) ? { state: "connected", attempt: phase.attempt } : phase),
      onFailure: (error): CatalogError => {
        const hidden = rows.filter(({ account }) => !view.sees(account));
        return error._tag === "AccountLimitReached" && connectedAt(hidden, held.target.integration).length > 0 ? grantDenied : withoutNames(error, hidden.map(({ account }) => account));
      },
    });

  const mayFollow = (guest: Guest, view: View, { readers, target }: Kept) => readers.has(callerOf(guest)) && (target.kind === "add" || view.manages(target.account));

  const startFor: Connects["startFor"] = (guest, target, attempt) => {
    const reference = referenceOf(callerOf(guest), target, attempt);
    const permitted = Effect.flatMap(guest.view, (view) => (view === undefined ? Effect.fail(grantDenied) : Effect.succeed(view)));
    const again = (kept: Kept) =>
      Effect.gen(function* () {
        const view = yield* permitted;
        if (!mayFollow(guest, view, kept)) return yield* Effect.fail(grantDenied);
        const rows = yield* registry.known;
        return yield* told(kept, (now) => answerTo(view, rows, kept, now));
      });
    const started = (loaded?: Result.Result<void, CatalogError>): Effect.Effect<AccountConnectState, CatalogError> =>
      Effect.gen(function* () {
        const chrome = yield* Effect.result(chromeThere);
        const cooldown = yield* pauseAtStart(target);
        const view = yield* permitted;
        const rows = yield* registry.known;
        const now = yield* Clock.currentTimeMillis;
        const joined = (held: Held) => {
          held.readers.add(callerOf(guest));
          return told(held, (at) => answerTo(view, rows, held, at));
        };
        const rival = (held: Held, given: StartReference) => rivalOf(held, given, target, mayFollow(guest, view, held));
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.suspend(() => {
            const again = (integration: string) => restore(Effect.andThen(unchanging(integration), started(loaded)));
            const choice = "account" in target ? repairFor(view, rows, target.account, now) : addFor(view, rows, target, now);
            if (Result.isFailure(choice)) return Effect.fail(choice.failure);
            if ("held" in choice.success) {
              const { held } = choice.success;
              if (isOver(held)) return cooldown === undefined ? joined(held) : Effect.fail(cooldownError(cooldown));
              return reference === undefined ? joined(held) : rival(held, reference);
            }
            const { integration, begins } = choice.success;
            if (changing.has(integration)) return again(integration);
            if (Option.isNone(sources.of(integration)) && Option.isNone(recipes.of(integration))) {
              const leaves = Effect.andThen(guest.leaves, Effect.fail(notLoaded));
              if (loaded === undefined) return restore(Effect.flatMap(Effect.result(Effect.raceFirst(registered.loaded(integration, "assistant"), leaves)), started));
              if (Result.isFailure(loaded)) return Effect.fail(loaded.failure);
            }
            if (Result.isFailure(begins)) return Effect.fail(begins.failure);
            if (cooldown !== undefined) return Effect.fail(cooldownError(cooldown));
            if (Result.isFailure(chrome) && begins.success.provider.by === "window") return Effect.fail(chrome.failure);
            return beginsOnce(begins.success.kind === "add" ? { ...begins.success, guest } : begins.success, callerOf(guest), reference, { restore, rival, again: again(integration) }, joined);
          }),
        );
      });
    return reference === undefined ? started() : Effect.andThen(permitted, named(reference, again, started()));
  };

  const finishIn = (held: Kept) => (held.state._tag === "Waiting" ? held.state.finish : undefined);

  const cooldownIn = (held: Kept) => (held.state._tag === "Waiting" ? held.state.cooldown : undefined);

  const another = (held: Kept, known: ConnectPhase, step: string | undefined) => {
    const [finish, cooldown] = [finishIn(held), cooldownIn(held)];
    const moves: Effect.Effect<void> = Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const phase = seenIn(held, now);
      return Result.isSuccess(phase) && phase.success.state === known && shownIn(held)?.step.shown.id === step && finishIn(held) === finish && cooldownIn(held) === cooldown ? Effect.andThen(held.changed.await, moves) : Effect.void;
    });
    return moves;
  };

  const asking = (held: Kept, step: string) => Effect.suspend(() => Effect.fromNullishOr(asksIn(held, step)).pipe(Effect.mapError(() => wrongStep)));

  const follow: Connects["follow"] = (attempt, known, step) =>
    Effect.gen(function* () {
      const held = yield* heldOf(attempt);
      if (known !== undefined) yield* Effect.interruptible(Effect.timeoutOption(another(held, known, step), followWithin));
      else if (step !== undefined && !isOver(held)) yield* asking(held, step);
      return yield* seen(held);
    });

  const followFor: Connects["followFor"] = (guest, attempt, known, step) => {
    const allowed = Effect.gen(function* () {
      const rows = yield* registry.known;
      const view = yield* guest.view;
      const held = yield* heldOf(attempt, callerOf(guest));
      if (view === undefined || !mayFollow(guest, view, held)) return yield* Effect.fail(receiptUnavailable);
      return { rows, view, held };
    });
    return Effect.gen(function* () {
      const { held: before } = yield* allowed;
      if (known !== undefined) yield* Effect.interruptible(Effect.timeoutOption(Effect.raceFirst(another(before, known, step), guest.leaves), followWithin));
      else if (step !== undefined && !isOver(before)) yield* asking(before, step);
      const { rows, view, held } = yield* allowed;
      return yield* told(held, (now) => answerTo(view, rows, held, now));
    });
  };

  const present: Connects["present"] = (attempt, step) =>
    Effect.gen(function* () {
      const held = yield* heldOf(attempt);
      const shown = shownIn(held);
      if (step !== undefined && shown?.step.shown.id !== step) return yield* Effect.fail(wrongStep);
      if (held.state._tag === "Waiting") yield* held.state.window.raise;
      if (shown?.taken === false && shown.step.raise !== undefined) yield* shown.step.raise;
      return yield* seen(held);
    });

  const handedOver = (kept: Kept, { shown: { id: step }, answer: taker }: OpenStep, answer: StepAnswer) =>
    Effect.gen(function* () {
      const held = attempts.get(kept.attempt);
      if (held === undefined) return yield* Effect.fail(wrongStep);
      if (!(yield* moved(held, { _tag: "Taken" }))) return isOver(held) ? { held, step: undefined } : yield* Effect.fail(wrongStep);
      taker.put(answer);
      return { held, step };
    });

  const checked = ({ held, step }: { readonly held: Kept; readonly step: string | undefined }) =>
    step === undefined ? seen(held) : Effect.andThen(Effect.interruptible(Effect.timeoutOption(Effect.andThen(another(held, "checking", step), another(held, "checking", undefined)), followWithin)), seen(held));

  const answeredBy = <E>(attempt: string, handing: (kept: Kept) => Effect.Effect<Parameters<typeof checked>[0], E>) =>
    Effect.flatMap(heldOf(attempt), (kept) => Effect.flatMap(isOver(kept) ? Effect.succeed({ held: kept, step: undefined }) : Effect.uninterruptible(handing(kept)), checked));

  const answer: PersonSteps["answer"] = (attempt, step, values) =>
    answeredBy(attempt, (kept) =>
      Effect.flatMap(asking(kept, step), ({ open, fields }) => {
        if (!isSameSet(Object.keys(values), fields.map(({ name }) => name))) return Effect.fail(wrongValues);
        const [misshapen] = fields.flatMap(misshapenIn(values));
        return misshapen === undefined ? handedOver(kept, open, { _tag: "Values", values }) : Effect.fail(misshapen);
      }),
    );

  const choose: PersonSteps["choose"] = (attempt, step, way) =>
    answeredBy(attempt, (kept) => {
      const open = openIn(kept, step);
      if (open === undefined) return Effect.succeed({ held: kept, step: undefined });
      return open.shown.ways?.some(({ id }) => id === way) === true ? handedOver(kept, open, { _tag: "Way", way }) : Effect.fail(wrongWay);
    });

  const show: PersonSteps["show"] = (attempt, step) =>
    Effect.gen(function* () {
      const held = yield* heldOf(attempt);
      const now = yield* Clock.currentTimeMillis;
      const open = openIn(held, step);
      return yield* Effect.mapError(Effect.fromNullishOr(open === undefined ? undefined : codeOf(open, now)), () => wrongStep);
    });

  const stoppedBy = (held: Held, event: Event) =>
    Effect.flatMap(moved(held, event), (moves) => (moves ? Effect.asVoid(Effect.forkDetach(Effect.flatMap(Deferred.await(held.steps), Fiber.interrupt))) : Effect.void));

  const stopped = (held: Held, by: "caller" | "engine") => stoppedBy(held, { _tag: "Cancel", by });

  const removed: Connects["removed"] = Effect.suspend(() =>
    Effect.forEach(
      [...attempts.values()].filter(({ target: { provider }, state }) => provider.by === "window" && recipes.isWithdrawn(provider.recipe) && state._tag !== "Publishing"),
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

  const givingUp: Connects["givingUp"] = (account) => (change) =>
    Effect.suspend(() => {
      const live = liveIn(repairsOf(account));
      if (live === undefined) return change;
      live.givenUp += 1;
      return Effect.tapError(change, () => Effect.sync(() => void (live.givenUp -= 1)));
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
      const live = attempts.get(held.attempt);
      if (live !== undefined) yield* stopped(live, "caller");
      return yield* seen(held);
    });

  const running: Connects["running"] = Effect.map(Clock.currentTimeMillis, (now) =>
    [...attempts.values()].flatMap((held): ReadonlyArray<RunningConnect> => {
      const { attempt, target, showedCode } = held;
      const phase = seenIn(held, now);
      if (Result.isFailure(phase) || !isRunning(phase.success.state)) return [];
      return [{ attempt, integration: target.integration, ...(target.site === undefined ? {} : { site: target.site }), ...(target.kind === "repair" ? { account: target.account } : {}), state: phase.success.state, ...(showedCode === undefined ? {} : { showedCode }) }];
    }),
  );

  const connects: Connects = { start, follow, present, cancel, startFor, followFor, givingUp, running, ended, repairs, between, removed };
  return Context.make(Connects, connects).pipe(Context.add(PersonSteps, { answer, choose, show }));
});

export const layerConnects = Layer.effectContext(make);
