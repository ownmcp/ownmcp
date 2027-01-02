import { AuthorCause, type AuthorFailure, type AuthorInput, type AuthorNext, type AuthorOutcome, type AuthorReceipt, type AuthorStanding, type AwaitedTarget, type CaptureCause, type CaptureDisposition, type CaptureHoldings, type ChangingAction, type ChangingInput, type DispatchState, type PageChange, type PageDialog } from "@ownmcp.dev/contracts/authoring";
import type { Acted, ActionReceipt, AuthorAction, AuthorChain, Settlement } from "@ownmcp.dev/core/dispatcher";
import type { Cooldown } from "@ownmcp.dev/core/executor";
import { type Custodian, CustodianUnavailable, type RedactedJson, type RedactedText } from "@ownmcp.dev/core/redact";
import { Clock, Duration, Effect, Exit, Option, Predicate, Schema, type Scope } from "effect";
import { areaOf, click, fieldOf, find, focusOf, focusing, type Handoff, hover, isInFront, navigate, password, type Pointer, press, scroll, sought, type, type Wanted } from "./actions.ts";
import { bind, type Bound, originOf, type Tab, type World, worldOf } from "./binding.ts";
import { type Answers, type Dialogs, type Listener, type Look, looks, makeListener } from "./listener.ts";
import type { PathFailure, PathFor } from "./path.ts";
import { type CookieObservation, type Marks, type Observation, type Observed, type Receipt, record } from "./recorder.ts";
import { makeRedacted, type PageRead, readPage, structureLimits, structureOf, type View } from "./snapshot.ts";
import { type Masking, maskingOf, type Taught } from "./taught.ts";

export type { Tab } from "./binding.ts";

export type NamedAction = { readonly kind: "navigate"; readonly address: RedactedText } | { readonly kind: "type"; readonly role: RedactedText; readonly number: number } | { readonly kind: "click" | "hover" | "scroll" | "press" | "wait" | "snapshot"; readonly target: RedactedJson };

export interface Loss {
  readonly cause: "closed" | "unreadable" | "diskFull";
}

export interface Ending {
  readonly dispatch: DispatchState;
  readonly outcome?: AuthorOutcome;
  readonly cause?: AuthorCause;
}

export interface Opening {
  readonly purpose: "externalMutation" | "observation";
  readonly source: "ownChrome";
}

export interface OpenRecording<E extends Loss = Loss> {
  readonly id: string;
  readonly action: (action: NamedAction) => Effect.Effect<void, E>;
  readonly request: (observation: Observation) => Effect.Effect<void, E>;
  readonly cookie: (cookie: CookieObservation) => Effect.Effect<void, E>;
  readonly observed: (observed: Observed) => Effect.Effect<void, E>;
  readonly outcome: (ending: Ending) => Effect.Effect<void, E>;
  readonly stopped: Effect.Effect<void>;
  readonly end: Effect.Effect<void, E>;
}

export type Standing = AuthorStanding | "otherAccount";

interface StoreError {
  readonly _tag: "SqlError";
}

export interface RunnerOptions {
  readonly chain: Pick<AuthorChain, "lookup" | "dispatch" | "captureEnded">;
  readonly session: string;
  readonly tab: Tab;
  readonly pathFor: PathFor;
  readonly offered: ReadonlySet<ChangingAction>;
  readonly toolOf: (action: ChangingAction) => string;
  readonly invalidates: (action: ChangingAction) => ReadonlyArray<string>;
  readonly allows: (action: AuthorInput["action"]) => Effect.Effect<boolean>;
  readonly standing: Effect.Effect<Standing>;
  readonly open: (opening: Opening) => Effect.Effect<OpenRecording, { readonly cause: CaptureCause }, Scope.Scope>;
  readonly required: ReadonlyArray<string>;
  readonly custodians: Effect.Effect<ReadonlyArray<Custodian>>;
  readonly marks: Marks;
  readonly taught: Taught;
  readonly masksEarlier: (masking: Masking) => Effect.Effect<void, unknown>;
  readonly isSessionOpen: (session: string) => Effect.Effect<boolean, StoreError>;
  readonly cools: (cooldown: Cooldown) => Effect.Effect<void, StoreError>;
}

const diskFull = 13;

const lookAgain = 100;

const SqlFailure = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.Literal("SqlError"), reason: Schema.Struct({ _tag: Schema.String, cause: Schema.optionalKey(Schema.Unknown) }) }));

