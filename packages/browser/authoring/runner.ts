import { AuthorCause, type AuthorFailure, type AuthorInput, type AuthorNext, type AuthorOutcome, type AuthorReceipt, type AuthorTarget, type CaptureCause, type CaptureDisposition, type CaptureHoldings, type ChangingAction, type ChangingInput, type DispatchState, type PageChange, type PageStructure } from "@ownmcp/contracts/authoring";
import type { ToolResultError } from "@ownmcp/contracts/errors";
import type { ActionReceipt, AuthorAction, AuthorChain, Settlement } from "@ownmcp/core/dispatcher";
import type { Cooldown } from "@ownmcp/core/executor";
import type { Custodian, RedactedJson, RedactedText } from "@ownmcp/core/redact";
import { Clock, DateTime, Effect, Exit, Option, Predicate, Result, Schema, type Scope } from "effect";
import { click, fieldOf, find, focusing, type Handoff, type Look, looks, navigate, pointOf, press, stageOf, type, watch } from "./actions.ts";
import { bind, type Bound, originOf, type Tab } from "./binding.ts";
import { type Marks, type Observation, type Observed, type Receipt, record } from "./recorder.ts";
import { makeRedacted, structureOf } from "./snapshot.ts";

export type { Tab } from "./binding.ts";

export type NamedAction = { readonly kind: "navigate"; readonly address: RedactedText } | { readonly kind: "type"; readonly role: RedactedText } | { readonly kind: "click" | "press" | "wait" | "snapshot"; readonly target: RedactedJson };

export interface Loss {
  readonly cause: "closed" | "unreadable" | "diskFull";
}

export interface OpenRecording<E extends Loss = Loss> {
  readonly id: string;
  readonly action: (action: NamedAction) => Effect.Effect<void, E>;
  readonly request: (observation: Observation) => Effect.Effect<void, E>;
  readonly observed: (observed: Observed) => Effect.Effect<void, E>;
  readonly stopped: Effect.Effect<void>;
  readonly end: Effect.Effect<void, E>;
}

export type Standing = "signedIn" | "signedOut" | "otherAccount" | "unavailable";

export interface RunnerOptions {
  readonly chain: Pick<AuthorChain, "lookup" | "dispatch" | "captureEnded">;
  readonly session: string;
  readonly tab: Tab;
  readonly offered: ReadonlySet<ChangingAction>;
  readonly toolOf: (action: ChangingAction) => string;
  readonly invalidates: (action: ChangingAction) => ReadonlyArray<string>;
  readonly allows: (action: AuthorInput["action"]) => Effect.Effect<boolean>;
  readonly standing: Effect.Effect<Standing>;
  readonly open: Effect.Effect<OpenRecording, { readonly cause: CaptureCause }, Scope.Scope>;
  readonly required: ReadonlyArray<string>;
  readonly custodians: Effect.Effect<ReadonlyArray<Custodian>>;
  readonly marks: Marks;
}

const diskFull = 13;

const lookAgain = 100;

const SqlFailure = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.Literal("SqlError"), reason: Schema.Struct({ _tag: Schema.String, cause: Schema.optionalKey(Schema.Unknown) }) }));

const causeOf = (error: ToolResultError | { readonly _tag: "SqlError" }): AuthorCause => {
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
      return { kind: "ask_the_user" };
    case "CoolingDown":
      return { kind: "wait_until", until: cause.until };
    case "OriginDenied":
      return { kind: "repair_integration" };
    case "SessionChanged":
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
    case "SessionEnded":
      return { kind: "open_session" };
    case "OutcomeUnknown":
      return { kind: "check_outcome" };
  }
};

const refused = (cause: AuthorCause, dispatch: DispatchState = cause._tag === "OutcomeUnknown" ? "unknown" : "not-started", next = nextOf(cause)): AuthorFailure => ({ _tag: "AuthorFailure", dispatch, cause, next });

const refuse = (cause: AuthorCause) => Effect.fail(refused(cause));

