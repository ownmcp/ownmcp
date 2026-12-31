import { letterPairs } from "./letter-pairs.ts";

const shortest = 16;

const usual = 5.1;

const lettersPerTurn = 3;

const shortestInParts = 14;

const charactersPerTurn = 4;

const at = (letter: string) => letter.toLowerCase().charCodeAt(0) - 97;

const turnsIn = (run: string) => run.match(/[A-Z]?[a-z]+|[A-Z]+|\d+/gu)?.length ?? 0;

const usualIn = (run: string) => {
  let [sum, pairs] = [0, 0];
  for (let index = 1; index < run.length; index += 1) {
    const [first = "", second = ""] = [run[index - 1], run[index]];
    if (/[a-z]/u.test(first) && /[A-Z]/u.test(second)) continue;
    sum += Number(letterPairs[at(first)]?.[at(second)] ?? 0);
    pairs += 1;
  }
  return pairs === 0 ? 0 : sum / pairs;
};

export const isScattered = (run: string): boolean => run.length >= shortest && /^[A-Za-z]+$/u.test(run) && (run.length < lettersPerTurn * turnsIn(run) || usualIn(run) < usual);

export const isTangled = (word: string): boolean => {
  const parts = word.split(/[-_]+/u);
  const turnsInParts = turnsIn(word) - parts.length + 1;
  return parts.length > 1 && word.length >= shortestInParts && /[a-z]/u.test(word) && /[A-Z]/u.test(word) && parts.join("").length < charactersPerTurn * turnsInParts;
};
