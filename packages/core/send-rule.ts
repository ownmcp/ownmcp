export const sendSpans = { underway: 60_000, recent: 600_000 } as const;

export type EarlierSend = {
  readonly id: string;
  readonly at: number;
  readonly outcome: "open" | "lost" | "committed";
  readonly endedAt?: number;
};

export type SendRequest = { readonly control: "none" } | { readonly control: "intent" } | { readonly control: "repeat"; readonly of: string };

export type SendRuling =
  | { readonly _tag: "Send"; readonly sentBefore?: number; readonly continues?: string }
  | { readonly _tag: "Wait"; readonly attempt: string; readonly until: number }
  | { readonly _tag: "SentRecently"; readonly attempt: string; readonly at: number; readonly until: number }
  | { readonly _tag: "AskPerson"; readonly attempt: string }
  | { readonly _tag: "NotNewest"; readonly newest: string };

const sinceLastSuccess = (earlier: ReadonlyArray<EarlierSend>) => {
  const success = earlier.findLastIndex(({ outcome }) => outcome === "committed");
  return { success: earlier[success], unclear: earlier.slice(success + 1) };
};

const clearFrom = ({ at, outcome, endedAt = at }: EarlierSend) => (outcome === "open" ? at : Math.max(at, endedAt)) + sendSpans.underway;

export const sendRuling = (earlier: ReadonlyArray<EarlierSend>, request: SendRequest, now: number): SendRuling => {
  const { success, unclear } = sinceLastSuccess(earlier);
  const newest = unclear.at(-1) ?? success;
  if (newest === undefined) return { _tag: "Send" };
  const waiting = unclear.filter((attempt) => now < clearFrom(attempt)).toSorted((left, right) => clearFrom(right) - clearFrom(left))[0];
  if (waiting !== undefined) return { _tag: "Wait", attempt: waiting.id, until: clearFrom(waiting) };
  const lost = unclear.at(-1);
  if (request.control === "repeat" && request.of !== newest.id) return { _tag: "NotNewest", newest: newest.id };
  if (lost !== undefined) return request.control === "intent" ? { _tag: "Send", continues: lost.id } : { _tag: "AskPerson", attempt: lost.id };
  const sentAt = newest.endedAt ?? newest.at;
  if (request.control !== "repeat" && now < sentAt + sendSpans.recent) return { _tag: "SentRecently", attempt: newest.id, at: sentAt, until: sentAt + sendSpans.recent };
  return { _tag: "Send", sentBefore: sentAt };
};
