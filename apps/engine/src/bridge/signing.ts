import { type KeyIn, keyOf, type LoginAttemptId, type Offer, type OfferedStep, type SignIn, StepId, WaitEnded } from "@ownmcp.dev/bridge-sdk/attempt";
import { KeyUnread, WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import { Cause, Deferred, Duration, Effect, Latch, Option, Redacted } from "effect";
import { ChatError } from "effect/chat";
import type { StepAnswer, StepNews } from "../sign-in-steps.ts";
import { BrokenFrame, type FromEngine, type FromWorker, type ServiceFailure, type WaitCause } from "./wire.ts";

const closedRedirect = "http://127.0.0.1:0/";

type Waiting = { readonly offer: number; readonly step: OfferedStep; readonly answer: Deferred.Deferred<StepAnswer, WaitEnded> };

const fits = (step: OfferedStep, answer: StepAnswer): boolean => {
  switch (step._tag) {
    case "Browser":
    case "OAuth":
      return answer._tag === "Address";
    case "Input":
    case "Unlock": {
      if (answer._tag !== "Values") return false;
      const names = new Set(Object.keys(answer.values));
      return names.size === step.fields.length && step.fields.every(({ name }) => names.has(name));
    }
    case "Display":
      return false;
    default:
      step satisfies never;
      return false;
  }
};

export const serviceFailure = ({ reason }: ChatError.ChatError, isLocal: boolean): ServiceFailure => {
  const retryAfter = reason._tag === "RateLimited" ? reason.retryAfter : undefined;
  return { reason: reason._tag, ...(retryAfter === undefined || !Duration.isFinite(retryAfter) ? {} : { retryAfter }), ...(isLocal ? { symptom: "local_address" as const } : {}) };
};

export const unproven = (cause: Cause.Cause<unknown>, isLocal: boolean): Extract<FromWorker, { readonly _tag: "Unproven" | "Failed" }> => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (ChatError.isChatError(error)) return { _tag: "Unproven", failure: { _tag: "Unproven", ...serviceFailure(error, isLocal) } };
  if (error instanceof WaitEnded) return { _tag: "Unproven", failure: { _tag: "WaitEnded", cause: error.cause } };
  return { _tag: "Failed", reason: error instanceof WriterRetired || error instanceof KeyUnread ? "session" : "library" };
};

export const makeSigning = (platform: string, attempt: LoginAttemptId, send: (frame: FromWorker) => void) => {
  let waiting: Waiting | undefined;
  let offers = 0;

  const ended = ({ offer, answer }: Waiting, cause: "replaced" | WaitCause) => void Deferred.doneUnsafe(answer, Effect.fail(new WaitEnded({ stepId: StepId.make(String(offer)), cause })));

  const answered = (step: OfferedStep) =>
    Effect.suspend(() => {
      const mine: Waiting = { offer: offers, step, answer: Deferred.makeUnsafe() };
      if (waiting !== undefined) ended(waiting, "replaced");
      waiting = mine;
      offers += 1;
      send({ _tag: "Offer", offer: mine.offer, step: Redacted.make(step) });
      const withdrawn = Effect.sync(() => {
        if (waiting !== mine) return;
        waiting = undefined;
        send({ _tag: "Withdrawn", offer: mine.offer });
      });
      return Effect.onInterrupt(Deferred.await(mine.answer), () => withdrawn);
    });

  const addressOf = (step: OfferedStep): Effect.Effect<Redacted.Redacted<string>, WaitEnded> => Effect.flatMap(answered(step), (answer) => (answer._tag === "Address" ? Effect.succeed(answer.address) : Effect.never));

  const offer = (step: OfferedStep, keyIn?: KeyIn<unknown>): Effect.Effect<unknown, WaitEnded | ChatError.ChatError> => {
    switch (step._tag) {
      case "Browser":
        return Effect.flatMap(addressOf(step), (address) => keyOf(platform, address, keyIn));
      case "OAuth":
        return Effect.map(addressOf(step), (address) => ({ address }));
      default:
        return Effect.flatMap(answered(step), (answer) => (answer._tag === "Values" ? Effect.succeed(answer.values) : Effect.never));
    }
  };

  const signIn: SignIn = { attempt, redirect: closedRedirect, offer: offer as Offer };

  return {
    signIn,
    receive: (frame: Extract<FromEngine, { readonly _tag: "Answered" | "WaitOver" }>): Effect.Effect<void, BrokenFrame> =>
      Effect.suspend(() => {
        const open = waiting;
        if (open === undefined || open.offer !== frame.offer) return Effect.void;
        if (frame._tag === "Answered" && !fits(open.step, frame.answer)) return Effect.fail(new BrokenFrame({ reason: "unexpected" }));
        waiting = undefined;
        if (frame._tag === "WaitOver") ended(open, frame.cause);
        else Deferred.doneUnsafe(open.answer, Effect.succeed(frame.answer));
        return Effect.void;
      }),
  };
};

export const makeOffers = () => {
  let newest: StepNews | undefined;
  let offers = 0;
  let moved = Latch.makeUnsafe();

  const after = (handled?: StepNews): Effect.Effect<StepNews> => Effect.suspend(() => (newest !== undefined && newest !== handled ? Effect.succeed(newest) : Effect.andThen(moved.await, after(handled))));

  return {
    hear: (news: StepNews): boolean => {
      const isNext = news._tag === "Offer" ? news.offer === offers : newest?._tag === "Offer" && newest.offer === news.offer;
      if (!isNext) return false;
      if (news._tag === "Offer") offers += 1;
      newest = news;
      const former = moved;
      moved = Latch.makeUnsafe();
      former.openUnsafe();
      return true;
    },
    isOpen: (offer: number) => newest?._tag === "Offer" && newest.offer === offer,
    hasOffered: () => offers > 0,
    after,
  };
};
