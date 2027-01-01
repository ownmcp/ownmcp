import type { CandidateRow, Fence, StartResult, StartRow } from "@ownmcp.dev/mirror/fence";
import { Clock, Effect, Option } from "effect";
import type { AccountRegistry, Registered } from "./accounts.ts";
import { startsCleared } from "./start-reference.ts";

export const isConnected = ({ held }: Registered) => held?._tag === "Active" || held?._tag === "Paused";

export const isDisconnected = ({ held }: Registered) => held?._tag === "Disconnected" || held?._tag === "Deleting";

export const happened = (rows: ReadonlyArray<Registered>, account: string, number: number) => {
  const row = rows.find((held) => held.account === account);
  if (row === undefined) return false;
  return row.held === undefined ? undefined : row.held.connection > number;
};

const connectsSince = (rows: ReadonlyArray<Registered>, { account, number }: Pick<StartRow, "account" | "number">) => {
  const row = rows.find((held) => held.account === account);
  const moves = row?.held === undefined || number === null ? undefined : row.held.connection - number;
  if (row === undefined || moves === 0) return moves === 0 ? "no" : "unknown";
  if (moves !== 1) return "unknown";
  return isConnected(row) ? "yes" : "no";
};

const cut: StartResult = { _tag: "Cancelled", by: "engine" };

const unknown: StartResult = { _tag: "Failed", error: { _tag: "OutcomeUnknown" } };

const endOf = (rows: ReadonlyArray<Registered>, candidate: CandidateRow) => {
  const connects = candidate.former === null ? "yes" : connectsSince(rows, candidate);
  if (connects === "yes") return undefined;
  return connects === "no" ? cut : unknown;
};

export const ruledOn = (fence: Fence, rows: ReadonlyArray<Registered>, candidate: CandidateRow) => {
  const { attempt, account, number } = candidate;
  const published = account === null || number === null ? false : happened(rows, account, number);
  if (published === undefined) return Effect.succeed(undefined);
  return published ? fence.finished(attempt, endOf(rows, candidate)) : fence.withdrawn(attempt);
};

export const startRuledOn = (fence: Fence, rows: ReadonlyArray<Registered>, start: StartRow) =>
  Effect.gen(function* () {
    if (start.publishing === 0 || start.account === null) return;
    const connects = connectsSince(rows, start);
    if (connects === "no") return yield* fence.startPublishing(start.attempt, false);
    yield* fence.startEnded(start, connects === "yes" ? { _tag: "Connected", account: start.account } : unknown, yield* Clock.currentTimeMillis);
  });

export const startCut = (fence: Fence, start: StartRow) => Effect.flatMap(Clock.currentTimeMillis, (now) => fence.startEnded(start, cut, now));

export const settledAtOpening = (fence: Fence, { known }: Pick<AccountRegistry, "known">, present: (account: string, generation: string) => boolean) =>
  Effect.gen(function* () {
    const rows = yield* Effect.option(known);
    if (Option.isNone(rows)) return;
    for (const row of yield* fence.candidates) yield* ruledOn(fence, rows.value, row);
    const unruled = new Set((yield* fence.candidates).map(({ attempt }) => attempt));
    for (const start of yield* fence.startsOpen) if (!unruled.has(start.attempt)) yield* Effect.ignore(Effect.andThen(startRuledOn(fence, rows.value, start), startCut(fence, start)));
    yield* startsCleared(fence);
    yield* fence.aligned(new Set(rows.value.filter(isConnected).map(({ account }) => account)), present);
  });