const captureUnavailable = (cause: CaptureCause): AuthorCause => ({ _tag: "CaptureUnavailable", cause });

const lostBefore = (cause: Loss["cause"]) => captureUnavailable(cause === "closed" ? "locked" : cause);

const standingCauses: { readonly [S in Exclude<Standing, "signedIn">]: AuthorCause } = {
  signedOut: { _tag: "SignedOut" },
  otherAccount: { _tag: "SessionChanged" },
  unavailable: { _tag: "SessionUnavailable" },
};

const isCause = Schema.is(AuthorCause);

const Seen = Schema.decodeUnknownOption(
  Schema.Struct({
    page: Schema.String,
    outcome: Schema.Literals(["delivered", "navigated", "download", "failed", "superseded", "unconfirmed"]),
    change: Schema.Literals(["none", "sameDocument", "newDocument", "closed"]),
    settled: Schema.Boolean,
  }),
);

type SeenAttempt = { readonly dispatch: DispatchState; readonly outcome: AuthorOutcome; readonly page?: string; readonly change?: PageChange; readonly settled?: boolean };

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
  if (outcome === "delivered" && change !== "closed") return { kind: "continue", after };
  if (outcome === "navigated") return { kind: "continue", after };
  return { kind: "look_first", after };
};

const receiptOf = (receipt: ActionReceipt): AuthorReceipt => {
  const seen = attemptOf(receipt);
  return { id: receipt.id, ...seen, capture: receipt.capture, next: nextAfter(seen, receipt.id) };
};

interface Kept {
  readonly disposition: CaptureDisposition;
  readonly holds?: CaptureHoldings;
}

interface Sight {
  readonly outcome: "observed" | "found" | "elapsed";
  readonly look: Look;
  readonly loader: string;
  readonly structure?: PageStructure;
}

const holdingsOf = ({ hops, sockets, candidates, proposed }: Receipt): CaptureHoldings => ({ hops, sockets, candidates, ...(proposed === undefined ? {} : { proposed }) });

const unsent: Settlement = { outcome: "rejected", retry: "as_is" };

const commandOf = ({ after: _, ...command }: ChangingInput): AuthorAction["command"] => ({ ...command, ...("target" in command ? { target: { ...command.target } } : {}) });

