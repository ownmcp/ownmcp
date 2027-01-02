import { pointerOf } from "@ownmcp.dev/contracts/errors";
import { changingIn, type Entity, type Operation, type Paging, type RecipeDocument, type Tool } from "../document.ts";
import type { Json } from "../source.ts";
import { type InputSlot, isObject, type JsonObject, type QueryEntry, type TupleValue } from "../values.ts";
import { inferredOutput } from "./inferred.ts";
import type { OutlinedRequest, OutlinedValue, Source } from "./outline.ts";
import { jsonIn, keyOf, leavesOf, type Place, placesOf, type Steps } from "./places.ts";
import { cookieIn, headerMark, isComparable, marksIn } from "./recorded.ts";

export interface OperationParts {
  readonly request: string;
  readonly fields?: Readonly<Record<string, string>>;
  readonly choose?: Readonly<Record<string, Source["from"]>>;
  readonly entity?: string;
  readonly set: Partial<Operation> & Pick<Operation, "projection" | "class" | "route">;
}

export interface ToolParts {
  readonly name: string;
  readonly tool: Tool;
  readonly operations: Readonly<Record<string, OperationParts>>;
  readonly entities?: Readonly<Record<string, Entity>>;
  readonly errors?: NonNullable<RecipeDocument["auth"]["errors"]>;
  readonly inputs?: Readonly<Record<string, JsonObject>>;
}

export interface DraftSlot {
  readonly slot: string;
  readonly value: OutlinedValue;
  readonly source: Source;
}

export interface DraftedOperation {
  readonly operation: Operation;
  readonly request: OutlinedRequest;
  readonly slots: ReadonlyArray<DraftSlot>;
  readonly cookies: ReadonlyArray<Extract<Source, { readonly from: "cookie" }>>;
}

type Slots = NonNullable<NonNullable<Operation["request"]>["slots"]>;

const named = (text: string) => text.replaceAll(/[^A-Za-z0-9]+(.)?/gu, (_, next: string | undefined) => next?.toUpperCase() ?? "").replace(/^[^A-Za-z]+/u, "");

const fieldName = (place: Place, path: ReadonlyArray<string>) => {
  const last = (at: Steps) => at.findLast((step) => typeof step === "string");
  if (place.in === "path") return named((path[place.at - 1] ?? "id").replace(/s$/u, "")) || "id";
  return named(String(place.in === "header" ? place.name : place.in === "body" ? (last(place.at) ?? "value") : (last(place.at) ?? place.name))) || "value";
};

const slotOf = (slot: string, source: Source, field: string, method: string): Slots[string] | undefined => {
  switch (source.from) {
    case "cookie":
      return { from: "auth", value: named(source.cookie) };
    case "account":
      return { from: "binding", value: "subject" };
    case "fresh":
      return { from: "unique", as: "uuid" };
    case "earlier":
      return { from: "role", role: method === "GET" ? "lookup" : "token", field: source.pointer.split("/").at(-1) ?? slot };
    case "constant":
      return undefined;
    default:
      return { from: "input", field };
  }
};

const templateOf = (slot: string, source: Source) => ("before" in source ? `${source.before}{${slot}}${source.after}` : `{${slot}}`);

const planted = (entries: ReadonlyArray<{ readonly at: Steps; readonly value: Json }>): Json => {
  const [first] = entries;
  if (first === undefined) return null;
  if (first.at.length === 0) return first.value;
  const keys = [...new Set(entries.map(({ at }) => at[0] ?? ""))];
  const under = (key: string | number) => planted(entries.filter(({ at }) => at[0] === key).map(({ at, value }) => ({ at: at.slice(1), value })));
  return typeof keys[0] === "number" ? keys.map(under) : Object.fromEntries(keys.map((key) => [String(key), under(key)]));
};

const tupleTexts = (value: Json): TupleValue => (Array.isArray(value) ? (value as ReadonlyArray<Json>).map(tupleTexts) : isObject(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, tupleTexts(item)])) : typeof value === "string" ? value : JSON.stringify(value));

const textOf = (value: Json) => (typeof value === "string" ? value : JSON.stringify(value));

const chosen = (value: OutlinedValue, slot: string, choose: OperationParts["choose"]) => value.sources.find(({ from }) => from === choose?.[slot]) ?? value.sources[0];

