import { pointerOf } from "@ownmcp.dev/contracts/errors";
import type { Json } from "../source.ts";
import { decoded, jsonIn, keyOf, type Leaf, leavesOf, originOf, type Place, placesOf, queryOf, segmentsOf, type Steps } from "./places.ts";
import { type Around, cookieIn, type DerivedCookie, isMasked, type RecordedHop, type TaskRecording, typedIn } from "./recorded.ts";

export type Source =
  | ({ readonly from: "cookie"; readonly transform: "raw" | "unquote" } & Omit<DerivedCookie, "transform">)
  | ({ readonly from: "typed" | "address" | "account" } & Around)
  | ({ readonly from: "earlier"; readonly request: string; readonly pointer: string } & Around)
  | { readonly from: "constant"; readonly value: Json }
  | { readonly from: "fresh" | "different" };

export interface OutlinedValue {
  readonly place: Place;
  readonly sources: readonly [Source, ...Source[]];
  readonly isAlwaysSent: boolean;
  readonly seen: ReadonlyArray<{ readonly occurrence: string; readonly value: Json }>;
}

export type OutlinedPaging = { readonly kind: "nextLink"; readonly next: string; readonly values: ReadonlyArray<string> } | { readonly kind: "cursor"; readonly next: string; readonly place: Place };

export interface Occurrence {
  readonly id: string;
  readonly recording: string;
  readonly order: number;
  readonly hop: RecordedHop;
  readonly follows: string | undefined;
}

export interface OutlinedRequest {
  readonly id: string;
  readonly method: string;
  readonly origin: string;
  readonly occurrences: ReadonlyArray<Occurrence>;
  readonly values: ReadonlyArray<OutlinedValue>;
  readonly paging: OutlinedPaging | undefined;
}

interface Seen {
  readonly recording: string;
  readonly order: number;
  readonly hop: RecordedHop;
  readonly leaves: ReadonlyMap<string, Leaf>;
  readonly reply: Json | undefined;
  readonly addresses: ReadonlyArray<string>;
}

const discriminators: ReadonlySet<string> = new Set(["queryid", "doc_id", "operationname", "q", "action", "decorationid", "type"]);

const shortest = 3;

const textOf = (value: Json) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : undefined);

const isDelimiter = (mark: string | undefined) => mark === undefined || /[^\p{L}\p{N}_-]/u.test(mark);

const placesIn = (value: string, part: string): ReadonlyArray<number> => {
  const found: Array<number> = [];
  for (let at = part === "" ? -1 : value.indexOf(part); at >= 0; at = value.indexOf(part, at + 1)) if (isDelimiter(value[at - 1]) && isDelimiter(value[at + part.length])) found.push(at);
  return found;
};

export const holds = (value: Json, part: string) => {
  const text = textOf(value);
  return text !== undefined && [text, decoded(text)].some((read) => placesIn(read, part).length > 0);
};

const within = (value: string, part: string): Around | undefined => {
  if (value === part) return { before: "", after: "" };
  const [at] = part.length < shortest ? [] : placesIn(value, part);
  return at === undefined ? undefined : { before: value.slice(0, at), after: value.slice(at + part.length) };
};

const addressParts = (address: string): ReadonlyArray<string> => [...segmentsOf(address), ...queryOf(address).flatMap(({ value }) => leavesOf(value).flatMap((leaf) => textOf(leaf.value) ?? []))].filter((part) => part !== "");

const seenIn = ({ id, captures }: TaskRecording): ReadonlyArray<Seen> => {
  const addresses: Array<string> = [];
  const found: Array<Seen> = [];
  for (const { action, requests } of captures) {
    if (action.kind === "navigate") addresses.push(...addressParts(action.address));
    for (const hop of requests) {
      found.push({ recording: id, order: found.length, hop, leaves: new Map(placesOf(hop).map((leaf) => [keyOf(leaf.place), leaf])), reply: jsonIn(hop.received), addresses: [...addresses] });
    }
  }
  return found;
};

const isOpaque = (text: string) => isMasked(text) || /\d/u.test(text) || (/[a-z]/u.test(text) && /[A-Z]/u.test(text));

