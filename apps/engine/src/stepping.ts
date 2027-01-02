import { allowsStep, type OfferedStep } from "@ownmcp.dev/bridge-sdk/attempt";
import type { ProvenIdentity } from "@ownmcp.dev/bridge-sdk/identity";
import type { SignInStep, StepCutoff } from "@ownmcp.dev/contracts/connect";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { AttemptEvent } from "@ownmcp.dev/core/connect";
import { retryFallback } from "@ownmcp.dev/core/dispatcher";
import type { Cooldown } from "@ownmcp.dev/core/executor";
import type { Person } from "@ownmcp.dev/mirror/fence";
import { Clock, DateTime, Duration, Effect, Fiber, Latch, Redacted } from "effect";
import type { SignInEvidence } from "./sign-in-finding.ts";
import type { RunningSignIn, SignInPlace, SignInSource, SourceEnd, StepAnswer, StepCode, StepNews, StepOffer, StepOutcome } from "./sign-in-steps.ts";

type Event = AttemptEvent<SignInEvidence>;

type Slot<A> = { readonly put: (value: A) => void; readonly taken: Effect.Effect<A> };

export type OpenStep = {
  readonly offer: StepOffer;
  readonly kind: Exclude<OfferedStep["_tag"], "OAuth">;
  readonly shown: SignInStep;
  readonly expiresAt: number | undefined;
  readonly cutoff: number;
  readonly answer: Slot<StepAnswer>;
  readonly outcome: Slot<StepOutcome>;
  raise: Effect.Effect<void> | undefined;
};

export type ShownStep = { readonly step: OpenStep; readonly taken: boolean };

type Seams = SignInPlace & {
  readonly shown: () => ShownStep | undefined;
  readonly proven: (identity: ProvenIdentity) => Effect.Effect<Event, CatalogError>;
  readonly paused: (cooldown: Cooldown) => Effect.Effect<Event>;
};

const signInWithin = Duration.toMillis(Duration.seconds(3_000));

const renewedWithin = Duration.toMillis(Duration.seconds(5));

const toldWithin = Duration.seconds(5);

const longestPause = Duration.toMillis(Duration.days(1));

const noSession: CatalogError = { _tag: "SessionUnavailable", signIn: true };

const sessionUnavailable: Event = { _tag: "Refused", error: noSession };

const slot = <A>(): Slot<A> => {
  const filled = Latch.makeUnsafe();
  let held: { readonly value: A } | undefined;
  return {
    put: (value) => {
      held = { value };
      filled.openUnsafe();
    },
    taken: Effect.andThen(
      filled.await,
      Effect.suspend(() => {
        const given = held;
        held = undefined;
        return given === undefined ? Effect.never : Effect.succeed(given.value);
      }),
    ),
  };
};

const shownAs = (id: string, step: Exclude<OfferedStep, { readonly _tag: "OAuth" }>): SignInStep => {
  const shown = { id, place: step.place, ...(step.ways === undefined ? {} : { ways: step.ways }) };
  switch (step._tag) {
    case "Input":
    case "Unlock":
      return { kind: step._tag === "Input" ? "input" : "unlock", ...shown, fields: step.fields, ...(step.refused === undefined ? {} : { refused: step.refused }) };
    case "Display":
      return { kind: "display", ...shown };
    case "Browser":
      return { kind: "browser", ...shown, host: new URL(step.address).host, app: step.scheme };
  }
};

const openedAs = (offer: StepOffer, cutoff: number, step: Exclude<OfferedStep, { readonly _tag: "OAuth" }>): OpenStep => ({
  offer,
  kind: step._tag,
  shown: shownAs(Bun.randomUUIDv7(), step),
  expiresAt: (step._tag === "Display" || step._tag === "Input") && step.expiresAt !== undefined ? DateTime.toEpochMillis(step.expiresAt) : undefined,
  cutoff,
  answer: slot(),
  outcome: slot(),
  raise: undefined,
});

export const cutoffOf = ({ expiresAt, cutoff }: OpenStep, now: number): StepCutoff => {
  const [at, source] = expiresAt !== undefined && expiresAt < cutoff ? ([expiresAt, "provider"] as const) : ([cutoff, "engine"] as const);
  return { at: DateTime.makeUnsafe(at), seconds: Math.max(0, Math.ceil((at - now) / 1_000)), source };
};

export const codeOf = (open: OpenStep, now: number): Redacted.Redacted<StepCode> | undefined => {
  const step = Redacted.value(open.offer.step);
  if (step._tag !== "Display" || cutoffOf(open, now).seconds === 0) return undefined;
  return Redacted.make({ code: step.code, ...(step.open === undefined ? {} : { open: step.open }) });
};

export const personOf = (integration: string, { authority, subject }: ProvenIdentity): Person => ({
  scope: { recipe: integration, origin: `bridge:${integration}`, selector: "identity", probe: "identity" },
  sameId: [],
  subject: JSON.stringify([authority, subject]),
  bindings: [],
});