const pagingOf = ({ paging }: OutlinedRequest): Paging | undefined => {
  if (paging === undefined) return undefined;
  const [first, ...rest] = paging.kind === "nextLink" ? paging.values : [];
  if (paging.kind === "nextLink") return first === undefined ? undefined : { kind: "nextLink", next: paging.next, values: [first, ...rest] };
  const slot = fieldName(paging.place, []);
  if (paging.kind === "cursor") return { kind: "cursor", next: paging.next, slot };
  return paging.kind === "pageNumber" ? { kind: "pageNumber", page: slot, first: paging.first } : { kind: "offsetCount", offset: slot, count: fieldName(paging.count, []), size: paging.size, advance: paging.advance };
};

const pagingPlaces = ({ paging }: OutlinedRequest): ReadonlyArray<readonly [string, Place]> => {
  if (paging === undefined || paging.kind === "nextLink") return [];
  return [paging.place, ...(paging.kind === "offsetCount" ? [paging.count] : [])].map((place) => [fieldName(place, []), place] as const);
};

export const subjectOf = ({ occurrences }: OutlinedRequest, subject: string | undefined) => {
  const replies = occurrences.flatMap(({ hop }) => {
    const reply = hop.status !== null && hop.status < 300 ? jsonIn(hop.received) : undefined;
    return reply === undefined ? [] : [leavesOf(reply)];
  });
  const [first = [], ...rest] = replies;
  const at = (leaves: typeof first) => leaves.flatMap((leaf) => (leaf.value === subject && leaf.at.every((step) => typeof step === "string") ? [`#${pointerOf(leaf.at)}`] : []));
  return subject === undefined ? undefined : at(first).toSorted((left, right) => left.length - right.length).find((pointer) => rest.every((leaves) => at(leaves).includes(pointer)));
};

export const draftedOperation = (request: OutlinedRequest, { fields = {}, choose, entity, set }: OperationParts, subject?: string): DraftedOperation => {
  const path = request.values.flatMap(({ place, seen: [first] }) => (place.in === "path" ? [String(first?.value ?? "")] : []));
  const taken = new Set(pagingPlaces(request).map(([slot]) => slot));
  const filled = request.values.map((value) => {
    const proposed = fieldName(value.place, path);
    const slot = Array.from({ length: taken.size + 1 }, (_, index) => (index === 0 ? proposed : `${proposed}${index + 1}`)).find((name) => !taken.has(name)) ?? proposed;
    const source = chosen(value, slot, choose);
    if (source.from !== "constant") taken.add(slot);
    return { slot: fields[slot] ?? slot, value, source };
  });
  const paging = pagingOf(request);
  const turned = request.occurrences.find(({ follows }) => follows !== undefined);
  const sentOrder = turned === undefined ? [] : placesOf(turned.hop).map(({ place }) => keyOf(place));
  const order = (place: Place) => (sentOrder.includes(keyOf(place)) ? sentOrder.indexOf(keyOf(place)) : sentOrder.length);
  const contents = [
    ...filled.map(({ slot, value, source }) => ({ place: value.place, value: source.from === "constant" ? source.value : templateOf(slot, source) })),
    ...pagingPlaces(request).map(([slot, place]) => ({ place, value: `{${slot}}` })),
  ].toSorted((left, right) => order(left.place) - order(right.place));
  const inQuery = contents.flatMap(({ place, value }) => (place.in === "query" ? [{ name: place.name, at: place.at, value }] : []));
  const query = [...new Set(inQuery.map(({ name }) => name))].map((name): QueryEntry => {
    const entries = inQuery.filter((entry) => entry.name === name);
    const tree = planted(entries);
    return isObject(tree) ? { name, tuple: Object.fromEntries(Object.entries(tree).map(([key, item]) => [key, tupleTexts(item)])) } : { name, value: textOf(tree) };
  });
  const headers = Object.fromEntries(contents.flatMap(({ place, value }) => (place.in === "header" ? [[place.name, textOf(value)] as const] : [])));
  const form = contents.flatMap(({ place, value }) => (place.in === "form" ? [[place.name, textOf(value)] as const] : []));
  const json = contents.flatMap(({ place, value }) => (place.in === "body" ? [{ at: place.at, value }] : []));
  const slots: Slots = Object.fromEntries(filled.flatMap(({ slot, source }) => {
    const declared = slotOf(slot, source, slot, request.method);
    return declared === undefined ? [] : [[slot, declared] as const];
  }));
  const inputs = filled.filter(({ source }) => slotOf("", source, "", request.method)?.from === "input");
  const required = inputs.flatMap(({ slot, value }) => (value.isAlwaysSent ? [slot] : []));
  const sent = {
    ...(query.length === 0 ? {} : { query }),
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    ...(form.length > 0 ? { body: { kind: "form" as const, fields: Object.fromEntries(form) } } : json.length > 0 ? { body: { kind: "json" as const, value: planted(json) } } : {}),
    ...(Object.keys(slots).length === 0 ? {} : { slots }),
  };
  const pointer = subjectOf(request, subject);
  const operation: Operation = {
    origin: request.origin,
    method: request.method as Operation["method"],
    path: `/${contents.flatMap(({ place, value }) => (place.in === "path" ? [textOf(value)] : [])).join("/")}`,
    input: { type: "object", ...(inputs.length === 0 ? {} : { properties: Object.fromEntries(inputs.map(({ slot }) => [slot, { type: "string" }])) }), ...(required.length === 0 ? {} : { required }) },
    ...(Object.keys(sent).length === 0 ? {} : { request: sent }),
    ...(paging === undefined ? {} : { paging }),
    output: { schema: inferredOutput(set.projection, request.occurrences.flatMap(({ hop }) => (hop.status !== null && hop.status >= 200 && hop.status < 300 && hop.received.state === "complete" ? [hop.received.text] : []))), ...(entity === undefined ? {} : { entity }) },
    effect: request.method === "GET" ? "read" : "write",
    weight: 1,
    ...(pointer === undefined ? {} : { subject: pointer }),
    ...set,
  };
  return { operation, request, slots: filled, cookies: filled.flatMap(({ source }) => (source.from === "cookie" ? [source] : [])) };
};

