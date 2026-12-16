import { Effect, Option } from "effect";
import type { AttemptRecord, Journal, LookupFailure } from "../attempt.ts";
import type { Principal } from "@ownmcp/contracts/grant";
import { principalOf, scopeOf } from "../grant.ts";

export type Scope = {
  readonly principal: Principal;
  readonly account: string;
  readonly integration: string;
  readonly tool: string;
  readonly intentId: string;
  readonly attemptId?: string;
  readonly unrecorded?: true;
};

const keyOf = (scope: Scope) => JSON.stringify([scope.principal.entry, scope.principal.profile, scope.account, scope.integration, scope.tool, scope.intentId]);

export const journalOf = (records: ReadonlyArray<readonly [Scope, AttemptRecord]>, failure?: LookupFailure) => {
  const held = new Map(records.map(([scope, record]) => [keyOf(scope), [scope, record] as const]));
  let lookups = 0;
  const looked = <A>(answer: () => Option.Option<A>) =>
    Effect.suspend(() => {
      lookups += 1;
      return failure === undefined ? Effect.succeed(answer()) : Effect.fail(failure);
    });
  const journal: Journal = {
    find: ({ principal, account, integration, tool }, intentId) => looked(() => Option.map(Option.fromNullishOr(held.get(keyOf({ principal, account, integration, tool, intentId }))), ([, record]) => record)),
    resolve: (scope, attemptId) =>
      looked(() =>
        Option.map(
          Option.fromNullishOr([...held.values()].find(([recorded]) => recorded.attemptId === attemptId && scopeOf(principalOf(recorded.principal)) === scope)),
          ([recorded, record]) => ({ tool: recorded.unrecorded === true ? null : recorded.tool, account: recorded.account, record }),
        ),
      ),
  };
  return { journal, settle: (scope: Scope, record: AttemptRecord) => held.set(keyOf(scope), [scope, record]), lookups: () => lookups };
};