const causeOf = (error: PathFailure | StoreError): AuthorCause => {
  switch (error._tag) {
    case "SqlError": {
      const reason = Option.getOrUndefined(SqlFailure(error))?.reason;
      if (reason?._tag === "LockTimeoutError") return { _tag: "StoreLocked", cause: "locked" };
      return Predicate.hasProperty(reason?.cause, "code") && reason.cause.code === diskFull ? { _tag: "StorageFull", cause: "diskFull" } : { _tag: "StoreRefused", cause: "unreadable" };
    }
    case "Cooldown":
      return { _tag: "CoolingDown", until: error.until, untilOrigin: error.untilOrigin };
    case "StoreLocked":
      return { _tag: "StoreLocked", cause: "locked" };
    case "StorageFull":
      return { _tag: "StorageFull", cause: "diskFull" };
    case "StoreRefused":
      return { _tag: "StoreRefused", cause: "unreadable" };
    case "OutcomeUnknown":
    case "GrantDenied":
    case "AccountPaused":
    case "OriginDenied":
    case "SessionChanged":
    case "SignedOut":
      return { _tag: error._tag };
    default:
      return { _tag: "SessionUnavailable" };
  }
};

const spaceNext: AuthorNext = { kind: "ask_the_user", read: "storage show" };

const nextOf = (cause: AuthorCause): AuthorNext => {
  switch (cause._tag) {
    case "GrantDenied":
    case "ActionWithheld":
    case "AccountPaused":
    case "SessionUnavailable":
    case "StoreRefused":
    case "PasswordField":
      return { kind: "ask_the_user" };
    case "CoolingDown":
      return { kind: "wait_until", until: cause.until };
    case "OriginDenied":
      return { kind: "repair_integration" };
    case "SessionChanged":
    case "TargetCovered":
    case "TooManyDialogs":
      return { kind: "look_first" };
    case "SignedOut":
      return { kind: "sign_in_again" };
    case "TargetMissing":
    case "PredecessorUnknown":
      return { kind: "correct_input" };
    case "CaptureUnavailable":
      return cause.cause === "storeFull" || cause.cause === "diskFull" ? spaceNext : { kind: "ask_the_user" };
    case "StorageFull":
      return spaceNext;
    case "StoreLocked":
      return { kind: "call_again" };
    case "PredecessorTaken":
      return { kind: "look_first", after: cause.winner };
    case "PredecessorRunning":
      return { kind: "look_then_open_session" };
    case "AttemptOpen":
      return { kind: "look_then_call_without_repeat" };
    case "SessionEnded":
      return { kind: "open_session" };
    case "OutcomeUnknown":
      return { kind: "check_outcome" };
  }
};

const refused = (cause: AuthorCause, dispatch: DispatchState = cause._tag === "OutcomeUnknown" ? "unknown" : "not-started", next = nextOf(cause)): AuthorFailure => ({ _tag: "AuthorFailure", dispatch, cause, next });

const sited = (failure: AuthorFailure, site: Site): AuthorFailure => (failure.cause._tag === "GrantDenied" ? failure : { ...failure, ...site });

const refuse = (cause: AuthorCause) => Effect.fail(refused(cause));

const captureUnavailable = (cause: CaptureCause): AuthorCause => ({ _tag: "CaptureUnavailable", cause });

const lostBefore = (cause: Loss["cause"]) => captureUnavailable(cause === "closed" ? "locked" : cause);

const isCause = Schema.is(AuthorCause);

const missing: AuthorCause = { _tag: "TargetMissing", found: 0 };

const aimedAt: ReadonlySet<AuthorCause["_tag"]> = new Set(["TargetMissing", "TargetCovered", "SessionChanged"]);

const lookedWithin = Duration.seconds(3);

const unreachable: AuthorCause = { _tag: "SessionUnavailable" };

const Seen = Schema.decodeUnknownOption(
  Schema.Struct({
    page: Schema.String,
    outcome: Schema.Literals(["delivered", "navigated", "download", "failed", "superseded", "unconfirmed"]),
    change: Schema.Literals(["none", "sameDocument", "newDocument", "closed"]),
    settled: Schema.Boolean,
    atEnd: Schema.optionalKey(Schema.Boolean),
  }),
);

