import { Effect, Option } from "effect";
import type { AttemptRecord, Journal } from "../attempt.ts";
import type { Principal } from "@ownmcp/contracts/grant";

export type Scope = { readonly principal: Principal; readonly account: string; readonly integration: string; readonly tool: string; readonly intentId: string };

const keyOf = (scope: Scope) => JSON.stringify([scope.principal.entry, scope.principal.profile, scope.account, scope.integration, scope.tool, scope.intentId]);

export const journalOf = (records: ReadonlyArray<readonly [Scope, AttemptRecord]>) => {
  const held = new Map(records.map(([scope, record]) => [keyOf(scope), record]));
  let lookups = 0;
  const journal: Journal = {
    find: ({ principal, account, integration, tool }, intentId) =>
      Effect.sync(() => {
        lookups += 1;
        return Option.fromNullishOr(held.get(keyOf({ principal, account, integration, tool, intentId })));
      }),
  };
  return { journal, settle: (scope: Scope, record: AttemptRecord) => held.set(keyOf(scope), record), lookups: () => lookups };
};
