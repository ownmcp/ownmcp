import { Effect, Option } from "effect";
import type { AttemptRecord, Journal, LookupFailure } from "../attempt.ts";
import { type Principal, scopeOf } from "../grant.ts";

export type Scope = {
  readonly principal: Principal;
  readonly account: string;
  readonly integration: string;
  readonly tool: string;
  readonly intentId: string;
  readonly attemptId?: string;
  readonly unrecorded?: true;
  readonly settledAt?: number | null;
};

export const settledAt = Date.parse("2026-12-10T09:00:00.000Z");

const timeOf = (scope: Scope, record: AttemptRecord) => (scope.settledAt === undefined ? (record.state === "pending" ? null : settledAt) : scope.settledAt);

const keyIn = (scope: string, { account, intentId }: Pick<Scope, "account" | "intentId">) => JSON.stringify([scope, account, intentId]);

const keyOf = (scope: Pick<Scope, "principal" | "account" | "intentId">) => keyIn(scopeOf(scope.principal), scope);

const foundOf = (scope: Scope, record: AttemptRecord) => ({ id: scope.attemptId ?? scope.intentId, tool: scope.unrecorded === true ? null : scope.tool, record, settledAt: timeOf(scope, record) });

export type Lookups = { readonly failure?: LookupFailure; readonly during?: Effect.Effect<void>; readonly renewedAt?: number; readonly emptiedAt?: number };

export const journalOf = (records: ReadonlyArray<readonly [Scope, AttemptRecord]>, { failure, during = Effect.void, renewedAt, emptiedAt }: Lookups = {}) => {
  const held = new Map(records.map(([scope, record]) => [keyOf(scope), [scope, record] as const]));
  let lookups = 0;
  const looked = <A>(answer: () => Option.Option<A>) =>
    Effect.andThen(
      during,
      Effect.suspend(() => {
        lookups += 1;
        return failure === undefined ? Effect.succeed(answer()) : Effect.fail(failure);
      }),
    );
  const journal: Journal = {
    find: ({ account }, intentId, scope) => looked(() => Option.map(Option.fromNullishOr(held.get(keyIn(scope, { account, intentId }))), ([recorded, record]) => foundOf(recorded, record))),
    resolve: (scope, attemptId) =>
      looked(() =>
        Option.map(
          Option.fromNullishOr([...held.values()].find(([recorded]) => recorded.attemptId === attemptId && scopeOf(recorded.principal) === scope)),
          ([recorded, record]) => ({ ...foundOf(recorded, record), account: recorded.account }),
        ),
      ),
    list: () => Effect.succeed([]),
    renewedAt: Effect.succeed(renewedAt),
    emptiedAt: () => Effect.succeed(emptiedAt),
  };
  return { journal, settle: (scope: Scope, record: AttemptRecord) => held.set(keyOf(scope), [scope, record]), lookups: () => lookups };
};