type SeenAttempt = { readonly dispatch: DispatchState; readonly outcome: AuthorOutcome; readonly page?: string; readonly change?: PageChange; readonly settled?: boolean; readonly atEnd?: boolean };

const attemptOf = ({ attempt }: ActionReceipt): SeenAttempt => {
  switch (attempt.state) {
    case "pending":
      return { dispatch: "unknown", outcome: "running" };
    case "committed":
      return { dispatch: "sent", ...Option.getOrElse(Seen(attempt.value), () => ({ outcome: "unconfirmed" as const })) };
    case "rejected":
      return attempt.retry === "as_is" ? { dispatch: "not-started", outcome: "notSent" } : { dispatch: "unknown", outcome: "OutcomeUnknown" };
    default:
      return { dispatch: "unknown", outcome: "OutcomeUnknown" };
  }
};

const nextAfter = ({ outcome, change }: SeenAttempt, after: string): AuthorNext => {
  if (outcome === "running") return { kind: "look_then_open_session" };
  if (outcome === "OutcomeUnknown") return { kind: "check_outcome", after };
  if (outcome === "delivered" && change !== "closed") return { kind: "continue", after };
  if (outcome === "navigated") return { kind: "continue", after };
  return { kind: "look_first", after };
};

const receiptOf = (receipt: ActionReceipt): AuthorReceipt => {
  const seen = attemptOf(receipt);
  return { id: receipt.id, ...seen, capture: receipt.capture, next: nextAfter(seen, receipt.id) };
};

export const endingOf = (receipt: ActionReceipt): Ending => {
  const { dispatch, outcome } = attemptOf(receipt);
  return { dispatch, outcome: outcome === "running" ? "OutcomeUnknown" : outcome };
};

const refusalOf = (acted: Acted): AuthorCause => {
  if (acted._tag === "Taken") return { _tag: "PredecessorTaken", winner: acted.winner };
  if (acted._tag === "RepeatOpen") return { _tag: "AttemptOpen", attempt: acted.attempt };
  if (acted._tag !== "Unusable") return { _tag: "PredecessorTaken", winner: acted.receipt.id };
  if (acted.reason === "predecessorRunning") return { _tag: "PredecessorRunning" };
  return { _tag: acted.reason === "unknownPredecessor" || acted.reason === "invalidRepeat" ? "PredecessorUnknown" : "SessionEnded" };
};

const stoppedBy = (exit: Exit.Exit<unknown, AuthorFailure>, otherwise: DispatchState): Ending => {
  const failure = Option.getOrUndefined(Exit.findErrorOption(exit));
  return failure === undefined ? { dispatch: otherwise } : { dispatch: failure.dispatch, cause: failure.cause };
};

type Restore = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

const masked = <A, E>(work: (restore: Restore) => Effect.Effect<A, E, Scope.Scope>) => Effect.scoped(Effect.uninterruptibleMask(work));

interface Kept {
  readonly disposition: CaptureDisposition;
  readonly holds?: CaptureHoldings;
}

type Site = Answers & { readonly standing?: AuthorStanding; readonly dialogs?: ReadonlyArray<PageDialog>; readonly furtherDialogs?: number };

const named: ReadonlySet<AuthorCause["_tag"]> = new Set(["PasswordField", "TooManyDialogs"]);

const refusedPage = ({ dialogs = [], furtherDialogs = 0 }: Site) => furtherDialogs > 0 || dialogs.some(({ answer }) => answer !== "confirmed");

const afterDialogs = (next: AuthorNext, site: Site): AuthorNext => (next.kind === "continue" && refusedPage(site) ? { ...next, kind: "look_first" } : next);

type Heard = Effect.Effect<Answers>;

const nothing: Heard = Effect.succeed({});

interface Sight {
  readonly outcome: "observed" | "found" | "elapsed";
  readonly look: Look;
  readonly loader: string;
  readonly read?: PageRead;
}

const keptOf = ({ closed, hops, unheard, sockets, candidates, proposed }: Receipt): Kept => ({
  disposition: closed === "lost" ? "lost" : "complete",
  holds: { hops, unheard, sockets, candidates, ...(proposed === undefined ? {} : { proposed }) },
});

const unsent: Settlement = { outcome: "rejected", retry: "as_is" };

const commandOf = ({ after: _, ...command }: ChangingInput): AuthorAction["command"] => ({ ...command, ...("target" in command && command.target !== undefined ? { target: { ...command.target } } : {}) });