const openPages = (name: string, { request: { paging } }: DraftedOperation): ReadonlyArray<string> => {
  if (paging === undefined || paging.kind === "cursor" || paging.kind === "nextLink") return [];
  const slot = fieldName(paging.place, []);
  return paging.isLeftOutAtFirst ? [`The website leaves ${slot} out of its first request, and ${name} always sends it. Record the list once with ${slot} in the first request.`] : [];
};

const maskedHeaders = ({ occurrences }: OutlinedRequest) => [...new Set(occurrences.flatMap(({ hop }) => Object.entries(hop.headers).flatMap(([name, value]) => (value === headerMark ? [name.toLowerCase()] : []))))];

const openSlots = (name: string, { request, slots }: DraftedOperation): ReadonlyArray<string> =>
  slots.flatMap(({ slot, value, source }) => {
    const occurrences = value.seen.length;
    const decoded = source.from === "constant" && typeof source.value === "string" ? cookieIn(source.value) : undefined;
    if (decoded !== undefined) return [`${slot} of ${name} is the cookie ${decoded.cookie} with its percent signs decoded. A recipe has no form for that.`];
    if (source.from === "constant" && typeof source.value === "string" && marksIn(source.value).length > 0) {
      return [marksIn(source.value).every(isComparable) ? `${slot} of ${name} is masked and equal in every recording. Allow this field in the app and record once more.` : `${slot} of ${name} is masked without a number, so no recording can be compared. Allow this field in the app and record once more.`];
    }
    if (source.from === "different") return [`${slot} of ${name} differs between the recordings and appears in no address, typed text or earlier reply. It is drafted as an input.`];
    if (source.from === "message") return [`${slot} of ${name} comes from a live message, and a recipe reads no live message. It is drafted as an input.`];
    return source.from === "constant" && occurrences === 1 && request.occurrences.length === 1 && value.sources.length > 1 ? [`${slot} of ${name} is drafted as a constant, from one recording.`] : [];
  });

export const openIn = (name: string, drafted: DraftedOperation): ReadonlyArray<string> => [
  ...openSlots(name, drafted),
  ...openPages(name, drafted),
  ...maskedHeaders(drafted.request).map((header) => `The header ${header} of ${name} is masked, so the test cannot tell whether the website needs it.`),
];

const inputSlots = ({ operation }: DraftedOperation) => Object.entries(operation.request?.slots ?? {}).flatMap(([name, slot]): ReadonlyArray<readonly [string, InputSlot]> => (slot.from === "input" ? [[name, slot]] : []));

const openEffect = (name: string, drafted: DraftedOperation, answer: Operation["effect"] | undefined): ReadonlyArray<string> =>
  drafted.request.method === "GET" && answer === undefined && inputSlots(drafted).length > 0
    ? [`${name} is a GET with an input. Set its effect to write if it changes something at the website, as a link for a vote does, and to read if it changes nothing.`]
    : [];

