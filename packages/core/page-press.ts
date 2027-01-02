import type { Element, Press, PressRead } from "@ownmcp.dev/format/change";
import type { Page } from "@ownmcp.dev/format/page";
import { Clock, Effect, Option, type Schema } from "effect";
import type { Outgoing } from "./change-task.ts";
import { CallRefused, type DecodeFailure, type Ended, type ExecutorFailure, type ReplyLost, SessionExecutor, type SessionReply, type SessionRequest, SessionUnavailable, type TargetMismatch, type Unwanted, type WrongLanguage } from "./executor.ts";
import { endOf } from "./page-visit.ts";

const leastForPress = 15_000;

export const pressTimesOf = (begun: number) => ({ startBy: endOf(begun) - leastForPress, notAfter: endOf(begun) });

export interface RowAt {
  readonly select: string;
  readonly path: string;
}

export type PressVisit = Pick<SessionRequest, "account" | "operation" | "url" | "unpaused" | "heard"> & {
  readonly press: Press & Pick<Page, "landing">;
  readonly startBy: number;
  readonly notAfter: number;
  readonly wanted?: Effect.Effect<void, Unwanted>;
  readonly row?: RowAt;
  readonly compare?: ReadonlyArray<{ readonly select: string; readonly value: string }>;
  readonly proof?: { readonly url: string; readonly shows: Element | { readonly row: RowAt } };
};

export type PressSeen =
  | { readonly kind: "did"; readonly did: PressRead }
  | { readonly kind: "absent" | "changed" | "differs" | "language" | "late" | "unread" }
  | { readonly kind: "reply"; readonly reply: SessionReply };

export interface NotSent {
  readonly _tag: "NotPressed";
}

export type Submit<N extends NotSent> = (notAfter: number) => Effect.Effect<void, N | ReplyLost>;

export type HandOver<E> = <N extends NotSent>(submit: Submit<N>) => Effect.Effect<void, N | ReplyLost | E>;

export type Presses<Refused = never> = <E = never>(visit: PressVisit, handOver: HandOver<E>) => Effect.Effect<PressSeen, ExecutorFailure | Refused | E>;

export interface PressThenProve<I> {
  readonly visit: (input: I, begun: number) => PressVisit;
  readonly decode: (seen: PressSeen, visit: PressVisit) => Effect.Effect<void, Ended | TargetMismatch | WrongLanguage | DecodeFailure | ReplyLost>;
  readonly done: Schema.Json;
  readonly content?: (visit: PressVisit) => Schema.Json;
}

const isLost = <N extends NotSent>(failure: N | ReplyLost): failure is ReplyLost => failure._tag === "ReplyLost";

export const pressThenProve = <I, B, E, R>(task: PressThenProve<I>, input: I, handoff: (send: Effect.Effect<Schema.Json, ReplyLost | CallRefused>, outgoing?: Outgoing) => Effect.Effect<B, E, R>) =>
  Effect.gen(function* () {
    const visit = task.visit(input, yield* Clock.currentTimeMillis);
    const { presses } = yield* SessionExecutor;
    if (presses === undefined) return yield* new SessionUnavailable({ account: visit.account });
    const context = yield* Effect.context<R>();
    const outgoing = task.content === undefined ? undefined : { content: task.content(visit), unique: "{}" };
    let handed = Option.none<B>();
    const handOver = <N extends NotSent>(submit: Submit<N>) =>
      Effect.suspend((): Effect.Effect<void, N | ReplyLost | E> => {
        let withheld = Option.none<N>();
        const send = Effect.mapError(Effect.as(submit(visit.notAfter), task.done), (failure) => {
          if (isLost(failure)) return failure;
          withheld = Option.some(failure);
          return new CallRefused({ operation: visit.operation });
        });
        return Effect.provideContext(handoff(send, outgoing), context).pipe(
          Effect.mapError((failure): N | E => Option.getOrElse(withheld, () => failure)),
          Effect.map((value) => void (handed = Option.some(value))),
        );
      });
    yield* task.decode(yield* presses<E>(visit, handOver), visit);
    return yield* Option.match(handed, { onNone: () => Effect.die(new Error(`The press ${visit.operation} ended as done without a submit.`)), onSome: Effect.succeed });
  });