const choosesOf = ({ leaves }: Seen) =>
  JSON.stringify(
    [...leaves.values()].flatMap(({ place, value }) => {
      const name = place.in === "query" || place.in === "form" ? (place.at.length === 0 ? place.name : undefined) : place.in === "body" && place.at.length === 1 ? String(place.at[0]) : undefined;
      return name !== undefined && discriminators.has(name.toLowerCase()) && typeof value === "string" && !isMasked(value) ? [[name, value]] : [];
    }).toSorted(),
  );

const sameRequest = (left: Seen, right: Seen, earlier: (seen: Seen) => ReadonlyArray<Seen>) => {
  if (left.hop.method !== right.hop.method || originOf(left.hop.address) !== originOf(right.hop.address) || choosesOf(left) !== choosesOf(right)) return false;
  const [one, other] = [segmentsOf(left.hop.address), segmentsOf(right.hop.address)];
  const explained = (seen: Seen, segment: string) => isOpaque(segment) || seen.addresses.includes(segment) || earlier(seen).some(({ reply }) => reply !== undefined && leavesOf(reply).some(({ value }) => value === segment));
  return one.length === other.length && one.every((segment, at) => segment === other[at] || (explained(left, segment) && explained(right, other[at] ?? "")));
};

const anyItem = (at: Steps) => at.map((step) => (typeof step === "number" ? "*" : step));

const pagingFrom = (before: Seen, after: Seen): OutlinedPaging | undefined => {
  const leaves = before.reply === undefined ? [] : leavesOf(before.reply);
  const sent = after.hop.address;
  const link = leaves.find(({ value }) => typeof value === "string" && value !== "" && URL.canParse(value, before.hop.address) && new URL(value, before.hop.address).href === new URL(sent).href);
  const isNew = ([key, { value }]: readonly [string, Leaf]) => before.leaves.get(key)?.value !== value;
  const changed = [...after.leaves].filter(isNew).map(([, leaf]) => leaf);
  if (link !== undefined) {
    const values = [...new Set(changed.flatMap(({ place }) => (place.in === "query" ? [place.name] : [])))];
    return values.length === 0 ? undefined : { kind: "nextLink", next: `#${pointerOf(link.at)}`, values };
  }
  const cursor = changed.flatMap(({ place, value }) => {
    const text = textOf(value);
    const source = text === undefined || text === "" ? undefined : leaves.find((leaf) => !leaf.at.some((step) => typeof step === "number") && textOf(leaf.value) === text);
    return source === undefined ? [] : [{ kind: "cursor" as const, next: `#${pointerOf(source.at)}`, place }];
  });
  return cursor.length === 1 ? cursor[0] : undefined;
};

const sameAround = (left: Around, right: Around) => left.before === right.before && left.after === right.after;

const shared = <A extends Around>(each: ReadonlyArray<ReadonlyArray<A>>, same: (left: A, right: A) => boolean) => {
  const [first = [], ...rest] = each;
  return first.filter((found, index) => first.findIndex((other) => same(found, other)) === index && rest.every((others) => others.some((other) => same(found, other))));
};

interface Held {
  readonly seen: Seen;
  readonly value: Json;
}

const around = (value: Json, parts: ReadonlyArray<string>) => {
  const text = textOf(value);
  return text === undefined ? [] : parts.flatMap((part) => within(text, part) ?? []);
};

const identifier = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

const isFresh = (held: ReadonlyArray<Held>) => held.every(({ seen, value }) => seen.hop.method !== "GET" && typeof value === "string" && (isMasked(value) || identifier.test(value))) && new Set(held.map(({ value }) => value)).size === held.length;

