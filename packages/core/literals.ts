import { Effect } from "effect";
import { type Credential, memoryCustodian, spellings, unquoted } from "./redact.ts";

export interface OutgoingFile {
  readonly name: string;
  readonly text: string;
}

export interface KnownPlace {
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
}

export interface Compared {
  readonly places: ReadonlyArray<KnownPlace>;
  readonly compared: number;
  readonly tooShort: number;
}

const comparedFrom = 4;
const searchedFrom = 6;

const jsonToken = /"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*/gu;

const wordOf = (token: string): string => {
  if (!token.startsWith('"')) return token;
  try {
    return String(JSON.parse(token));
  } catch {
    return token;
  }
};

const positionIn = (text: string, offset: number) => {
  const before = text.slice(0, offset).split("\n");
  return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 };
};

const isJson = (name: string) => name.endsWith(".json");

const partsOf = (name: string) => name.split("/").flatMap((part) => [part, part.replace(/\.[^.]*$/u, "")]);

export const literalsIn = (files: ReadonlyArray<OutgoingFile>, known: ReadonlyArray<string>): Effect.Effect<Compared> =>
  Effect.gen(function* () {
    const values = [...new Set(known.map(unquoted))];
    const enough = values.filter(({ length }) => length >= comparedFrom);
    const searched = memoryCustodian("known", enough.filter(({ length }) => length >= searchedFrom).map((value): Credential => ({ value, identified: true })));
    const whole = new Set(enough.filter(({ length }) => length < searchedFrom).flatMap(spellings));
    const offsetsIn = (text: string, wholes: ReadonlyArray<number>) => Effect.map(Effect.orDie(searched.find(text)), (found) => [...new Set([...found.map(({ start }) => start), ...wholes])].toSorted((left, right) => left - right));
    const places = yield* Effect.forEach(files, ({ name, text }, index) =>
      Effect.gen(function* () {
        const isNamed = (yield* offsetsIn(name, [])).length > 0 || partsOf(name).some((part) => whole.has(part));
        const file = isNamed ? `file ${index + 1}` : name;
        const wholes = isJson(name) ? [...text.matchAll(jsonToken)].filter(({ 0: token }) => whole.has(wordOf(token))).map(({ index: start }) => start) : [];
        const found = yield* offsetsIn(text, wholes);
        return [...(isNamed ? [{ file }] : []), ...found.map((offset) => ({ file, ...positionIn(text, offset) }))];
      }),
    );
    return { places: places.flat(), compared: enough.length, tooShort: values.length - enough.length };
  });
