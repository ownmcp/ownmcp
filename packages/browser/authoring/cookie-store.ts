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
}

export interface CookieStore {
  readonly look: (answer: unknown, now: number) => void;
  readonly changes: () => ReadonlyArray<StoreChange>;
  readonly isCompared: () => boolean;
  readonly stop: () => void;
}

const Stored = Schema.Struct({ name: Schema.String, value: Schema.String, domain: Schema.String, path: Schema.String, expires: Schema.Number, httpOnly: Schema.Boolean, partitionKey: Schema.optionalKey(Schema.Unknown) });
type Stored = typeof Stored.Type;

const Listed = Schema.decodeUnknownOption(Schema.Struct({ cookies: Schema.Array(Stored) }));

const placeOf = ({ name, domain, path, partitionKey }: Stored) => JSON.stringify([name, domain, path, partitionKey]);

const isOfWindow = ({ expires }: Stored) => expires <= 0;

const isOver = ({ expires }: Stored, now: number) => expires > 0 && expires * 1000 <= now;

export const makeCookieStore = (room: Room, noted: (value: string, isGuarded: boolean) => unknown): CookieStore => {
  const changes: Array<StoreChange> = [];
  let before: ReadonlyMap<string, Stored> | undefined;
  let [from, isWhole, isLastRead] = [0, true, false];

  const changed = (change: StoreChange["change"], { name, value, domain, path, expires, httpOnly }: Stored, now: number, by: StoreChange["by"] = "unheard", isOfLastWindow = false) => {
    const found: StoreChange = { from, at: now, by, change, name, value: change === "set" ? value : "", domain, path, ...(expires > 0 ? { expires: expires * 1000 } : {}), httpOnly, reasons: [], isOfLastWindow };
    if (room.take(JSON.stringify(found).length)) changes.push(found);
    else isWhole = false;
    noted(value, httpOnly);
  };

  return {
    look: (answer, now) => {
      const listed = Option.getOrUndefined(Listed(answer));
      isLastRead = listed !== undefined;
      if (listed === undefined) {
        if (before === undefined) isWhole = false;
        return;
      }
      const after = new Map(listed.cookies.map((cookie) => [placeOf(cookie), cookie]));
      const isLastWindow = !listed.cookies.some(isOfWindow);
      for (const [place, cookie] of before ?? []) if (!after.has(place)) changed("deleted", cookie, now, isOver(cookie, now) ? "expiry" : "unheard", isLastWindow && isOfWindow(cookie));
      if (before !== undefined) for (const [place, cookie] of after) if (before.get(place)?.value !== cookie.value) changed("set", cookie, now);
      [before, from] = [after, now];
    },
    changes: () => changes,
    isCompared: () => isWhole && isLastRead,
    stop: () => {
      before = undefined;
      changes.length = 0;
    },
  };
};
