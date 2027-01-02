import { pointerOf } from "@ownmcp.dev/contracts/errors";
import type { Json } from "../source.ts";
import { isObject } from "../values.ts";
import { decoded, jsonIn, keyOf, type Leaf, leavesOf, originOf, type Place, placesOf, queryOf, segmentsOf, type Steps } from "./places.ts";
import { type Around, cookieIn, type DerivedCookie, hopsOf, isMasked, type RecordedHop, type RecordedMessage, type TaskRecording, typedIn } from "./recorded.ts";

export type Source =
  | ({ readonly from: "cookie"; readonly transform: "raw" | "unquote" } & Omit<DerivedCookie, "transform">)
  | ({ readonly from: "typed" | "address" | "account" | "message" } & Around)
  | ({ readonly from: "earlier"; readonly request: string; readonly pointer: string } & Around)
  | { readonly from: "constant"; readonly value: Json }
  | { readonly from: "fresh" | "different" };

export interface OutlinedValue {
  readonly place: Place;
  readonly sources: readonly [Source, ...Source[]];
  readonly isAlwaysSent: boolean;
  readonly seen: ReadonlyArray<{ readonly occurrence: string; readonly value: Json }>;
}

interface NumberedPages {
  readonly place: Place;
  readonly omitFirst: boolean;
}

export type OutlinedPaging =
  | { readonly kind: "nextLink"; readonly next: string; readonly values: ReadonlyArray<string> }
  | { readonly kind: "cursor"; readonly next: string; readonly place: Place }
  | ({ readonly kind: "pageNumber"; readonly first: 0 | 1 } & NumberedPages)
  | ({ readonly kind: "offsetCount"; readonly count: Place; readonly size: number; readonly advance: "rows" | "size" } & NumberedPages);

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
  readonly messages: ReadonlyArray<string>;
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

const messageTexts = (messages: ReadonlyArray<RecordedMessage>, until: number): ReadonlyArray<string> =>
  messages.flatMap(({ at, received }) => {
    const value = at > until || received === undefined ? undefined : jsonIn(received);
    return value === undefined ? [] : leavesOf(value).flatMap((leaf) => textOf(leaf.value) ?? []).filter((text) => text.length >= shortest);
  });

const seenIn = ({ id, captures }: TaskRecording): ReadonlyArray<Seen> => {
  const addresses: Array<string> = [];
  const found: Array<Seen> = [];
  const messages = captures.flatMap((capture) => capture.messages ?? []);
  for (const capture of captures) {
    const { action } = capture;
    if (action.kind === "navigate") addresses.push(...addressParts(action.address));
    for (const hop of hopsOf(capture)) {
      found.push({ recording: id, order: found.length, hop, leaves: new Map(placesOf(hop).map((leaf) => [keyOf(leaf.place), leaf])), reply: jsonIn(hop.received), addresses: [...addresses], messages: messageTexts(messages, hop.at ?? capture.at ?? 0) });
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

const identifier = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

export const countIn = (value: Json | undefined) => {
  const text = value === undefined ? undefined : textOf(value);
  return text === undefined || !/^(?:0|[1-9]\d{0,14})$/u.test(text) ? undefined : Number(text);
};

const lengthsIn = (value: Json): ReadonlyArray<number> => {
  if (Array.isArray(value)) return [value.length, ...(value as ReadonlyArray<Json>).flatMap(lengthsIn)];
  return isObject(value) ? Object.values(value).flatMap(lengthsIn) : [];
};

const pageName = /page|^pg?$|index/iu;

export const isPageName = (place: Place) => pageName.test(String(("at" in place && typeof place.at !== "number" ? place.at.findLast((part) => typeof part === "string") : undefined) ?? ("name" in place ? place.name : "")));

const numberedFrom = (before: Seen, after: Seen, changed: ReadonlyArray<Leaf>): OutlinedPaging | undefined => {
  const [moved, ...others] = changed.filter(({ value }) => typeof value !== "string" || !identifier.test(value));
  if (moved === undefined || others.length > 0 || before.reply === undefined || [...before.leaves.keys()].some((key) => !after.leaves.has(key))) return undefined;
  const { place } = moved;
  const earlier = before.leaves.get(keyOf(place));
  const [from, to] = [countIn(earlier?.value), countIn(moved.value)];
  if (place.in === "path" || place.in === "header" || to === undefined || (earlier !== undefined && from === undefined)) return undefined;
  const omitFirst = from === undefined;
  if (isPageName(place)) {
    const last = from ?? (to === 1 ? 0 : 1);
    return to === last + 1 ? { kind: "pageNumber", place, first: last === 0 ? 0 : 1, omitFirst } : undefined;
  }
  const step = to - (from ?? 0);
  const isRows = step > 0 && lengthsIn(before.reply).includes(step);
  const sizes = [...after.leaves.values()].flatMap((leaf) => {
    const size = leaf === moved || leaf.place.in === "path" || leaf.place.in === "header" ? undefined : countIn(leaf.value);
    return size === undefined || size < 1 || size < step ? [] : [{ count: leaf.place, size }];
  });
  const sized = sizes.find(({ size }) => size === step) ?? (isRows && step > 1 ? sizes[0] : undefined);
  return sized === undefined ? undefined : { kind: "offsetCount", place, ...sized, advance: isRows ? "rows" : "size", omitFirst };
};

const turning = /next|cursor|token|after|offset|start/iu;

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
    return source === undefined ? [] : [{ kind: "cursor" as const, next: `#${pointerOf(source.at)}`, place, isNamed: countIn(value) === undefined || turning.test(String(source.at.at(-1))) }];
  });
  const [found, ...more] = cursor;
  const only = found === undefined || more.length > 0 ? undefined : { kind: found.kind, next: found.next, place: found.place };
  return only !== undefined && found?.isNamed === true ? only : (numberedFrom(before, after, changed) ?? only);
};

const pagingOfAll = (each: ReadonlyArray<OutlinedPaging>, members: ReadonlyArray<Seen>): OutlinedPaging | undefined => {
  const [first] = each;
  if (first === undefined || first.kind === "cursor" || first.kind === "nextLink") return first;
  const same = each.flatMap((paging) => (paging.kind === first.kind && keyOf(paging.place) === keyOf(first.place) ? [paging] : []));
  const start = first.kind === "offsetCount" || same.some((paging) => paging.kind === "pageNumber" && paging.first === 0) ? 0 : 1;
  const omitFirst = same.some((paging) => paging.omitFirst) && !members.some(({ leaves }) => countIn(leaves.get(keyOf(first.place))?.value) === start);
  if (first.kind === "pageNumber") return { ...first, omitFirst, first: start };
  return { ...first, omitFirst, advance: same.some((paging) => paging.kind === "offsetCount" && paging.advance === "size") ? "size" : "rows" };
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
  const messages = shared(held.map(({ seen, value }) => around(value, seen.messages)), sameAround).map((found) => ({ from: "message" as const, ...found }));
  const derived = [...account, ...address, ...replies, ...messages];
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
    const paging = pagingOfAll(turned.flatMap(({ page }) => page?.paging ?? []), members);
    const pages = (place: Place) => paging !== undefined && (paging.kind === "nextLink" ? place.in === "query" && paging.values.includes(place.name) : [paging.place, ...(paging.kind === "offsetCount" ? [paging.count] : [])].some((one) => keyOf(one) === keyOf(place)));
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
