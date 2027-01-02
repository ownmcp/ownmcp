import { Effect, Schema } from "effect";
import { CallRefused, type DecodeFailure, type Ended, type ExecutorFailure, type OriginDenied, readWith, type Role, SessionExecutor, type SessionReply, type SessionRequest, type TargetMismatch, type UpstreamChanged, type WriteDecodeFailure } from "./executor.ts";
import { Admitted } from "./journal.ts";

export type Unique = { readonly [slot: string]: string };

export interface LiveThenWrite<I, O> {
  readonly live?: Role<I, Schema.Json>;
  readonly judge: (value: Schema.Json | undefined, input: I) => Effect.Effect<Schema.Json | undefined, Ended | TargetMismatch | UpstreamChanged>;
  readonly unique: () => Unique;
  readonly request: (input: I, live: Schema.Json | undefined, unique: Unique) => Effect.Effect<SessionRequest, OriginDenied>;
  readonly decode: (reply: SessionReply, sent: { readonly input: I; readonly live: Schema.Json | undefined; readonly unique: Unique; readonly sentBefore: number | undefined }) => Effect.Effect<O, WriteDecodeFailure>;
  readonly content?: (input: I, live: Schema.Json | undefined) => Schema.Json;
}

export interface Outgoing {
  readonly content: Schema.Json;
  readonly unique: string;
}

const decodeUnique = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));

export const liveThenWrite = <I, O, B, E, R>(
  roles: LiveThenWrite<I, O>,
  input: I,
  handoff: (send: Effect.Effect<O, ExecutorFailure | DecodeFailure | CallRefused, Admitted | SessionExecutor>, outgoing?: Outgoing) => Effect.Effect<B, E, R>,
) =>
  Effect.gen(function* () {
    const live = yield* roles.judge(roles.live === undefined ? undefined : yield* readWith(roles.live, input), input);
    const own = roles.unique();
    const first = yield* roles.request(input, live, own);
    yield* (yield* SessionExecutor).prepare(first);
    const send = Effect.gen(function* () {
      const { unique: granted, sentBefore } = yield* Admitted;
      const unique = granted === undefined ? own : yield* Effect.orDie(decodeUnique(granted));
      if (Object.keys(own).some((slot) => !Object.hasOwn(unique, slot))) return yield* new CallRefused({ operation: first.operation });
      const request = granted === undefined ? first : yield* roles.request(input, live, unique);
      return yield* roles.decode(yield* (yield* SessionExecutor).write(request), { input, live, unique, sentBefore });
    });
    return yield* handoff(send, roles.content === undefined ? undefined : { content: roles.content(input, live), unique: JSON.stringify(own) });
  });
