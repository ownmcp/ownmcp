import type { Witness } from "@ownmcp.dev/browser/executor";
import { type AccountEvent, markOf } from "@ownmcp.dev/core/account";
import { traceOf } from "@ownmcp.dev/core/log";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Clock, Effect, Option } from "effect";
import type { AccountRegistry, Recipes } from "./accounts.ts";
import { sharesChrome } from "./chrome-parts.ts";
import { signInOrigin } from "./sign-in-finding.ts";

type Registry = Pick<AccountRegistry, "known" | "apply">;

type Seen = Parameters<Effect.Success<Witness>>[0];

const eventOf = (seen: Seen, connection: number, at: number): Exclude<AccountEvent, { readonly _tag: "Connect" }> => {
  switch (seen) {
    case "signedIn":
      return { _tag: "SignedInSeen", connection };
    case "signedOut":
      return { _tag: "SignedOutSeen", connection };
    case "unauthorized":
      return { _tag: "UnauthorizedSeen", connection, at };
    case "checkpoint":
      return { _tag: "CheckpointSeen", connection };
  }
};

const witnessOf = ({ known, apply }: Registry, account: string, marked: Effect.Effect<void>, isJudge: (integration: string) => boolean): Witness =>
  Effect.map(
    Effect.orElseSucceed(known, () => []),
    (rows) => {
      const row = rows.find((known) => known.account === account);
      const connection = row?.held?.connection;
      return (seen) => {
        if (row === undefined || connection === undefined) return Effect.void;
        const stored = Effect.flatMap(Clock.currentTimeMillis, (at): ReturnType<Registry["apply"]> => (isJudge(row.integration) ? apply(account, eventOf(seen, connection, at)) : Effect.succeed({ _tag: "Stale" })));
        return Effect.uninterruptible(
          Effect.matchEffect(stored, {
            onFailure: (error) => Effect.logWarning(`What the site showed for account ${account} could not be stored: ${traceOf(error)}.`),
            onSuccess: (step) => (step._tag === "Moved" && markOf(step.account) !== undefined ? marked : Effect.void),
          }),
        );
      };
    },
  );

export const watchingAt = (origin: string, recipe: CompiledRecipe, recipes: Pick<Recipes["Service"], "of">, registry: Registry, account: string, marked: Effect.Effect<void>): { readonly witness?: Witness } =>
  origin === signInOrigin(recipe) ? { witness: witnessOf(registry, account, marked, (integration) => Option.exists(recipes.of(integration), (current) => sharesChrome(current, recipe))) } : {};