export const makeRunner = (options: RunnerOptions) => {
  const { chain, session, tab, offered, toolOf, invalidates, allows, standing, open, required, custodians, marks } = options;

  const allowed = (action: AuthorInput["action"]) => Effect.flatMap(allows(action), (isAllowed) => (isAllowed ? Effect.void : refuse({ _tag: "GrantDenied" })));

  const stands = Effect.flatMap(standing, (held) => (held === "signedIn" ? Effect.void : Effect.fail(standingCauses[held])));

  const recording = (input: AuthorInput, bound: Bound) =>
    Effect.gen(function* () {
      const opened = yield* Effect.mapError(open, ({ cause }) => captureUnavailable(cause));
      const isOpen = Effect.raceFirst(Effect.andThen(opened.stopped, Effect.fail(captureUnavailable("locked"))), Effect.yieldNow);

      let startedAt: number | undefined;
      let navigation: { readonly loader: string; readonly address: string } | undefined;
      const begins = Effect.flatMap(Clock.currentTimeMillis, (at) => Effect.sync(() => void (startedAt ??= at)));

      const recorder = yield* record({
        generation: tab.generation,
        target: tab.target,
        navigates: input.action === "navigate",
        typed: input.action === "type" ? [input.text] : [],
        required,
        custodians,
        marks,
        sink: { request: opened.request, observed: opened.observed, stopped: opened.stopped },
      }).pipe(Effect.result);

      const ended = Effect.gen(function* () {
        if (Result.isFailure(recorder)) return yield* Effect.as(opened.end, undefined);
        const at = startedAt ?? (yield* Clock.currentTimeMillis);
        const held = yield* recorder.success.end({ startedAt: at, listeners: [], ...(navigation === undefined ? {} : { navigation }) });
        return yield* Effect.as(opened.end, holdingsOf(held));
      }).pipe(
        Effect.match({
          onFailure: ({ cause }): Kept => ({ disposition: cause === "unreadable" ? "pending" : "lost" }),
          onSuccess: (holds): Kept => ({ disposition: "complete", ...(holds === undefined ? {} : { holds }) }),
        }),
      );

      const prepared = Effect.gen(function* () {
        if (Result.isFailure(recorder)) return yield* Effect.fail<AuthorCause>({ _tag: "SessionUnavailable" });
        if (recorder.success.loader !== bound.loader || recorder.success.frame !== bound.frame) return yield* Effect.fail<AuthorCause>({ _tag: "SessionChanged" });
        yield* stands;
        yield* bound.check;
        return yield* makeRedacted({ required, custodians, marks });
      });

      const names = (action: NamedAction) => Effect.mapError(opened.action(action), ({ cause }) => lostBefore(cause));

      return { id: opened.id, isOpen, begins, navigates: (to: { readonly loader: string; readonly address: string }) => void (navigation = to), prepared, names, ended };
    });

  type Live = Effect.Success<ReturnType<typeof recording>>;

  const targeted = (bound: Bound, input: Extract<ChangingInput, { readonly target: unknown }>) =>
    Effect.gen(function* () {
      const { count, element } = yield* Effect.mapError(find(bound, input.target), (): AuthorCause => ({ _tag: "SessionUnavailable" }));
      if (count !== 1 || element === undefined) return yield* Effect.fail<AuthorCause>({ _tag: "TargetMissing", found: count });
      return element;
    });

  const missing: AuthorCause = { _tag: "TargetMissing", found: 0 };

  const unreachable = (): AuthorCause => ({ _tag: "SessionUnavailable" });

  const planned = (live: Live, bound: Bound, input: ChangingInput) =>
    Effect.gen(function* () {
      const redacted = yield* live.prepared;
      switch (input.action) {
        case "navigate":
          yield* live.names({ kind: "navigate", address: yield* redacted.text(input.address) });
          return (handoff: Handoff) => navigate(handoff, input.address);
        case "click": {
          const element = yield* targeted(bound, input);
          if ((yield* Effect.mapError(pointOf(bound, element), unreachable))._tag === "Hidden") return yield* Effect.fail(missing);
          yield* live.names({ kind: "click", target: yield* redacted.json({ ...input.target }) });
          return (handoff: Handoff) => click(handoff, element);
        }
        case "type": {
          const element = yield* targeted(bound, input);
          const { role, isEditable } = yield* Effect.mapError(fieldOf(bound, element), unreachable);
          if (!isEditable) return yield* Effect.fail(missing);
          yield* live.names({ kind: "type", role: yield* redacted.text(role) });
          return (handoff: Handoff) => type(handoff, element, input.text);
        }
        case "press":
          yield* live.names({ kind: "press", target: yield* redacted.json({ key: input.key }) });
          return (handoff: Handoff) => press(handoff, input.key);
      }
    });

  const changing = (input: ChangingInput): Effect.Effect<AuthorReceipt, AuthorFailure> =>
    Effect.gen(function* () {
      if (!offered.has(input.action)) return yield* refuse({ _tag: "ActionWithheld" });
      const action: AuthorAction = { session, after: input.after, tool: toolOf(input.action), command: commandOf(input) };

      const answered = (acted: Exclude<Effect.Success<ReturnType<typeof chain.lookup>>, { readonly _tag: "Free" }>): Effect.Effect<AuthorReceipt, AuthorFailure> => {
        if (acted._tag === "Recorded") return Effect.succeed(receiptOf(acted.receipt));
        if (acted._tag === "Taken") return refuse({ _tag: "PredecessorTaken", winner: acted.winner });
        if (acted.reason === "predecessorRunning") return refuse({ _tag: "PredecessorRunning" });
        return refuse({ _tag: acted.reason === "unknownPredecessor" || acted.reason === "invalidRepeat" ? "PredecessorUnknown" : "SessionEnded" });
      };

      const position = yield* Effect.mapError(chain.lookup(action), (error) => refused(causeOf(error)));
      if (position._tag !== "Free") return yield* answered(position);
      if (input.action === "navigate" && originOf(input.address) !== tab.origin) return yield* refuse({ _tag: "OriginDenied" });

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const bound = yield* Effect.mapError(bind(tab), refused);
          const live = yield* Effect.mapError(recording(input, bound), refused);

          let [stopped, until]: [AuthorCause | undefined, number | undefined] = [undefined, undefined];

          const acts = Effect.gen(function* () {
            const plan = yield* Effect.mapError(planned(live, bound, input), refused);
            const watching = yield* Effect.mapError(watch(tab.generation, bound, tab.origin), () => refused(unreachable()));
            const stage = yield* Effect.mapError(stageOf(bound), () => refused(unreachable()));
            yield* Effect.mapError(bound.check, refused);

            const send = (notAfter: number): Effect.Effect<Settlement> => {
              let hasLeft = false;
              const throttled = (cooldown: Cooldown): Settlement => {
                until = cooldown.until;
                return { outcome: "maybe_committed", cooldown };
              };
              const inTime = Effect.flatMap(Clock.currentTimeMillis, (now) => (now < notAfter ? Effect.void : Effect.fail<AuthorCause>({ _tag: "StoreLocked", cause: "locked" })));
              const check = Effect.all([Effect.suspend(() => (hasLeft ? Effect.void : stands)), bound.check, live.isOpen, inTime], { discard: true });
              const acting: Handoff["acting"] = (method, params, within) =>
                Effect.andThen(
                  live.begins,
                  Effect.suspend(() => {
                    hasLeft = true;
                    return bound.call(method, params, within);
                  }),
                );
              const performed = Effect.flatMap(plan({ bound, stage, check, acting }), (ended) => ended(watching));
              const shown = Effect.gen(function* () {
                yield* check;
                yield* acting(...focusing(true));
                const { outcome, loader } = yield* performed.pipe(Effect.ensuring(Effect.ignore(bound.call(...focusing(false)))));
                return { outcome, loader, look: yield* watching.settled(looks.longest) };
              });
              return Effect.gen(function* () {
                const { outcome, look, loader } = yield* stage.isVisible || input.action === "navigate" ? performed : shown;
                if (loader !== undefined && input.action === "navigate") live.navigates({ loader, address: input.address });
                if (look.cooldown !== undefined) return throttled(look.cooldown);
                return { outcome: "committed", value: { page: yield* bound.pageOf(look.loader), outcome, change: look.change, settled: look.settled } } satisfies Settlement;
              }).pipe(
                Effect.catch((error) =>
                  Effect.map(watching.now, ({ cooldown }): Settlement => {
                    if (hasLeft) return cooldown === undefined ? { outcome: "maybe_committed" } : throttled(cooldown);
                    stopped = isCause(error) ? error : unreachable();
                    return unsent;
                  }),
                ),
              );
            };

            return yield* Effect.mapError(chain.dispatch(action, { origin: tab.origin, capture: live.id, invalidates: invalidates(input.action), send }), (error) => refused(causeOf(error)));
          });

          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(restore(acts));
              const { disposition, holds } = yield* live.ended;
              const isOwn = (receipt: ActionReceipt) => receipt.capture.id === live.id;
              const own = Exit.isSuccess(exit)
                ? "receipt" in exit.value && isOwn(exit.value.receipt)
                  ? exit.value.receipt
                  : undefined
                : yield* Effect.match(chain.lookup(action), { onFailure: () => undefined, onSuccess: (found) => (found._tag === "Recorded" && isOwn(found.receipt) ? found.receipt : undefined) });
              const kept: CaptureDisposition = own === undefined ? disposition : yield* Effect.match(chain.captureEnded(own.id, disposition), { onFailure: () => "pending" as const, onSuccess: () => disposition });
              if (Exit.isFailure(exit)) {
                const failure = Option.getOrUndefined(Exit.findErrorOption(exit));
                if (failure?.cause._tag !== "OutcomeUnknown") return yield* Effect.failCause(exit.cause);
                return yield* Effect.fail(refused(failure.cause, "unknown", own?.attempt.state === "pending" ? { kind: "look_then_open_session" } : nextOf(failure.cause)));
              }
              if (exit.value._tag !== "Won") return yield* answered(exit.value);
              const receipt = receiptOf({ ...exit.value.receipt, capture: { id: live.id, disposition: kept } });
              return {
                ...receipt,
                ...(stopped === undefined ? {} : { cause: stopped }),
                capture: { ...receipt.capture, ...(holds === undefined ? {} : { holds }) },
                ...(until === undefined ? {} : { next: { kind: "wait_until", after: receipt.id, until: DateTime.makeUnsafe(until) } }),
              } satisfies AuthorReceipt;
            }),
          );
        }),
      );
    });

  const observing = (input: Exclude<AuthorInput, ChangingInput>): Effect.Effect<AuthorReceipt, AuthorFailure> =>
    Effect.scoped(
      Effect.gen(function* () {
        const bound = yield* Effect.mapError(bind(tab), refused);
        const live = yield* Effect.mapError(recording(input, bound), refused);
        let hasLooked = false;

        const waited = (target: AuthorTarget, until: number) =>
          Effect.gen(function* () {
            for (;;) {
              const { count } = yield* Effect.catchTag(find(bound, target), "Refused", () => Effect.succeed({ count: 0 }));
              if (count > 0) return "found" as const;
              const left = until - (yield* Clock.currentTimeMillis);
              if (left <= 0) return "elapsed" as const;
              yield* Effect.sleep(Math.min(left, lookAgain));
            }
          });

        const sees = Effect.gen(function* () {
          const redacted = yield* live.prepared;
          const target = input.action === "wait" && input.target !== undefined ? { ...input.target } : {};
          yield* live.names({ kind: input.action, target: yield* redacted.json(target) });
          const watching = yield* watch(tab.generation, bound, tab.origin);
          yield* bound.check;
          yield* live.isOpen;
          yield* live.begins;
          hasLooked = true;
          if (input.action === "snapshot") {
            const structure = yield* structureOf(bound.call, redacted.page);
            yield* bound.check;
            return { outcome: "observed", look: yield* watching.now, loader: bound.loader, ...(structure === undefined ? {} : { structure }) } satisfies Sight as Sight;
          }
          const until = (yield* Clock.currentTimeMillis) + input.upTo;
          const outcome = input.target === undefined ? undefined : yield* waited(input.target, until);
          const look = yield* outcome === undefined ? watching.settled(input.upTo) : watching.now;
          const { loader } = yield* bound.place;
          return { outcome: outcome ?? (look.settled ? "observed" : "elapsed"), look, loader } satisfies Sight as Sight;
        }).pipe(Effect.mapError((error) => refused(isCause(error) ? error : unreachable(), hasLooked ? "sent" : "not-started")));

        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(restore(sees));
            const { disposition, holds } = yield* live.ended;
            if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
            const { outcome, look, loader, structure } = exit.value;
            yield* Effect.mapError(allowed(input.action), ({ cause, next }) => refused(cause, "sent", next));
            return {
              id: crypto.randomUUID(),
              page: yield* bound.pageOf(loader),
              dispatch: "sent",
              outcome,
              capture: { id: live.id, disposition, ...(holds === undefined ? {} : { holds }) },
              change: look.change,
              settled: look.settled,
              ...(structure === undefined ? {} : { structure }),
              next: { kind: "continue" },
            } satisfies AuthorReceipt;
          }),
        );
      }),
    );

  return (input: AuthorInput): Effect.Effect<AuthorReceipt, AuthorFailure> => Effect.andThen(allowed(input.action), input.after === undefined ? observing(input) : changing(input));
};

export type Runner = ReturnType<typeof makeRunner>;
