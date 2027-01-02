import { parsing } from "@ownmcp.dev/core/json-text";
import { makeBeat, type Steps } from "@ownmcp.dev/core/paced";

const pieces = [/(\.enqueue\(\s*)("[^"\\]*(?:\\[\s\S][^"\\]*)*")/gu, /(__next_f\.push\(\s*\[\s*1\s*,\s*)("[^"\\]*(?:\\[\s\S][^"\\]*)*")/gu];

const textsIn = function* (text: string, piece: RegExp): Steps<ReadonlyArray<string> | undefined> {
  const isDue = makeBeat(64);
  const texts: Array<string> = [];
  for (const [, , literal = ""] of text.matchAll(piece)) {
    if (isDue()) yield;
    const part = yield* parsing(literal);
    if (typeof part !== "string") return undefined;
    texts.push(part);
  }
  return texts;
};

export const rejoined = function* (text: string): Steps<string> {
  let copy = text;
  for (const piece of pieces) {
    const texts = yield* textsIn(copy, piece);
    yield;
    if (texts === undefined || texts.length < 2) continue;
    const whole = JSON.stringify(texts.join("")).replaceAll("<", "\\u003c");
    let index = 0;
    copy = copy.replace(piece, (_, opening: string) => `${opening}${(index += 1) === 1 ? whole : '""'}`);
  }
  return copy;
};
