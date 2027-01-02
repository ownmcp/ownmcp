import type { RecipeDocument } from "../document.ts";
import type { Json } from "../source.ts";
import { isObject } from "../values.ts";
import { decoded, leavesOf, placesOf } from "./places.ts";
import { hopsOf, type TaskRecording } from "./recorded.ts";
import { addressTexts, textOf } from "./texts.ts";

export interface Constant {
  readonly at: string;
  readonly text: string;
}

const slot = /\{[A-Za-z]\w{0,63}\}/u;

const textsAt = (at: string, value: Json | undefined): ReadonlyArray<Constant> =>
  value === undefined
    ? []
    : leavesOf(value).flatMap((leaf) => {
        const text = textOf(leaf.value);
        return text === undefined ? [] : [{ at: [at, ...leaf.at].join("."), text }];
      });

const itemsOf = (value: Json | undefined) => (Array.isArray(value) ? (value as ReadonlyArray<Json>) : []);

const requestOf = (at: string, request: Json | undefined): ReadonlyArray<Constant> => {
  if (!isObject(request)) return [];
  const { query, headers, body, slots } = request;
  const [values, fields] = isObject(body) ? [body["value"], body["fields"]] : [];
  return [
    ...itemsOf(query).flatMap((entry, index) => (isObject(entry) ? [...textsAt(`${at}.query.${index}.value`, entry["value"]), ...textsAt(`${at}.query.${index}.tuple`, entry["tuple"])] : [])),
    ...textsAt(`${at}.headers`, headers),
    ...textsAt(`${at}.body.value`, values),
    ...textsAt(`${at}.body.fields`, fields),
    ...Object.entries(isObject(slots) ? slots : {}).flatMap(([name, slot]) => (isObject(slot) ? [...textsAt(`${at}.slots.${name}.otherwise`, slot["otherwise"]), ...textsAt(`${at}.slots.${name}.map`, slot["map"])] : [])),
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

export const constantsOf = (recipe: RecipeDocument): ReadonlyArray<Constant> => {
  const written = JSON.parse(JSON.stringify(recipe)) as Readonly<Record<string, Json>>;
  return ["operations", "pages", "presses"].flatMap((part) =>
    Object.entries(isObject(written[part]) ? written[part] : {}).flatMap(([name, entry]) => {
      if (!isObject(entry)) return [];
      const at = `${part}.${name}`;
      const { path, request, proof, page, needed } = entry;
      return [...pathOf(`${at}.path`, path), ...requestOf(`${at}.request`, request), ...pathsOfPage(`${at}.page`, page), ...pathsOf(`${at}.needed`, needed), ...(isObject(proof) ? [...pathOf(`${at}.proof.path`, proof["path"]), ...requestOf(`${at}.proof`, proof)] : [])];
    }),
  );
};

const hasText = (text: string) => /[\p{L}\p{N}]/u.test(text);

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