export const stepping = (source: SignInSource, signIn: RunningSignIn, { attempt, site, shown, proven, paused }: Seams) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    let handled: StepNews | undefined;
    let cutoff: number | undefined;
    let last: { readonly step: OpenStep; readonly fiber: Fiber.Fiber<void> } | undefined;
    let untold: { readonly offer: number; readonly cause: Parameters<RunningSignIn["over"]>[1] } | undefined;

    const overWith = (event: Event, cause: NonNullable<typeof untold>["cause"]) =>
      Effect.sync(() => {
        const open = shown();
        if (open !== undefined && !open.taken) untold = { offer: open.step.offer.offer, cause };
        return event;
      });

    const endedAs = (end: SourceEnd): Effect.Effect<Event, CatalogError> => {
      switch (end._tag) {
        case "Proven":
          return proven(end.identity);
        case "WaitEnded":
          if (end.cause === "expired") return Effect.succeed({ _tag: "Expired", source: "provider" });
          if (end.cause === "cutoff") return Effect.succeed({ _tag: "Expired", source: "engine" });
          return Effect.succeed(end.cause === "cancelled" ? { _tag: "Cancel", by: "engine" } : sessionUnavailable);
        case "Unproven":
          switch (end.reason) {
            case "Unauthenticated":
              return Effect.succeed({ _tag: "Denied" });
            case "Transport":
            case "PlatformUnavailable":
              return Effect.succeed({ _tag: "Refused", error: { _tag: "NetworkUnavailable" } });
            case "RateLimited":
              return Effect.flatMap(Clock.currentTimeMillis, (now) =>
                paused(end.retryAfter === undefined ? { until: now + retryFallback, untilOrigin: "core" } : { until: now + Math.min(Duration.toMillis(end.retryAfter), longestPause), untilOrigin: "provider" }),
              );
            default:
              return Effect.succeed(sessionUnavailable);
          }
        case "Stopped":
          return Effect.succeed(sessionUnavailable);
      }
    };

    const told = (news: StepNews | SourceEnd) =>
      Effect.flatMap(Clock.currentTimeMillis, (now): Effect.Effect<Event, CatalogError> => {
        if (news._tag !== "Offer" && news._tag !== "Withdrawn") return endedAs(news);
        handled = news;
        cutoff ??= now + signInWithin;
        if (news._tag === "Withdrawn") return Effect.succeed({ _tag: "Taken" });
        const step = Redacted.value(news.step);
        return Effect.succeed(step._tag === "OAuth" || !allowsStep(source.places, step, site) ? sessionUnavailable : { _tag: "Offered", offer: openedAs(news, cutoff, step) });
      });

    const heard = ({ step }: ShownStep, outcome: StepOutcome): Effect.Effect<Event, CatalogError> => {
      switch (outcome._tag) {
        case "Address":
          step.answer.put(outcome);
          return Effect.succeed({ _tag: "Taken" });
        case "Refused":
          return overWith({ _tag: "Denied", reason: outcome.reason }, "refused");
        case "Cancelled":
          return overWith({ _tag: "Cancel", by: outcome.by }, "cancelled");
        case "Failed":
          return overWith({ _tag: "Refused", error: outcome.error }, "interrupted");
      }
    };

    const at = (moment: number, event: Effect.Effect<Event>) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.as(Effect.sleep(Math.max(0, moment - now)), event));

    const ofStep = (open: ShownStep) => [
      Effect.flatMap(open.step.answer.taken, (answer) => Effect.as(signIn.answer(open.step.offer.offer, answer), Effect.succeed<Event>({ _tag: "Taken" }))),
      ...(open.taken ? [] : [Effect.map(open.step.outcome.taken, (outcome) => heard(open, outcome))]),
      ...(open.taken || open.step.expiresAt === undefined ? [] : [at(open.step.expiresAt + renewedWithin, overWith({ _tag: "Expired", source: "provider" }, "expired"))]),
    ];

    const event = Effect.suspend(() => {
      const open = shown();
      return Effect.flatten(
        Effect.raceAllFirst<Effect.Effect<Effect.Effect<Event, CatalogError>>>([
          Effect.map(signIn.next(handled), told),
          ...(cutoff === undefined ? [] : [at(cutoff, overWith({ _tag: "Expired", source: "engine" }, "cutoff"))]),
          ...(open === undefined ? [] : ofStep(open)),
        ]),
      );
    });

    const handle = (step: OpenStep) =>
      Effect.gen(function* () {
        if (step.kind !== "Browser") return;
        const former = last?.fiber;
        const outcome = Effect.flatMap(source.handlers.Browser({ attempt, site, offer: step.offer }), (found) => {
          step.raise = found.raise;
          return found.outcome;
        }).pipe(
          Effect.catch((error) => Effect.succeed<StepOutcome>({ _tag: "Failed", error })),
          Effect.catchDefect(() => Effect.succeed<StepOutcome>({ _tag: "Failed", error: noSession })),
        );
        const answered = Effect.scoped(Effect.map(outcome, step.outcome.put));
        last = { step, fiber: yield* Effect.forkIn(Effect.uninterruptibleMask((restore) => Effect.andThen(former === undefined ? Effect.void : Fiber.interrupt(former), restore(answered))), scope) };
      });

    const moved = Effect.gen(function* () {
      const open = shown();
      if (last !== undefined && (open === undefined || open.taken || open.step !== last.step)) last.fiber.interruptUnsafe();
      if (open !== undefined && !open.taken && open.step !== last?.step) yield* handle(open.step);
      if (untold !== undefined) yield* Effect.timeoutOption(signIn.over(untold.offer, untold.cause), toldWithin);
    });

    return { event, moved };
  });

export type Stepping = Effect.Success<ReturnType<typeof stepping>>;
