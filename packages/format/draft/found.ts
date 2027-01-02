import { evened, type Piece, piecesIn, readingsOf, runsIn, shortest, standsAt, wordsIn } from "./forms.ts";
import { type TaskRecording, withoutMarks } from "./recorded.ts";
import { recordedHosts, recordedTexts } from "./texts.ts";

export interface FolderTexts {
  readonly readings: ReadonlyArray<string>;
  readonly ofCases: ReadonlyArray<string>;
}

export interface Found {
  readonly values: ReadonlyArray<string>;
  readonly names: ReadonlyArray<string>;
  readonly runs: ReadonlySet<string>;
  readonly insides: ReadonlySet<string>;
}

const word = String.raw`\p{Lu}[\p{L}'-]+`;
const initial = String.raw`\p{Lu}\.?`;
const small = "(?:von|vom|van|zu|zum|zur|den|der|de|del|della|di|da|das|dos|du|la|le|ten|ter|bin|ibn|al|el|y|e)";
const pair = new RegExp(String.raw`(?<![\p{L}\p{N}])(?=((?:${word}|${initial})\s+(?:(?:${small}|${initial})\s+){0,3}${word}))`, "gu");
const turned = new RegExp(String.raw`(?<![\p{L}\p{N}])(${word}),\s*(?=(${word}))`, "gu");

const namesIn = (text: string) => [...[...text.matchAll(pair)].flatMap(([, name]) => name ?? []), ...[...text.matchAll(turned)].map(([, last, first]) => `${first} ${last}`)];

const partsOf = (name: string) => name.split(/\s+/u).filter((part) => /^\p{Lu}[^.]/u.test(part));

const isShortName = (text: string) => text.length > 1 && text.length < shortest && /^(?:\p{Lu}\p{Ll}+|\p{Lo}+)$/u.test(text);

const numbersAndMails = (text: string) => text.match(/(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+|(?<![\p{L}\p{N}])\p{N}{5,}(?![\p{L}\p{N}])/gu) ?? [];

const mixedIds = (text: string) => (text.match(/[\p{L}\p{N}_-]{6,}/gu) ?? []).filter((id) => /\p{N}/u.test(id) && /\p{L}/u.test(id));

const remembered = 100_000;

interface Wanted {
  readonly text: string;
  readonly offset: number;
}

const wantedAt = (texts: ReadonlyArray<string>) => {
  const all = [...new Set(texts)].map((text) => ({ text, pieces: piecesIn(text) }));
  const uses = new Map<string, number>();
  for (const { pieces } of all) for (const { text } of pieces) uses.set(text, (uses.get(text) ?? 0) + 1);
  const rarest = (pieces: ReadonlyArray<Piece>) => pieces.toSorted((left, right) => (uses.get(left.text) ?? 0) - (uses.get(right.text) ?? 0) || right.text.length - left.text.length)[0];
  const wanted = new Map<string, ReadonlyArray<Wanted>>();
  for (const { text, pieces } of all) {
    const piece = rarest(pieces);
    if (piece !== undefined) wanted.set(piece.text, [...(wanted.get(piece.text) ?? []), { text, offset: piece.at }]);
  }
  return wanted;
};

export const foundIn = (recordings: ReadonlyArray<TaskRecording>, folder: FolderTexts): Found => {
  const everything = folder.readings.join("\n");
  const pieces = new Set(piecesIn(everything).map(({ text }) => text));
  const publicRuns = new Set(folder.readings.flatMap((reading) => runsIn(wordsIn(reading))));
  const runWords = new Set([...publicRuns].flatMap((run) => run.split(" ")));
  const wanted = wantedAt(folder.ofCases);
  const [values, names, runs, insides, seen] = [new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>()];
  const isHere = (text: string, parts = piecesIn(text)) => parts.every((piece) => pieces.has(piece.text)) && everything.includes(text);
  const keep = (value: string, parts?: ReadonlyArray<Piece>) => {
    if (value.length >= shortest && isHere(value, parts)) values.add(value);
  };
  const keepName = (name: string) => {
    if (isHere(name.toLowerCase())) names.add(name);
  };
  const read = (reading: string) => {
    const parts = piecesIn(reading);
    keep(reading, parts);
    if (reading.startsWith("@")) keep(reading.slice(1), parts);
    numbersAndMails(reading).forEach((value) => keep(value));
    runsIn(wordsIn(reading), (one) => runWords.has(one)).forEach((run) => publicRuns.has(run) && runs.add(run));
    for (const { text: piece, at } of parts) {
      const open = wanted.get(piece);
      if (open === undefined) continue;
      const held = open.filter(({ text, offset }) => standsAt(reading, text, at - offset));
      if (held.length === 0) continue;
      held.forEach(({ text }) => insides.add(text));
      const left = open.filter((one) => !held.includes(one));
      if (left.length === 0) wanted.delete(piece);
      else wanted.set(piece, left);
    }
  };
  for (const text of recordedTexts(recordings)) {
    if (seen.has(text)) continue;
    if (seen.size >= remembered) seen.clear();
    seen.add(text);
    for (const part of withoutMarks(text).map(evened)) {
      readingsOf(part).forEach(read);
      for (const name of namesIn(part)) {
        readingsOf(name).forEach((reading) => keep(reading));
        partsOf(name).forEach(keepName);
      }
      if (isShortName(part)) keepName(part);
      mixedIds(part).forEach(keepName);
    }
  }
  recordedHosts(recordings).forEach(keepName);
  return { values: [...values], names: [...names], runs, insides };
};
