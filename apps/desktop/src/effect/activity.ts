export type Entry = { readonly id: string; readonly at: number; readonly caller: string };

export type Source<E extends Entry> = { readonly name: string; readonly entries: ReadonlyArray<E>; readonly more: boolean };

export type Place = { readonly time: number; readonly source: string; readonly index: number };

export type Placed<E> = { readonly entry: E; readonly place: Place };

export type Group<E> = { readonly caller: string; readonly day: string; readonly entries: ReadonlyArray<E> };

export type ClockStyle = Pick<Intl.ResolvedDateTimeFormatOptions, "hourCycle" | "numberingSystem">;

const compared = (one: Place, other: Place) => {
  if (one.time !== other.time) return other.time - one.time;
  if (one.source !== other.source) return one.source < other.source ? -1 : 1;
  return one.index - other.index;
};

export const isBelow = (place: Place, edge: Place) => compared(place, edge) > 0;

const placedIn = <E extends Entry>({ name, entries }: Source<E>): ReadonlyArray<Placed<E>> => {
  let time = Number.POSITIVE_INFINITY;
  return entries.map((entry, index) => {
    time = Math.min(time, entry.at);
    return { entry, place: { time, source: name, index } };
  });
};

export const orderOf = <E extends Entry>(sources: ReadonlyArray<Source<E>>) => {
  const placed = sources.map((source) => ({ more: source.more, entries: placedIn(source) }));
  const ends = placed.flatMap(({ more, entries }) => (more ? entries.slice(-1).map(({ place }) => place) : []));
  const [line = null] = ends.toSorted(compared);
  const entries = placed
    .flatMap((source) => source.entries)
    .filter(({ place }) => line === null || !isBelow(place, line))
    .toSorted((one, other) => compared(one.place, other.place));
  return { entries, next: line === null ? null : line.source };
};

export const edgeBelow = <E>(entries: ReadonlyArray<Placed<E>>): Place | null => {
  const last = entries.at(-1);
  return last === undefined ? null : { ...last.place, index: Number.MAX_SAFE_INTEGER };
};

const gathered = <E extends Entry>(entries: ReadonlyArray<E>, dayOf: (at: number) => string): ReadonlyArray<Group<E>> => {
  const groups = new Map<string, { readonly caller: string; readonly day: string; readonly entries: Array<E> }>();
  for (const entry of entries) {
    const day = dayOf(entry.at);
    const key = JSON.stringify([entry.caller, day]);
    const group = groups.get(key) ?? { caller: entry.caller, day, entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
  }
  return [...groups.values()];
};

export const groupsOf = <E extends Entry>(entries: ReadonlyArray<Placed<E>>, edges: ReadonlyArray<Place>, dayOf: (at: number) => string): ReadonlyArray<Group<E>> => {
  const partOf = ({ place }: Placed<E>) => edges.filter((edge) => isBelow(place, edge)).length;
  return [...new Set(entries.map(partOf))].flatMap((part) => gathered(entries.filter((placed) => partOf(placed) === part).map(({ entry }) => entry), dayOf));
};

const dayLength = 86_400_000;

const dated = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" });

const datedWithYear = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric" });

const dayNumber = (at: Date) => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / dayLength;

export const dayText = (at: number, now: number) => {
  const [then, today] = [new Date(at), new Date(now)];
  const behind = dayNumber(today) - dayNumber(then);
  if (behind === 0) return "today";
  if (behind === 1) return "yesterday";
  return (then.getFullYear() === today.getFullYear() ? dated : datedWithYear).format(then);
};

export const deviceClock = (): ClockStyle => new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions();

export const timeText = (at: number, { hourCycle, numberingSystem }: ClockStyle) => new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit", numberingSystem, ...(hourCycle === undefined ? {} : { hourCycle }) }).format(at);
