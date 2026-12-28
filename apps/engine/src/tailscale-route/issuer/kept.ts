import { Effect } from "effect";
import type { Issuer } from "./issuer.ts";
import { digestOf, repeatWindow, type Secrets } from "./rows.ts";

export type Pair = Secrets & { readonly expiresAt: number };

export const keptAnswers = ({ onEnd }: Pick<Issuer, "onEnd">) =>
  Effect.gen(function* () {
    const lifetime = yield* Effect.scope;
    const kept = new Map<string, Pair & { readonly clientId: string }>();
    yield* onEnd(({ registration }) =>
      Effect.sync(() => {
        for (const [spent, { clientId }] of kept) if (clientId === registration.clientId) kept.delete(spent);
      }),
    );
    return {
      keep: (refresh: string, clientId: string, pair: Pair) =>
        Effect.suspend(() => {
          const spent = digestOf(refresh);
          kept.set(spent, { ...pair, clientId });
          return Effect.asVoid(Effect.forkIn(Effect.delay(Effect.sync(() => kept.delete(spent)), repeatWindow), lifetime));
        }),
      find: (refresh: string) => kept.get(digestOf(refresh)),
    };
  });

export type KeptAnswers = Effect.Success<ReturnType<typeof keptAnswers>>;