const sourcesOf = (held: readonly [Held, ...Held[]], subject: string | undefined, earlier: (seen: Seen) => ReadonlyArray<Seen>, idOf: (seen: Seen) => string): readonly [Source, ...Source[]] => {
  const [first] = held;
  const texts = held.map(({ value }) => textOf(value));
  const cookie = typeof first.value === "string" ? cookieIn(first.value) : undefined;
  if (cookie !== undefined && cookie.transform !== "decode" && texts.every((text) => text === first.value)) return [{ from: "cookie", ...cookie, transform: cookie.transform }];
  const [typed] = shared(held.map(({ value }) => (typeof value === "string" ? [typedIn(value) ?? []].flat() : [])), sameAround);
  if (typed !== undefined) return [{ from: "typed", ...typed }];
  const account = subject === undefined ? [] : shared(held.map(({ value }) => around(value, [subject])), sameAround).map((found) => ({ from: "account" as const, ...found }));
  const address = shared(held.map(({ seen, value }) => around(value, seen.addresses)), sameAround).map((found) => ({ from: "address" as const, ...found }));
  const replies = shared(
    held.map(({ seen, value }) =>
      earlier(seen).flatMap((before) =>
        before.reply === undefined
          ? []
          : leavesOf(before.reply).flatMap((leaf) => {
              const text = textOf(leaf.value);
              return text === undefined || text.length < shortest ? [] : around(value, [text]).map((found) => ({ from: "earlier" as const, request: idOf(before), pointer: `#${pointerOf(anyItem(leaf.at))}`, ...found }));
            }),
      ),
    ),
    (left, right) => sameAround(left, right) && left.request === right.request && left.pointer === right.pointer,
  );
  const derived = [...account, ...address, ...replies];
  const isEqual = held.every(({ value }) => value === first.value);
  const [found] = derived;
  if (!isEqual) return found === undefined ? (isFresh(held) ? [{ from: "fresh" }, { from: "different" }] : [{ from: "different" }]) : [found, ...derived.slice(1)];
  const constant = { from: "constant" as const, value: first.value };
  const isFromPlace = found !== undefined && (found.from === "account" || (new Set(held.map(({ seen }) => seen.recording)).size === 1 && isOpaque(String(first.value))));
  return isFromPlace ? [found, ...derived.slice(1), constant] : [constant, ...derived];
};

const idFor = (request: Seen) => `${request.hop.method} ${originOf(request.hop.address)}/${segmentsOf(request.hop.address).map((segment) => (isOpaque(segment) ? "*" : segment)).join("/")}`;

export const outlineOf = (recordings: ReadonlyArray<TaskRecording>, subject?: string): ReadonlyArray<OutlinedRequest> => {
  const byRecording = new Map(recordings.map((recording) => [recording.id, seenIn(recording)]));
  const all = [...byRecording.values()].flat();
  const earlier = (seen: Seen) => (byRecording.get(seen.recording) ?? []).slice(0, seen.order);
  const groups: Array<{ readonly id: string; readonly members: [Seen, ...Seen[]] }> = [];
  for (const seen of all) {
    const group = groups.find(({ members: [first] }) => sameRequest(first, seen, earlier));
    if (group !== undefined) group.members.push(seen);
    else {
      const id = idFor(seen);
      const repeats = groups.filter((other) => other.id === id || other.id.startsWith(`${id} (`)).length;
      groups.push({ id: repeats === 0 ? id : `${id} (${repeats + 1})`, members: [seen] });
    }
  }
  const idOf = (seen: Seen) => groups.find(({ members }) => members.includes(seen))?.id ?? "";
  const nameOf = (seen: Seen) => `${seen.recording}#${seen.order}`;
  return groups.map(({ id, members }) => {
    const turned = members.map((seen) => {
      const pages = members.filter((other) => other.recording === seen.recording && other.order < seen.order).toReversed().flatMap((before) => {
        const paging = pagingFrom(before, seen);
        return paging === undefined ? [] : [{ before, paging }];
      });
      return { seen, page: pages[0] };
    });
    const paging = turned.find(({ page }) => page !== undefined)?.page?.paging;
    const pages = (place: Place) => paging !== undefined && (paging.kind === "nextLink" ? place.in === "query" && paging.values.includes(place.name) : keyOf(paging.place) === keyOf(place));
    const keys = [...new Set(members.flatMap(({ leaves }) => [...leaves.keys()]))];
    const values = keys.flatMap((key): ReadonlyArray<OutlinedValue> => {
      const held = members.flatMap((seen) => {
        const leaf = seen.leaves.get(key);
        return leaf === undefined ? [] : [{ seen, value: leaf.value, place: leaf.place }];
      });
      const [first, ...rest] = held;
      if (first === undefined || pages(first.place)) return [];
      return [{ place: first.place, sources: sourcesOf([first, ...rest], subject, earlier, idOf), isAlwaysSent: held.length === members.length, seen: held.map(({ seen, value }) => ({ occurrence: nameOf(seen), value })) }];
    });
    return {
      id,
      method: members[0].hop.method,
      origin: originOf(members[0].hop.address),
      occurrences: turned.map(({ seen, page }) => ({ id: nameOf(seen), recording: seen.recording, order: seen.order, hop: seen.hop, follows: page === undefined ? undefined : nameOf(page.before) })),
      values,
      paging,
    };
  });
};
