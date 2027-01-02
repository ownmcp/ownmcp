import { Effect } from "effect";

const longest = 8;

export type Pause = Effect.Effect<void>;

export const makePause = (): Pause => {
  let since = performance.now();
  return Effect.suspend(() => {
    if (performance.now() - since < longest) return Effect.void;
    return Effect.andThen(
      Effect.yieldNow,
      Effect.sync(() => void (since = performance.now())),
    );
  });
};
