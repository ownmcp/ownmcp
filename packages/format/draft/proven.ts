import type { RecipeDocument } from "../document.ts";
import type { Json } from "../source.ts";
import { isObject } from "../values.ts";
import { decoded, keyOf, leavesOf, originOf, type Place, placesOf, segmentsOf, type Steps } from "./places.ts";
import { hasText } from "./forms.ts";
import { hopsOf, type RecordedHop, type TaskRecording } from "./recorded.ts";
import { addressTexts, textOf } from "./texts.ts";

export interface Constant {
  readonly at: string;
  readonly text: string;
}

const slot = /\{[A-Za-z]\w{0,63}\}/u;

interface Sent {
  readonly place: Place;
  readonly template: string;
}

interface Fixed extends Constant {
  readonly sent: ReadonlyArray<Sent>;
}

const textsAt = (at: string, value: Json | undefined, sentAs: (steps: Steps, text: string) => ReadonlyArray<Sent>): ReadonlyArray<Fixed> =>
  value === undefined
    ? []
    : leavesOf(value).flatMap((leaf) => {
        const text = textOf(leaf.value);
        return text === undefined ? [] : [{ at: [at, ...leaf.at].join("."), text, sent: sentAs(leaf.at, text) }];
      });

const itemsOf = (value: Json | undefined) => (Array.isArray(value) ? (value as ReadonlyArray<Json>) : []);

const requestOf = (at: string, request: Json | undefined): ReadonlyArray<Fixed> => {
  if (!isObject(request)) return [];
  const { query, headers, body, slots } = request;
  const [values, fields] = isObject(body) ? [body["value"], body["fields"]] : [];
  const sentIn = (placeOf: (steps: Steps) => Place) => (steps: Steps, template: string) => [{ place: placeOf(steps), template }];
  const written = [
    ...itemsOf(query).flatMap((entry, index) => {
      if (!isObject(entry)) return [];
      const inQuery = sentIn((steps) => ({ in: "query", name: String(entry["name"]), at: steps }));
      return [...textsAt(`${at}.query.${index}.value`, entry["value"], inQuery), ...textsAt(`${at}.query.${index}.tuple`, entry["tuple"], inQuery)];
    }),
    ...textsAt(`${at}.headers`, headers, sentIn(([name]) => ({ in: "header", name: String(name).toLowerCase() }))),
    ...textsAt(`${at}.body.value`, values, sentIn((steps) => ({ in: "body", at: steps }))),
    ...textsAt(`${at}.body.fields`, fields, sentIn(([name]) => ({ in: "form", name: String(name), at: [] }))),
  ];
  const sentThrough = (name: string) => (_: Steps, text: string) => written.flatMap(({ sent }) => sent.flatMap(({ place, template }) => (template.includes(`{${name}}`) ? [{ place, template: template.replaceAll(`{${name}}`, () => text) }] : [])));
  return [
    ...written,
    ...Object.entries(isObject(slots) ? slots : {}).flatMap(([name, entry]) => (isObject(entry) ? [...textsAt(`${at}.slots.${name}.otherwise`, entry["otherwise"], sentThrough(name)), ...textsAt(`${at}.slots.${name}.map`, entry["map"], sentThrough(name))] : [])),
  ];
};

const pathOf = (at: string, path: Json | undefined): ReadonlyArray<Constant> => (typeof path === "string" ? path.split("/").map((text) => ({ at, text })) : []);

const pathsOf = (at: string, paths: Json | undefined) => itemsOf(paths).flatMap((path, index) => pathOf(`${at}.${index}`, path));

const pathsOfPage = (at: string, page: Json | undefined): ReadonlyArray<Constant> => {
  if (!isObject(page)) return [];
  return [
    ...pathsOf(`${at}.landing`, page["landing"]),
    ...pathsOf(`${at}.needed`, page["needed"]),
    ...itemsOf(page["absent"]).flatMap((sign, index) => (isObject(sign) ? pathOf(`${at}.absent.${index}.landing`, sign["landing"]) : [])),
    ...itemsOf(page["links"]).flatMap((link, index) => (isObject(link) ? pathOf(`${at}.links.${index}.path`, link["path"]) : [])),
  ];
};

const entriesOf = (recipe: RecipeDocument): ReadonlyArray<{ readonly at: string; readonly entry: { readonly [name: string]: Json } }> => {
  const written = JSON.parse(JSON.stringify(recipe)) as Readonly<Record<string, Json>>;
  return ["operations", "pages", "presses"].flatMap((part) => Object.entries(isObject(written[part]) ? written[part] : {}).flatMap(([name, entry]) => (isObject(entry) ? [{ at: `${part}.${name}`, entry }] : [])));
};

