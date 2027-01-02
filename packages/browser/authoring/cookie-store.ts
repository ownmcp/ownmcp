import { Option, Schema } from "effect";
import type { Room } from "./room.ts";

export interface StoreChange {
  readonly from: number;
  readonly at: number;
  readonly by: "expiry" | "unheard";
  readonly change: "set" | "deleted";
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly expires?: number;
  readonly httpOnly: boolean;
  readonly reasons: ReadonlyArray<string>;
  readonly isOfLastWindow: boolean;
  readonly isRenewal: boolean;
  readonly place: string;
}

export interface CookieStore {
  readonly look: (answer: unknown, now: number) => void;
  readonly changes: () => ReadonlyArray<StoreChange>;
  readonly isRead: () => boolean;
  readonly isKept: () => boolean;
  readonly hasGap: () => boolean;
  readonly stop: () => void;
}

const Stored = Schema.Struct({ name: Schema.String, value: Schema.String, domain: Schema.String, path: Schema.String, expires: Schema.Number, httpOnly: Schema.Boolean, partitionKey: Schema.optionalKey(Schema.Unknown) });
type Stored = typeof Stored.Type;

const Listed = Schema.decodeUnknownOption(Schema.Struct({ cookies: Schema.Array(Stored) }));

const placeOf = ({ name, domain, path, partitionKey }: Stored) => JSON.stringify([name, domain, path, partitionKey]);

const isOfWindow = ({ expires }: Stored) => expires <= 0;

const isOver = ({ expires }: Stored, now: number) => expires > 0 && expires * 1000 <= now;

const longestGap = 1_000;

export const makeCookieStore = (room: Room, noted: (cookie: Pick<Stored, "name" | "value" | "httpOnly">) => unknown): CookieStore => {
  const changes: Array<StoreChange> = [];
  let before: ReadonlyMap<string, Stored> | undefined;
  let [from, isWhole, hasGap, isFirstRead, isLastRead] = [0, true, false, true, false];

  const changed = (change: StoreChange["change"], cookie: Stored, now: number, seen: Partial<Pick<StoreChange, "by" | "isOfLastWindow" | "isRenewal">> = {}) => {
    const { name, value, domain, path, expires, httpOnly } = cookie;
    const found: StoreChange = { from, at: now, by: "unheard", change, name, value: change === "set" ? value : "", domain, path, ...(expires > 0 ? { expires: expires * 1000 } : {}), httpOnly, reasons: [], isOfLastWindow: false, isRenewal: false, place: placeOf(cookie), ...seen };
    if (room.take(JSON.stringify(seen.isRenewal === true ? { ...found, value: "" } : found).length)) changes.push(found);
    else isWhole = false;
  };

  const isRead = () => isFirstRead && isLastRead;

  return {
    look: (answer, now) => {
      const listed = Option.getOrUndefined(Listed(answer));
      isLastRead = listed !== undefined;
      if (listed === undefined) {
        if (before === undefined) isFirstRead = false;
        return;
      }
      if (before !== undefined && now - from > longestGap) hasGap = true;
      listed.cookies.forEach(noted);
      const after = new Map(listed.cookies.map((cookie) => [placeOf(cookie), cookie]));
      const isLastWindow = !listed.cookies.some(isOfWindow);
      for (const [place, cookie] of before ?? []) if (!after.has(place)) changed("deleted", cookie, now, { by: isOver(cookie, now) ? "expiry" : "unheard", isOfLastWindow: isLastWindow && isOfWindow(cookie) });
      if (before !== undefined) {
        for (const [place, cookie] of after) {
          const earlier = before.get(place);
          const isRenewal = earlier?.value === cookie.value;
          const held = isRenewal ? { ...cookie, value: earlier.value } : cookie;
          after.set(place, held);
          if (!isRenewal || earlier.expires !== cookie.expires) changed("set", held, now, { isRenewal });
        }
      }
      [before, from] = [after, now];
    },
    changes: () => changes,
    isRead,
    isKept: () => isWhole && isRead(),
    hasGap: () => hasGap,
    stop: () => {
      before = undefined;
      changes.length = 0;
    },
  };
};
