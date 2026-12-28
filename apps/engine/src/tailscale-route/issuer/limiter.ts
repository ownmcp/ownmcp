import { Duration, Effect, Layer, Option } from "effect";
import { RateLimiter } from "effect/persistence";

export type LimitKey = "documents" | "authorize" | "owner";

export type Limiter = (key: LimitKey) => Effect.Effect<Option.Option<number>>;

export const requestsPerMinute = 120;

export const makeLimiter = Effect.gen(function* () {
  const limiter = yield* RateLimiter.RateLimiter;
  const limit: Limiter = (key) =>
    limiter.consume({ key, limit: requestsPerMinute, window: "1 minute" }).pipe(
      Effect.as(Option.none<number>()),
      Effect.catch((error) => (error.reason._tag === "RateLimitExceeded" ? Effect.succeedSome(Math.ceil(Duration.toSeconds(error.reason.retryAfter))) : Effect.die(error))),
    );
  return limit;
}).pipe(Effect.provide(RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreMemory))));
