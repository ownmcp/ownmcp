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

export const ruledOn = (fence: Fence, rows: ReadonlyArray<Registered>, { attempt, account, number }: CandidateRow) => {
  const published = account === null || number === null ? false : happened(rows, account, number);
  if (published === undefined) return Effect.succeed(undefined);
  return published ? fence.finished(attempt) : fence.withdrawn(attempt);
};

const resultAfterCut = (rows: ReadonlyArray<Registered>, { account, number }: StartRow): StartResult => {
  const row = rows.find((held) => held.account === account);
  const connects = account !== null && number !== null && row !== undefined && isConnected(row) && row.held?.connection === number + 1;
  return connects ? { _tag: "Connected", account } : { _tag: "Cancelled", by: "engine" };
};

export const settledStart = (fence: Fence, rows: ReadonlyArray<Registered>, start: StartRow) =>
  Effect.gen(function* () {
    const [result, ended] = [resultAfterCut(rows, start), yield* Clock.currentTimeMillis];
    yield* fence.startEnded(start, result, ended);
    return { ...start, result, ended };
  });

export const settledAtOpening = (fence: Fence, { known }: Pick<AccountRegistry, "known">, present: (account: string, generation: string) => boolean) =>
  Effect.gen(function* () {
    const rows = yield* Effect.option(known);
    if (Option.isNone(rows)) return;
    for (const row of yield* fence.candidates) yield* ruledOn(fence, rows.value, row);
    for (const start of yield* fence.startsOpen) yield* Effect.ignore(settledStart(fence, rows.value, start));
    yield* startsCleared(fence);
    yield* fence.aligned(new Set(rows.value.filter(isConnected).map(({ account }) => account)), present);
  });