const lettersOf = () => Array.from(crypto.getRandomValues(new Uint8Array(3)), (byte) => String.fromCharCode(97 + (byte % 26))).join("");

const runnerWith = (options: RunnerOptions, listener: Listener<StoreError>) => {
  const { chain, session, tab, offered, toolOf, invalidates, allows, standing, open, required, custodians, marks, taught, masksEarlier, isSessionOpen } = options;

  const pointer: Pointer = {};

  const letters = lettersOf();
  let count = 0;
  const numbered = () => `${letters}${(count += 1)}`;
  let listed: (View & { readonly loader: string }) | undefined;

  const asked = (live: Live, { named: dialogs, further }: Dialogs): Effect.Effect<Site> =>
    Effect.gen(function* () {
      if (dialogs.length === 0) return further === 0 ? {} : { furtherDialogs: further };
      const isReadable = taught.late().length === 0 && (yield* allows("snapshot")) && (yield* Effect.match(live.stands, { onFailure: () => false, onSuccess: () => true }));
      const { page } = yield* redacting;
      const copies = yield* Effect.forEach(dialogs, ({ text, ...dialog }) =>
        Effect.map(text === undefined || !isReadable ? Effect.succeed(undefined) : page(text), (copy): PageDialog => ({ ...dialog, ...(copy === undefined ? {} : { text: copy.slice(0, structureLimits.dialog) }) })),
      );
      return { dialogs: copies, ...(further === 0 ? {} : { furtherDialogs: further }) };
    });

  const allowed = (action: AuthorInput["action"]) => Effect.flatMap(allows(action), (isAllowed) => (isAllowed ? Effect.void : refuse({ _tag: "GrantDenied" })));

  const redacting = makeRedacted({ required, custodians, marks, taught });

  const masks = Effect.gen(function* () {
    const late = taught.late();
    const masking = taught.isLost() ? Effect.succeed<Masking>(() => Effect.fail(new CustodianUnavailable({ custodian: "taught" }))) : maskingOf(late, marks);
    const isMasked = (late.length === 0 && !taught.isLost()) || (yield* Effect.isSuccess(Effect.flatMap(masking, masksEarlier)));
    if (isMasked) taught.settles(late);
    return isMasked && taught.learnt() !== undefined;
  });

  const shows = (read: PageRead) => Effect.suspend(() => (taught.late().length > 0 ? Effect.succeed(undefined) : Effect.flatMap(redacting, ({ page }) => structureOf(read, page, numbered))));

  const recording = (input: AuthorInput, bound: Bound, restore: Restore) =>
    Effect.gen(function* () {
      if (input.action === "type") taught.types(input.text);
      const typed = taught.typed();
      const opened = yield* Effect.mapError(open({ purpose: input.after === undefined ? "observation" : "externalMutation", source: "ownChrome" }), ({ cause }) => captureUnavailable(cause));
      let stood: AuthorStanding | undefined;
      const stands = Effect.flatMap(standing, (held) => {
        if (held === "otherAccount") return Effect.fail<AuthorCause>({ _tag: "SessionChanged" });
        stood = held;
        return Effect.void;
      });
      const site = (answers: Answers): Site => ({ ...(stood === undefined ? {} : { standing: stood }), ...answers });
      const halted = Effect.andThen(opened.stopped, Effect.fail(captureUnavailable("locked")));
      const isOpen = Effect.raceFirst(halted, Effect.yieldNow);

      let startedAt: number | undefined;
      let navigation: { readonly loader: string; readonly address: string } | undefined;
      const begins = Effect.flatMap(Clock.currentTimeMillis, (at) => Effect.sync(() => void (startedAt ??= at)));

      const recorder = yield* record({
        generation: tab.generation,
        target: tab.target,
        navigates: input.action === "navigate",
        typed,
        types: input.action === "type",
        required,
        custodians,
        marks,
        taught,
        sink: { request: opened.request, cookie: opened.cookie, observed: opened.observed, stopped: opened.stopped },
      }).pipe(restore, Effect.exit);

      const stops = Effect.gen(function* () {
        const at = startedAt ?? (yield* Clock.currentTimeMillis);
        const held = yield* Effect.exit(Exit.isFailure(recorder) ? Effect.succeed<Kept>({ disposition: "complete" }) : Effect.map(recorder.value.end({ startedAt: at, listeners: [], ...(navigation === undefined ? {} : { navigation }) }), keptOf));
        return (ending: Ending) =>
          opened.outcome(ending).pipe(
            Effect.andThen(held),
            Effect.flatMap((kept) => Effect.map(masks, (isMasked): Kept => (isMasked ? kept : { disposition: "lost" }))),
            Effect.tap(() => opened.end),
            Effect.match({
              onFailure: ({ cause }): Kept => ({ disposition: cause === "unreadable" || cause === "diskFull" ? "pending" : "lost" }),
              onSuccess: (kept) => kept,
            }),
          );
      });

      const prepared = Effect.gen(function* () {
        const { loader, frame } = yield* Effect.mapError(recorder, () => unreachable);
        if (loader !== bound.loader || frame !== bound.frame) return yield* Effect.fail<AuthorCause>({ _tag: "SessionChanged" });
        yield* stands;
        yield* bound.check;
        return yield* redacting;
      });

      const names = (action: NamedAction) => Effect.mapError(opened.action(action), ({ cause }) => lostBefore(cause));

      return { id: opened.id, bound, halted, isOpen, stands, site, begins, navigates: (to: { readonly loader: string; readonly address: string }) => void (navigation = to), prepared, names, stops, number: typed.length };
    });

  type Live = Effect.Success<ReturnType<typeof recording>>;

  const reached = <A, R>(seen: Effect.Effect<A, unknown, R>) => Effect.mapError(seen, (error): AuthorCause => (isCause(error) ? error : unreachable));

  const targeted = (world: World, target: Wanted) => reached(sought(world, target));

  const aimed = (bound: Bound, input: ChangingInput) =>
    Effect.gen(function* () {
      const target = "target" in input ? input.target : undefined;
      if (target?.ref === undefined) return { world: yield* reached(worldOf(bound)), ...(target === undefined ? {} : { target }) };
      const at = listed?.loader === bound.loader ? listed.refs.get(target.ref) : undefined;
      if (at === undefined || listed === undefined) return yield* Effect.fail(missing);
      return { world: yield* reached(worldOf(bound, listed.context)), target: { at } };
    });

  const freshList = (live: Live) =>
    Effect.gen(function* () {
      if (!(yield* allows("snapshot"))) return undefined;
      yield* live.isOpen;
      yield* live.stands;
      const bound = yield* bind(tab);
      const watching = yield* listener.watch(bound);
      const world = yield* worldOf(bound);
      const read = yield* readPage(world);
      yield* bound.check;
      yield* live.isOpen;
      return { read, loader: bound.loader, looked: watching.looked, answers: yield* watching.answers };
    }).pipe(Effect.timeoutOption(lookedWithin), Effect.match({ onFailure: () => undefined, onSuccess: Option.getOrUndefined }));

  type Redacted = Effect.Success<Live["prepared"]>;

  const planned = (live: Live, redacted: Redacted, { world, target }: { readonly world: World; readonly target?: Wanted }, input: ChangingInput) =>
    Effect.gen(function* () {
      const around = target === undefined ? {} : yield* targeted(world, target);
      const given = target === undefined || "at" in target ? {} : target;
      switch (input.action) {
        case "navigate":
          yield* live.names({ kind: "navigate", address: yield* redacted.text(input.address) });
          return (handoff: Handoff) => navigate(handoff, input.address);
        case "click":
        case "hover": {
          if (target === undefined || (yield* reached(areaOf(world))) === "hidden") return yield* Effect.fail(missing);
          yield* live.names({ kind: input.action, target: yield* redacted.fields({ ...given }, around) });
          return (handoff: Handoff) => (input.action === "hover" ? hover : click)(handoff, target);
        }
        case "scroll":
          yield* live.names({ kind: "scroll", target: yield* redacted.fields({ direction: input.direction, ...given }, around) });
          return (handoff: Handoff) => scroll(handoff, input.direction, target);
        case "type": {
          const { role, isEditable, isPassword } = yield* reached(fieldOf(world));
          if (isPassword) return yield* Effect.fail(password);
          if (!isEditable || target === undefined) return yield* Effect.fail(missing);
          yield* live.names({ kind: "type", role: yield* redacted.text(role), number: live.number });
          return (handoff: Handoff) => type(handoff, target, input.text);
        }
        case "press":
          if (input.key === "Space" && (yield* reached(focusOf({ bound: live.bound, world }))) === "password") return yield* Effect.fail(password);
          yield* live.names({ kind: "press", target: yield* redacted.fields({ key: input.key }) });
          return (handoff: Handoff) => press(handoff, input.key);
      }
    });

  const changing = (input: ChangingInput): Effect.Effect<AuthorReceipt, AuthorFailure> =>
    Effect.gen(function* () {
      if (!offered.has(input.action)) return yield* refuse({ _tag: "ActionWithheld" });
      const action: AuthorAction = { session, after: input.after, tool: toolOf(input.action), command: commandOf(input) };

      const answered = (acted: Exclude<Effect.Success<ReturnType<typeof chain.lookup>>, { readonly _tag: "Free" }>): Effect.Effect<AuthorReceipt, AuthorFailure> => {
        if (acted._tag === "Recorded") return Effect.succeed(receiptOf(acted.receipt));
        const cause = refusalOf(acted);
        return cause._tag === "AttemptOpen" ? Effect.fail(refused(cause, "not-started", { ...nextOf(cause), after: input.after })) : refuse(cause);
      };

      const position = yield* Effect.mapError(chain.lookup(action), (error) => refused(causeOf(error)));
      if (position._tag !== "Free") return yield* answered(position);
      if (input.action === "navigate" && originOf(input.address) !== tab.origin) return yield* refuse({ _tag: "OriginDenied" });

      return yield* masked((restore) =>
        Effect.gen(function* () {
          const bound = yield* Effect.mapError(restore(bind(tab)), refused);
          const live = yield* Effect.mapError(recording(input, bound, restore), refused);

          let [stopped, heard, questions]: [AuthorCause | undefined, Heard, Effect.Effect<Site>] = [undefined, nothing, Effect.succeed({})];

          const acts = Effect.gen(function* () {
            const watching = yield* Effect.mapError(listener.watch(bound), refused);
            [heard, questions] = [watching.answers, Effect.flatMap(watching.dialogs, (dialogs) => asked(live, dialogs))];
            const redacted = yield* Effect.mapError(live.prepared, refused);
            const aim = yield* Effect.mapError(aimed(bound, input), refused);
            const { world } = aim;
            const plan = yield* Effect.mapError(planned(live, redacted, aim, input), refused);
            yield* Effect.mapError(listener.kept, (error) => refused(causeOf(error)));
            yield* Effect.mapError(bound.check, refused);

            const send = (notAfter: number): Effect.Effect<Settlement> => {
              let [hasLeft, isProven] = [false, false];
              const inTime = Effect.flatMap(Clock.currentTimeMillis, (now) => (now < notAfter ? Effect.void : Effect.fail<AuthorCause>({ _tag: "StoreLocked", cause: "locked" })));
              const proven = Effect.suspend(() => (isProven ? Effect.void : Effect.andThen(live.stands, Effect.sync(() => void (isProven = true)))));
              const check = Effect.all([proven, bound.check, live.isOpen, inTime, watching.check], { discard: true });
              const preparing: Handoff["preparing"] = (work) => Effect.andThen(live.begins, work);
              const acting: Handoff["acting"] = (method, params, within) =>
                preparing(
                  Effect.suspend(() => {
                    hasLeft = true;
                    return bound.call(method, params, within);
                  }),
                );
              const performed = Effect.flatMap(plan({ bound, world, check, halted: live.halted, pointer, pathFor: (press) => Effect.mapError(options.pathFor(press), causeOf), left: Effect.map(Clock.currentTimeMillis, (now) => notAfter - now), preparing, acting, withdrawn: Effect.sync(() => void (hasLeft = false)) }), (ended) => ended(watching));
              const shown = Effect.gen(function* () {
                yield* check;
                const { outcome, loader, atEnd } = yield* preparing(bound.call(...focusing(true))).pipe(Effect.andThen(performed), Effect.ensuring(Effect.ignore(bound.call(...focusing(false)))));
                return { outcome, loader, atEnd, look: yield* watching.settled(looks.longest) };
              });
              return Effect.gen(function* () {
                const { outcome, look, loader, atEnd } = yield* input.action === "navigate" || (yield* isInFront(world)) ? performed : shown;
                if (yield* watching.flooded) stopped = { _tag: "TooManyDialogs" };
                if (loader !== undefined && input.action === "navigate") live.navigates({ loader, address: input.address });
                return { outcome: "committed", value: { page: yield* bound.pageOf(look.loader), outcome, change: look.change, settled: look.settled, ...(atEnd === undefined ? {} : { atEnd: atEnd && look.settled }) } } satisfies Settlement;
              }).pipe(
                Effect.catch((error) =>
                  Effect.sync((): Settlement => {
                    if (isCause(error) && named.has(error._tag)) stopped = error;
                    if (hasLeft) return { outcome: "maybe_committed" };
                    stopped = isCause(error) ? error : unreachable;
                    return unsent;
                  }),
                ),
              );
            };

            return yield* Effect.mapError(chain.dispatch(action, { origin: tab.origin, capture: live.id, invalidates: invalidates(input.action), send }), (error) => refused(causeOf(error)));
          });

          const exit = yield* Effect.exit(restore(acts));
          const refusal = Option.getOrUndefined(Exit.findErrorOption(exit));
          const isUnsent = stopped !== undefined && Exit.isSuccess(exit) && exit.value._tag === "Won" && attemptOf(exit.value.receipt).outcome === "notSent";
          const fresh = isUnsent || (refusal !== undefined && aimedAt.has(refusal.cause._tag)) ? yield* restore(freshList(live)) : undefined;
          const ends = yield* live.stops;
          yield* Effect.ignore(Effect.tapError(listener.kept, () => Effect.logError("The store could not keep the wait that a website asked for, so the next action stays back until it can.")));
          const acted = Exit.isSuccess(exit) ? exit.value : yield* Effect.orElseSucceed(chain.lookup(action), () => undefined);
          const own = acted !== undefined && "receipt" in acted && acted.receipt.capture.id === live.id ? acted.receipt : undefined;
          const reason: { readonly cause?: AuthorCause } = stopped === undefined ? {} : { cause: stopped };
          const ending: Ending = own !== undefined ? { ...endingOf(own), ...reason } : Exit.isSuccess(exit) ? { dispatch: "not-started", cause: refusalOf(exit.value) } : stoppedBy(exit, acted === undefined ? "unknown" : "not-started");
          const { disposition, holds } = yield* ends(ending);
          const site: Site = { ...live.site({ ...(yield* heard), ...fresh?.answers }), ...(yield* questions) };
          const kept: CaptureDisposition = own === undefined ? disposition : yield* Effect.match(chain.captureEnded(own.id, disposition), { onFailure: () => "pending" as const, onSuccess: () => disposition });
          const seen = fresh !== undefined && (yield* allows("snapshot")) ? yield* shows(fresh.read) : undefined;
          if (fresh !== undefined && seen !== undefined) {
            yield* fresh.looked;
            listed = { ...seen, loader: fresh.loader };
          }
          const list = seen === undefined ? {} : { structure: seen.structure };
          if (Exit.isFailure(exit)) {
            if (refusal !== undefined && seen !== undefined) return yield* Effect.fail<AuthorFailure>({ ...refusal, ...list, ...site, next: { kind: "correct_input", after: input.after } });
            if (refusal === undefined) return yield* Effect.failCause(exit.cause);
            if (refusal.cause._tag !== "OutcomeUnknown") return yield* Effect.fail(sited(refusal, site));
            return yield* Effect.fail(sited(refused(refusal.cause, "unknown", own?.attempt.state === "pending" ? { kind: "look_then_open_session" } : nextOf(refusal.cause)), site));
          }
          if (exit.value._tag !== "Won") return yield* answered(exit.value);
          const receipt = receiptOf({ ...exit.value.receipt, capture: { id: live.id, disposition: kept } });
          return {
            ...receipt,
            next: afterDialogs(receipt.next, site),
            ...reason,
            ...list,
            ...site,
            ...(seen !== undefined ? { next: { kind: "correct_input", after: receipt.id } } : {}),
            capture: { ...receipt.capture, ...(holds === undefined ? {} : { holds }) },
            ...(reason.cause !== undefined && named.has(reason.cause._tag) ? { next: { ...nextOf(reason.cause), after: receipt.id } } : {}),
          } satisfies AuthorReceipt;
        }),
      );
    });

  const observing = (input: Exclude<AuthorInput, ChangingInput>): Effect.Effect<AuthorReceipt, AuthorFailure> =>
    masked((restore) =>
      Effect.gen(function* () {
        if (!(yield* Effect.mapError(isSessionOpen(session), (error) => refused(causeOf(error))))) return yield* refuse({ _tag: "SessionEnded" });
        const bound = yield* Effect.mapError(restore(bind(tab)), refused);
        const live = yield* Effect.mapError(recording(input, bound, restore), refused);
        let [hasLooked, heard, looked, questions]: [boolean, Heard, Effect.Effect<void>, Effect.Effect<Site>] = [false, nothing, Effect.void, Effect.succeed({})];

        const waited = (first: World, target: AwaitedTarget, until: number, seen: Effect.Effect<Look>) =>
          Effect.gen(function* () {
            let world: World | undefined = first;
            const looked = Effect.gen(function* () {
              world ??= yield* worldOf(bound);
              return yield* find(world, target);
            });
            for (;;) {
              const count = yield* Effect.catchIf(looked, ({ _tag }) => _tag === "Refused" || _tag === "SessionChanged", () => Effect.sync(() => void (world = undefined)));
              yield* seen;
              if (count !== undefined && count > 0) return "found" as const;
              const left = until - (yield* Clock.currentTimeMillis);
              if (left <= 0) return "elapsed" as const;
              yield* Effect.sleep(Math.min(left, lookAgain));
            }
          });

        const sees = Effect.gen(function* () {
          const watching = yield* listener.watch(bound);
          questions = Effect.flatMap(watching.dialogs, (dialogs) => asked(live, dialogs));
          const redacted = yield* live.prepared;
          const target = input.action === "wait" && input.target !== undefined ? { ...input.target } : {};
          yield* live.names({ kind: input.action, target: yield* redacted.fields(target) });
          [heard, looked] = [watching.answers, watching.looked];
          const world = yield* worldOf(bound);
          yield* bound.check;
          yield* live.isOpen;
          yield* live.begins;
          hasLooked = true;
          if (input.action === "snapshot") {
            const read = yield* readPage(world);
            yield* bound.check;
            return { outcome: "observed", look: yield* watching.now, loader: bound.loader, read } satisfies Sight as Sight;
          }
          const until = (yield* Clock.currentTimeMillis) + input.upTo;
          const outcome = input.target === undefined ? undefined : yield* waited(world, input.target, until, watching.now);
          const look = yield* outcome === undefined ? watching.settled(input.upTo) : watching.now;
          const { loader } = yield* bound.place;
          return { outcome: outcome ?? (look.settled ? "observed" : "elapsed"), look, loader } satisfies Sight as Sight;
        }).pipe(Effect.mapError((error) => refused(isCause(error) ? error : unreachable, hasLooked ? "sent" : "not-started")));

        const exit = yield* Effect.exit(restore(sees));
        const ends = yield* live.stops;
        const judged = yield* Effect.exit(
          Effect.gen(function* () {
            yield* Effect.mapError(listener.kept, (error) => refused(causeOf(error), "sent"));
            const sight = yield* exit;
            yield* Effect.mapError(allowed(input.action), ({ cause, next }) => refused(cause, "sent", next));
            return sight;
          }),
        );
        const { disposition, holds } = yield* ends(Exit.isSuccess(judged) ? { dispatch: "sent", outcome: judged.value.outcome } : stoppedBy(judged, hasLooked ? "sent" : "not-started"));
        const site: Site = { ...live.site(yield* heard), ...(yield* questions) };
        const { outcome, look, loader, read } = yield* Effect.mapError(judged, (failure) => sited(failure, site));
        const view = read === undefined ? undefined : yield* shows(read);
        yield* looked;
        if (view !== undefined) listed = { ...view, loader };
        return {
          id: crypto.randomUUID(),
          page: yield* bound.pageOf(loader),
          dispatch: "sent",
          outcome,
          capture: { id: live.id, disposition, ...(holds === undefined ? {} : { holds }) },
          change: look.change,
          settled: look.settled,
          ...(view === undefined ? {} : { structure: view.structure }),
          ...site,
          next: afterDialogs({ kind: "continue" }, site),
        } satisfies AuthorReceipt;
      }),
    );

  return (input: AuthorInput): Effect.Effect<AuthorReceipt, AuthorFailure> => Effect.andThen(allowed(input.action), input.after === undefined ? observing(input) : changing(input));
};

export const makeRunner = (options: RunnerOptions) => Effect.map(makeListener(options.tab, options.taught.entered, options.cools), (listener) => runnerWith(options, listener));

export type Runner = Effect.Success<ReturnType<typeof makeRunner>>;
