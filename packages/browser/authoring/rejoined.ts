import { parsed } from "@ownmcp.dev/core/json-text";

const pieces = [/(\.enqueue\(\s*)("[^"\\]*(?:\\[\s\S][^"\\]*)*")/gu, /(__next_f\.push\(\s*\[\s*1\s*,\s*)("[^"\\]*(?:\\[\s\S][^"\\]*)*")/gu];

export const rejoined = (text: string): string =>
  pieces.reduce((copy, piece) => {
    const texts = [...copy.matchAll(piece)].map(([, , literal = ""]) => parsed(literal));
    if (texts.length < 2 || !texts.every((part) => typeof part === "string")) return copy;
    const whole = JSON.stringify(texts.join("")).replaceAll("<", "\\u003c");
    let index = 0;
    return copy.replace(piece, (_, opening: string) => `${opening}${(index += 1) === 1 ? whole : '""'}`);
  }, text);
