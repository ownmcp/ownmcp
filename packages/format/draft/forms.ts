import { decoded } from "./places.ts";

export const shortest = 4;
const runLength = 4;

const invisible = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]+/gu;

export const invisibleIn = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(invisible)].flatMap(({ 0: run, index }) => {
    const [first = "", ...more] = run;
    const isInEmoji = /[\p{Extended_Pictographic}\p{Emoji_Modifier}]$/u.test(text.slice(0, index)) && /^[\u200D\uFE0F]+$/u.test(run);
    return isInEmoji ? [] : [`U+${first.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}${more.length === 0 ? "" : ` and ${more.length} more`} at ${index + 1}`];
  });

export const hasText = (text: string) => /[\p{L}\p{N}\p{So}]/u.test(text) || invisibleIn(text).length > 0;

export const evened = (text: string) => (/[^\t\n\r\x20-\x7E]/u.test(text) ? text.normalize("NFKC").replaceAll(invisible, "").replaceAll(/[\p{Pd}\u2212]/gu, "-").replaceAll(/[\u2018\u2019\u201B\u02BC]/gu, "'") : text);

export const withoutPercents = (text: string) => text.replaceAll(/(?:%[\da-f]{2})+/giu, decoded);

const plain = (text: string) => withoutPercents(withoutPercents(text.replaceAll("+", " ")));

const withoutGaps = (text: string) => text.replaceAll(/(?<=\p{N})[ ()./\p{Pd}]+(?=\p{N})/gu, "");

export const spellingsOf = (text: string): ReadonlyArray<string> => [...new Set([text, plain(text)].map((one) => evened(one).toLowerCase().replaceAll(/\s+/gu, " ").trim()))];

export const withJoinedNumbers = (spellings: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(spellings.flatMap((one) => [one, withoutGaps(one)]))];

export const readingsOf = (text: string) => withJoinedNumbers(spellingsOf(text));

const date = /(?<!\p{N})(?:(?:19|20)\d\d([-/.])(?:0?[1-9]|1[0-2])\1(?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])([-/.])(?:0?[1-9]|[12]\d|3[01])\2(?:19|20)\d\d)(?!\p{N})/gu;

const longRun = 7;

export const numbersIn = (text: string): ReadonlyArray<string> => (text.match(/(?<![\p{L}\p{N}])\+?\(?\p{N}(?:[ ()./\p{Pd}]*\p{N})*/gu) ?? []).filter((number) => withoutGaps(number).length >= longRun && (number.match(/\p{N}/gu) ?? []).length >= longRun);

export const isPhone = (number: string) => /^(?:\+|\(?0(?!\.| 0 ))/u.test(number);

export const withoutDates = (text: string) => text.replaceAll(date, " ");

export const hasLongRun = (text: string) => /(?<![\p{L}\p{N}])\p{N}{7,}(?![\p{L}\p{N}])/u.test(text);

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
