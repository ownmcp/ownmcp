import type { LimitRow, ScheduleShown } from "@ownmcp.dev/contracts/settings";
import { DateTime, Effect, Schema, SubscriptionRef } from "effect";

export const Halted = Schema.Record(Schema.String, Schema.String);

export type Halted = typeof Halted.Type;

type Span = { readonly from: number; readonly until: number };

type Facts = { readonly limited: number; readonly open: ReadonlyArray<Span> | null };

const copy = {
  limit: "Limit reached",
  today: (time: string) => `Back at ${time}`,
  later: (day: string) => `Back ${day}`,
};

const never = Number.POSITIVE_INFINITY;

const day = 86_400_000;

const nothing: Facts = { limited: 0, open: null };

const millis = (at: DateTime.Utc | null | undefined) => (at == null ? never : DateTime.toEpochMillis(at));

export const limitedUntil = (rows: ReadonlyArray<Pick<LimitRow, "key" | "remaining" | "resetAt">>) => {
  const free = (wanted: LimitRow["key"]) => rows.filter(({ key }) => key === wanted).map(({ remaining, resetAt }) => (remaining > 0 ? 0 : millis(resetAt)));
  const kinds = free("class");
  return Math.max(0, ...free("day"), kinds.length === 0 ? 0 : Math.min(...kinds));
};

const spansOf = ({ opensAt, closesAt }: NonNullable<ScheduleShown["rules"][number]["next"]>): ReadonlyArray<Span> => {
  const [opens, closes] = [millis(opensAt?.at), millis(closesAt?.at)];
  return opensAt === null || closes < opens ? [{ from: 0, until: closes }, { from: opens, until: never }] : [{ from: opens, until: closes }];
};

export const openIn = ({ on, rules }: Pick<ScheduleShown, "on"> & { readonly rules: ReadonlyArray<Pick<ScheduleShown["rules"][number], "next">> }) => (on ? rules.flatMap(({ next }) => (next === null ? [] : spansOf(next))) : null);

const opensAt = (open: Facts["open"], now: number) => {
  if (open === null || open.some(({ from, until }) => from <= now && now < until)) return now;
  return Math.min(never, ...open.flatMap(({ from }) => (from > now ? [from] : [])));
};

const backWord = (opens: number, now: number, timeZone: string | undefined) => {
  const written = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { ...options, timeZone }).format(opens);
  const time = written({ hour: "2-digit", minute: "2-digit" });
  if (opens - now < day) return copy.today(time);
  return copy.later(opens - now < 7 * day ? `${written({ weekday: "short" })} ${time}` : written({ day: "numeric", month: "short" }));
};

export const haltAt = ({ limited, open }: Facts, now: number, zone?: string) => {
  const opens = opensAt(open, now);
  if (opens > now && opens < never && limited <= opens) return backWord(opens, now, zone);
  return limited > now ? copy.limit : null;
};

const facts = new Map<string, Facts>();

const shown = Effect.runSync(SubscriptionRef.make<Halted>({}));

export const halted = SubscriptionRef.changes(shown);

export const tellTime = Effect.suspend(() => {
  const now = Date.now();
  const before = SubscriptionRef.getUnsafe(shown);
  const next = Object.fromEntries([...facts].flatMap(([account, held]) => [haltAt(held, now)].flatMap((word) => (word === null ? [] : [[account, word] as const]))));
  const isSame = Object.keys(before).length === Object.keys(next).length && Object.entries(next).every(([account, word]) => before[account] === word);
  return isSame ? Effect.void : SubscriptionRef.set(shown, next);
});

const note = (account: string, change: Partial<Facts>) => Effect.andThen(Effect.sync(() => void facts.set(account, { ...(facts.get(account) ?? nothing), ...change })), tellTime);

export const noteLimits = (account: string, rows: ReadonlyArray<LimitRow>) => note(account, { limited: limitedUntil(rows) });

export const noteTimes = (account: string, schedule: ScheduleShown) => note(account, { open: openIn(schedule) });
