import { type Duration, Effect, Option, PubSub, Schema } from "effect";
import { type BrowserFailure, NoAnswer, Refused } from "./errors.ts";
import type { Event, Generation } from "./supervisor.ts";

const Frame = Schema.Struct({ id: Schema.String, loaderId: Schema.String, url: Schema.String });

const commands = {
  "Target.attachToTarget": Schema.Struct({ sessionId: Schema.String }),
  "Page.getFrameTree": Schema.Struct({ frameTree: Schema.Struct({ frame: Frame }) }),
  "Page.createIsolatedWorld": Schema.Struct({ executionContextId: Schema.Number }),
  "Runtime.enable": Schema.Struct({}),
  "Network.enable": Schema.Struct({}),
  "Runtime.evaluate": Schema.Struct({
    result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }),
    exceptionDetails: Schema.optionalKey(Schema.Struct({ text: Schema.String })),
  }),
  "Network.getCookies": Schema.Struct({ cookies: Schema.Array(Schema.Struct({ name: Schema.String, httpOnly: Schema.Boolean })) }),
  "Target.getTargetInfo": Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.String, subtype: Schema.optionalKey(Schema.String) }) }),
  "Browser.setDownloadBehavior": Schema.Struct({}),
} as const;

type Params = {
  readonly "Target.attachToTarget": { readonly targetId: string; readonly flatten: true };
  readonly "Page.getFrameTree": Record<string, never>;
  readonly "Page.createIsolatedWorld": { readonly frameId: string; readonly worldName: string };
  readonly "Runtime.enable": Record<string, never>;
  readonly "Network.enable": Record<string, never>;
  readonly "Runtime.evaluate": { readonly expression: string; readonly uniqueContextId: string; readonly awaitPromise: true; readonly returnByValue: true };
  readonly "Network.getCookies": { readonly urls: ReadonlyArray<string> };
  readonly "Target.getTargetInfo": { readonly targetId: string };
  readonly "Browser.setDownloadBehavior": { readonly behavior: "deny" };
};

export type Method = keyof typeof commands;

export type Result<M extends Method> = (typeof commands)[M]["Type"];

export type Frame = typeof Frame.Type;

export type Browser = <M extends Method>(method: M, params: Params[M], within?: Duration.Duration) => Effect.Effect<Result<M>, BrowserFailure>;

export type Session = {
  readonly id: string;
  readonly generation: Generation;
  readonly send: <M extends Method>(method: M, params: Params[M], within?: Duration.Duration) => Effect.Effect<Result<M>, BrowserFailure>;
  readonly after: <A, E>(trigger: Effect.Effect<A, E>, method: string, matches: (params: unknown, triggered: A) => boolean, within: Duration.Duration) => Effect.Effect<unknown, E | NoAnswer>;
};

const sendOn =
  (generation: Generation, sessionId: string | undefined) =>
  <M extends Method>(method: M, params: Params[M], within?: Duration.Duration): Effect.Effect<Result<M>, BrowserFailure> =>
    Effect.flatMap(generation.call(method, params, sessionId, within), (reply) =>
      Effect.mapError(Schema.decodeUnknownEffect(commands[method])(reply), (failure) => new Refused({ method, detail: failure.message })),
    );

export const browserOf = (generation: Generation): Browser => sendOn(generation, undefined);

const afterOn =
  (generation: Generation, sessionId: string) =>
  <A, E>(trigger: Effect.Effect<A, E>, method: string, matches: (params: unknown, triggered: A) => boolean, within: Duration.Duration) =>
    Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* generation.events;
        const triggered = yield* trigger;
        return yield* Effect.gen(function* () {
          for (;;) {
            const event: Event = yield* PubSub.take(subscription);
            if (event.sessionId === sessionId && event.method === method && matches(event.params, triggered)) return event.params;
          }
        }).pipe(
          Effect.timeoutOption(within),
          Effect.flatMap(Option.match({ onNone: () => Effect.fail(new NoAnswer({ method })), onSome: Effect.succeed })),
        );
      }),
    );

export const attach = (generation: Generation, targetId: string): Effect.Effect<Session, BrowserFailure> =>
  Effect.map(sendOn(generation, undefined)("Target.attachToTarget", { targetId, flatten: true }), ({ sessionId }) => ({
    id: sessionId,
    generation,
    send: sendOn(generation, sessionId),
    after: afterOn(generation, sessionId),
  }));
