import { letterPairs } from "./letter-pairs.ts";

const shortest = 16;

const usual = 5.1;

const enough = 4096;

const lettersPerTurn = 3;

const shortestInParts = 14;

const charactersPerTurn = 4;

const at = (letter: string) => letter.toLowerCase().charCodeAt(0) - 97;

const turnsIn = (run: string) => run.match(/[A-Z]?[a-z]+|[A-Z]+|\d+/gu)?.length ?? 0;

const usualIn = (runs: ReadonlyArray<string>) => {
  let [sum, pairs] = [0, 0];
  for (const run of runs) {
    for (let index = 1; index < run.length && pairs < enough; index += 1) {
      const [first = "", second = ""] = [run[index - 1], run[index]];
      if (/[a-z]/u.test(first) && /[A-Z]/u.test(second)) continue;
      sum += Number(letterPairs[at(first)]?.[at(second)] ?? 0);
      pairs += 1;
    }
  }
  return pairs === 0 ? 0 : sum / pairs;
};

export const isScattered = (run: string): boolean => run.length >= shortest && /^[A-Za-z]+$/u.test(run) && (run.length < lettersPerTurn * turnsIn(run) || usualIn([run]) < usual);

const isGrouped = (parts: ReadonlyArray<string>) => parts.join("").length >= shortest && parts.every((part) => /^[A-Za-z]+$/u.test(part) && part.length === parts[0]?.length) && usualIn(parts) < usual;

const turnsOften = (word: string, parts: ReadonlyArray<string>) => word.length >= shortestInParts && /[a-z]/u.test(word) && /[A-Z]/u.test(word) && parts.join("").length < charactersPerTurn * (turnsIn(word) - parts.length + 1);

export const isTangled = (word: string): boolean => {
  const parts = word.split(/[-_]+/u);
  return parts.length > 1 && (isGrouped(parts) || turnsOften(word, parts));
};
