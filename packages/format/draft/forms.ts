import { decoded } from "./places.ts";

export const shortest = 4;
const runLength = 4;

export const evened = (text: string) => (/[^\0-\x7F]/u.test(text) ? text.normalize("NFKC").replaceAll(/\p{Cf}/gu, "").replaceAll(/[\p{Pd}\u2212]/gu, "-").replaceAll(/[\u2018\u2019\u201B\u02BC]/gu, "'") : text);

export const withoutPercents = (text: string) => text.replaceAll(/(?:%[\da-f]{2})+/giu, decoded);

const plain = (text: string) => withoutPercents(withoutPercents(text.replaceAll("+", " ")));

const withoutGaps = (text: string) => text.replaceAll(/(?<=\p{N})[ ()./\p{Pd}]+(?=\p{N})/gu, "");

export const readingsOf = (text: string): ReadonlyArray<string> =>
  [...new Set([...new Set([text, plain(text)])].map((one) => evened(one).toLowerCase().replaceAll(/\s+/gu, " ").trim()).flatMap((one) => [one, withoutGaps(one)]))];

const isEdge = (mark: string | undefined) => mark === undefined || !/[\p{L}\p{N}]/u.test(mark) || /\p{Lo}/u.test(mark);

export const standsAt = (text: string, part: string, at: number) => text.startsWith(part, at) && isEdge(text[at - 1]) && isEdge(text[at + part.length]);

export const contains = (text: string, part: string) => {
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) if (standsAt(text, part, at)) return true;
  return false;
};

export const wordsIn = (text: string): ReadonlyArray<string> => text.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== "");

export interface Piece {
  readonly text: string;
  readonly at: number;
}

export const piecesIn = (text: string): ReadonlyArray<Piece> =>
  [...text.matchAll(/\p{Lo}|(?:(?!\p{Lo})[\p{L}\p{N}])+/gu)].map(({ 0: piece, index }) => ({ text: piece, at: index }));

export const runsIn = (words: ReadonlyArray<string>, isWanted: (word: string) => boolean = () => true): ReadonlyArray<string> => {
  const runs: Array<string> = [];
  let length = 0;
  for (const [at, word] of words.entries()) {
    length = isWanted(word) ? length + 1 : 0;
    if (length >= runLength) runs.push(words.slice(at + 1 - runLength, at + 1).join(" "));
  }
  return runs;
};
