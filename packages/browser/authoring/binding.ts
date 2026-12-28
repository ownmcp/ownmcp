import type { AuthorCause } from "@ownmcp/contracts/authoring";
import { type Duration, Effect, Option, Schema, type Scope } from "effect";
import type { BrowserFailure } from "../errors.ts";
import type { Generation } from "../supervisor.ts";

export type Lost = Extract<AuthorCause, { readonly _tag: "OriginDenied" | "SessionChanged" | "SessionUnavailable" }>;

export interface Tab {
  readonly generation: Pick<Generation, "call" | "events" | "ended" | "directory">;
  readonly current: Effect.Effect<Option.Option<Pick<Generation, "directory">>>;
  readonly target: string;
  readonly origin: string;
}

export interface Place {
  readonly frame: string;
  readonly loader: string;
}

export interface Bound extends Place {
  readonly session: string;
  readonly call: (method: string, params?: object, within?: Duration.Duration) => Effect.Effect<unknown, BrowserFailure>;
  readonly place: Effect.Effect<Place, Lost>;
  readonly check: Effect.Effect<void, Lost>;
  readonly pageOf: (loader: string) => Effect.Effect<string>;
}

const Attached = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));

const Tree = Schema.decodeUnknownEffect(Schema.Struct({ frameTree: Schema.Struct({ frame: Schema.Struct({ id: Schema.String, loaderId: Schema.String, securityOrigin: Schema.String }) }) }));

const unavailable: Lost = { _tag: "SessionUnavailable" };

const changed: Lost = { _tag: "SessionChanged" };

export const originOf = (address: string): string | undefined => {
  const origin = URL.canParse(address) ? new URL(address).origin : "null";
  return origin === "null" ? undefined : origin;
};

const hexadecimal = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

export const bind = ({ generation, current, target, origin }: Tab): Effect.Effect<Bound, Lost, Scope.Scope> =>
  Effect.gen(function* () {
    const connected = Effect.flatMap(
      current,
      (held): Effect.Effect<void, Lost> => (Option.isNone(held) ? Effect.fail(unavailable) : held.value.directory === generation.directory ? Effect.void : Effect.fail(changed)),
    );
    yield* connected;
    const { sessionId: session } = yield* Effect.acquireRelease(
      Effect.mapError(Effect.flatMap(generation.call("Target.attachToTarget", { targetId: target, flatten: true }), Attached), () => unavailable),
      ({ sessionId }) => Effect.ignore(generation.call("Target.detachFromTarget", { sessionId })),
    );
    const call: Bound["call"] = (method, params = {}, within) => generation.call(method, params, session, within);
    const place = Effect.gen(function* () {
      yield* connected;
      const { frame } = (yield* Effect.mapError(Effect.flatMap(call("Page.getFrameTree"), Tree), () => unavailable)).frameTree;
      const effective = originOf(frame.securityOrigin);
      if (effective === undefined) return yield* Effect.fail(unavailable);
      if (effective !== origin) return yield* Effect.fail<Lost>({ _tag: "OriginDenied" });
      return { frame: frame.id, loader: frame.loaderId };
    });
    const { frame, loader } = yield* place;
    return {
      session,
      frame,
      loader,
      call,
      place,
      check: Effect.flatMap(place, (now) => (now.frame === frame && now.loader === loader ? Effect.void : Effect.fail(changed))),
      pageOf: (of) => Effect.map(Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([generation.directory, target, frame, of])))), (digest) => hexadecimal(digest).slice(0, 32)),
    };
  });
