import { Effect, Stream } from "effect";
import { rereads, waitingText } from "$lib/current.ts";
import { known, runs } from "./accounts.ts";
import { accountLack, type Known } from "./connecting.ts";
import { tellTime } from "./halts.ts";
import { readLimits } from "./limits.ts";
import { readSchedule } from "./times.ts";

const second = 1_000;

const slept = 10_000;

const look = (accounts: ReadonlyArray<string>) =>
  Effect.forEach(accounts, (account) => Effect.all([Effect.ignore(readLimits(account)), Effect.ignore(readSchedule(account))], { concurrency: "unbounded", discard: true }), { discard: true });

const ticks = Stream.tick(second);

const wakes = Stream.mapAccum(ticks, Date.now, (before) => {
  const now = Date.now();
  return [now, now - before > slept ? [null] : []] as const;
});

const afterWaking = (accounts: ReadonlyArray<string>) => Stream.mapEffect(wakes, () => Effect.flatMap(runs, (isRunning) => (isRunning ? look(accounts) : Effect.void)));

const connected = (held: Known) => (held.accounts ?? []).flatMap((account) => (account.state === "active" && accountLack(held, account) === null ? [account.selector] : []));

const rereading = (accounts: ReadonlyArray<string>) => Stream.mapEffect(rereads, (phase) => (waitingText(phase) !== null || phase === "stopped" ? Effect.void : look(accounts)));

const telling = Stream.mapEffect(ticks, () => tellTime);

export const followHalt = (account: string) => Stream.drain(Stream.merge(telling, afterWaking([account])));

export const followHalts = Stream.drain(
  Stream.merge(
    telling,
    known.pipe(
      Stream.map(connected),
      Stream.changesWith((one, other) => one.length === other.length && one.every((account, index) => account === other[index])),
      Stream.switchMap((accounts) => Stream.merge(rereading(accounts), afterWaking(accounts))),
    ),
  ),
);