const inverted = (slot: InputSlot, text: string): Json => Object.entries(slot.map ?? {}).find(([, code]) => code === text)?.[0] ?? text;

const typed = (schema: Json, field: string, value: Json): Json => {
  const property = isObject(schema) && isObject(schema["properties"]) ? schema["properties"][field] : undefined;
  const type = isObject(property) ? property["type"] : undefined;
  return (type === "integer" || type === "number") && typeof value === "string" && value !== "" && !Number.isNaN(Number(value)) ? Number(value) : type === "boolean" && (value === "true" || value === "false") ? value === "true" : value;
};

export const inputAt = (drafted: DraftedOperation, occurrence: string, written: (text: string) => string): JsonObject =>
  Object.fromEntries(
    inputSlots(drafted).flatMap(([name, slot]) => {
      const found = drafted.slots.find((one) => one.slot === name);
      const value = found?.value.seen.find((seen) => seen.occurrence === occurrence)?.value;
      if (found === undefined || value === undefined) return [];
      if (typeof value !== "string") return [[slot.field, value] as const];
      const { before, after } = "before" in found.source ? found.source : { before: "", after: "" };
      const text = written(value.slice(before.length, value.length - after.length));
      return [[slot.field, typed(drafted.operation.input, slot.field, inverted(slot, text))] as const];
    }),
  );

const derivedWith = (derived: Readonly<Record<string, { readonly cookie: string; readonly transform: "raw" | "unquote" }>> | undefined, drafted: ReadonlyArray<DraftedOperation>) => ({
  ...Object.fromEntries(drafted.flatMap(({ cookies }) => cookies.map(({ cookie, transform }) => [named(cookie), { cookie, transform }] as const))),
  ...derived,
});

export const withDerived = ({ auth, operations }: RecipeDocument, drafted: ReadonlyArray<DraftedOperation>): RecipeDocument["auth"] => {
  const needing = drafted.filter(({ cookies }) => cookies.length > 0);
  const own = operations[auth.probe]?.origin;
  const main = needing.filter(({ request }) => request.origin === own);
  const others = [...new Set(needing.map(({ request }) => request.origin))].filter((origin) => origin !== own);
  const origins = Object.fromEntries(
    others.flatMap((origin) => {
      const declared = auth.origins?.[origin];
      return declared === undefined ? [] : [[origin, { ...declared, derived: derivedWith(declared.derived, needing.filter(({ request }) => request.origin === origin)) }] as const];
    }),
  );
  return { ...auth, ...(main.length === 0 ? {} : { derived: derivedWith(auth.derived, main) }), ...(Object.keys(origins).length === 0 ? {} : { origins: { ...auth.origins, ...origins } }) };
};

export interface Draft {
  readonly document: RecipeDocument;
  readonly operations: ReadonlyMap<string, DraftedOperation>;
  readonly open: ReadonlyArray<string>;
  readonly changing: ReadonlyArray<string>;
}

export const draftOf = (base: RecipeDocument, outline: ReadonlyArray<OutlinedRequest>, parts: ToolParts, subject?: string): Draft => {
  const missing = Object.entries(parts.operations).filter(([, { request }]) => outline.every(({ id }) => id !== request));
  const operations = new Map(
    Object.entries(parts.operations).flatMap(([name, operation]) => {
      const request = outline.find(({ id }) => id === operation.request);
      return request === undefined ? [] : [[name, draftedOperation(request, operation, subject)] as const];
    }),
  );
  const document: RecipeDocument = { ...base, operations: { ...base.operations, ...Object.fromEntries([...operations].map(([name, { operation }]) => [name, operation])) } };
  const auth = withDerived(document, [...operations.values()]);
  const errors = [...(auth.errors ?? []).filter(({ status }) => parts.errors?.every((error) => error.status !== status) ?? true), ...(parts.errors ?? [])];
  return {
    document: {
      ...document,
      tools: { ...base.tools, [parts.name]: parts.tool },
      ...(parts.entities === undefined ? {} : { entities: { ...base.entities, ...parts.entities } }),
      auth: { ...auth, ...(errors.length === 0 ? {} : { errors }) } as RecipeDocument["auth"],
    },
    operations,
    changing: changingIn(document, parts.tool),
    open: [...missing.map(([name, { request }]) => `${name} names the request ${request}, and no recording holds it.`), ...[...operations].flatMap(([name, drafted]) => [...openIn(name, drafted), ...openEffect(name, drafted, parts.operations[name]?.set.effect)])],
  };
};