export const constantsOf = (recipe: RecipeDocument): ReadonlyArray<Constant> =>
  entriesOf(recipe)
    .flatMap(({ at, entry: { path, request, proof, page, needed } }): ReadonlyArray<Constant> => [...pathOf(`${at}.path`, path), ...requestOf(`${at}.request`, request), ...pathsOfPage(`${at}.page`, page), ...pathsOf(`${at}.needed`, needed), ...(isObject(proof) ? [...pathOf(`${at}.proof.path`, proof["path"]), ...requestOf(`${at}.proof`, proof)] : [])])
    .map(({ at, text }) => ({ at, text }));

const patternOf = (pieces: ReadonlyArray<string>) => new RegExp(`^${pieces.map((piece) => RegExp.escape(piece)).join("[^]+")}$`, "u");

const sentIn = (recordings: ReadonlyArray<TaskRecording>): ReadonlyArray<string> =>
  recordings.flatMap(({ captures }) =>
    captures.flatMap((capture) => [
      ...(capture.action.kind === "navigate" ? addressTexts(capture.action.address) : []),
      ...hopsOf(capture).flatMap((hop) => [...placesOf(hop).flatMap(({ value }) => textOf(value) ?? []), ...Object.values(hop.headers)]),
    ]),
  );

export const unprovenConstants = (recipe: RecipeDocument, recordings: ReadonlyArray<TaskRecording>): ReadonlyArray<Constant> => {
  const sent = new Set(sentIn(recordings));
  return constantsOf(recipe).filter(({ text }) => {
    const pieces = text.split(slot);
    if (!pieces.some(hasText)) return false;
    if (pieces.length === 1) return !sent.has(text) && !sent.has(decoded(text));
    const patterns = [pieces, pieces.map(decoded)].filter((one) => one.some(hasText)).map(patternOf);
    return !sent.values().some((one) => patterns.some((pattern) => pattern.test(one)));
  });
};

const ownPart = new RegExp(
  `^(?:format|version|(?:cases\\.)?\\d+\\.(?:id|tool|(?:then\\.\\d+\\.)?(?:tool|expect\\.(?:error|write))|binding\\.generation|coverage\\.\\d+\\.(?:operation|scope|order|generation)|exchanges\\.\\d+\\.(?:request\\.(?:method|body\\.kind|body\\.fields\\.\\d+\\.name)|(?:reply|repeat)\\.status|failed|(?:page|press)\\.number)))$`,
  "u",
);

export const isOwnPart = ({ at }: Constant) => ownPart.test(at);

const edged = (text: string) => new RegExp(`(?<![\\p{L}\\p{N}])${RegExp.escape(text)}(?![\\p{L}\\p{N}])`, "gu");

export const unprovenValues = (cases: ReadonlyArray<Constant>, known: ReadonlyArray<string>): ReadonlyArray<Constant> => {
  const pieces = [...new Set(known.flatMap((text) => [text, ...text.split("/").flatMap((part) => part.split(slot))]))].filter(hasText).toSorted((left, right) => right.length - left.length).map((piece) => ({ piece, whole: edged(piece) }));
  return cases.filter((one) => !isOwnPart(one) && hasText(pieces.reduce((rest, { piece, whole }) => (rest.includes(piece) ? rest.replaceAll(whole, " ") : rest), decoded(one.text))));
};

const isShownBy = (template: string, recorded: string) => (slot.test(template) ? patternOf(template.split(slot)).test(recorded) : template === recorded);

export const shownAtTheirPlace = (recipe: RecipeDocument, recordings: ReadonlyArray<TaskRecording>): ReadonlySet<string> => {
  const opened = ({ captures }: TaskRecording) => captures.flatMap(({ action }): ReadonlyArray<RecordedHop> => (action.kind === "navigate" ? [{ method: "GET", address: action.address, status: null, headers: {}, sent: { state: "absent" }, received: { state: "absent" } }] : []));
  const requests = recordings.flatMap((recording) => [...opened(recording), ...recording.captures.flatMap(hopsOf)]).map((hop) => ({ method: hop.method, origin: originOf(hop.address), segments: segmentsOf(hop.address), sent: new Map(placesOf(hop).map(({ place, value }) => [keyOf(place), textOf(value)])) }));
  const shownIn = (method: string, origin: Json | undefined, path: Json | undefined, fixed: ReadonlyArray<Fixed>) => {
    const template = String(path).split("/").slice(1).map(decoded);
    const same = requests.filter((request) => request.method === method && request.origin === origin && request.segments.length === template.length && template.every((segment, index) => isShownBy(segment, request.segments[index] ?? "")));
    return fixed.flatMap(({ at, sent }) => (sent.some((one) => same.some((request) => isShownBy(one.template, request.sent.get(keyOf(one.place)) ?? ""))) ? [at] : []));
  };
  return new Set(
    entriesOf(recipe).flatMap(({ at, entry: { method = "GET", origin, path, request, proof } }) => [
      ...shownIn(String(method), origin, path, requestOf(`${at}.request`, request)),
      ...(isObject(proof) ? shownIn("GET", origin, proof["path"], requestOf(`${at}.proof`, proof)) : []),
    ]),
  );
};
