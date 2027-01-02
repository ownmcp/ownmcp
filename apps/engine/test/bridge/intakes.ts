import { Effect } from "effect";
import type { BridgeNews, Intake } from "../../src/bridge/intake-commit.ts";

export const intakeWith = (takes: (news: BridgeNews) => Effect.Effect<void> = () => Effect.void, changed: Partial<Intake> = {}): Intake => ({
  begins: Effect.succeed([]),
  takes,
  asks: () => Effect.void,
  answers: (_, answer) => Effect.succeed(answer),
  shows: Effect.succeed,
  neverConnected: Effect.void,
  posts: () => Effect.void,
  found: () => Effect.void,
  settles: () => Effect.void,
  lapses: Effect.void,
  ...changed,
});
