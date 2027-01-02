import { readmeFile } from "../directory.ts";
import type { RecipeDocument } from "../document.ts";
import type { Json } from "../source.ts";
import { contains, evened, hasLongRun, hasText, invisibleIn, isPhone, numbersIn, readingsOf, runsIn, shortest, spellingsOf, withJoinedNumbers, withoutDates, withoutPercents, wordsIn } from "./forms.ts";
import { foundIn } from "./found.ts";
import { isOwnPart, shownAtTheirPlace, unprovenConstants, unprovenValues } from "./proven.ts";
import { type HeldText, missesText, type TaskRecording } from "./recorded.ts";
import { unescapedIn } from "./texts.ts";
import { iconWritten, readmeWritten, type TextKind, type Written, writtenIn } from "./written.ts";

export interface PublicFolder {
  readonly recipe: RecipeDocument;
  readonly icon: string;
  readonly cases: Json;
  readonly others: Readonly<Record<string, string>>;
  readonly standIns: ReadonlyArray<string>;
}

export type RandomIn = (text: string) => ReadonlyArray<string>;

export interface Exposed {
  readonly file: Written["file"];
  readonly at: string;
  readonly value: string;
}

export interface PublicText {
  readonly kind: TextKind;
  readonly text: string;
}

export interface FolderText extends PublicText {
  readonly places: ReadonlyArray<Omit<Exposed, "value">>;
  readonly marks: ReadonlyArray<string>;
}

export interface FolderNumber extends FolderText {
  readonly question: typeof numberQuestion;
}

export const numberQuestion = "Is this a number of the website or of a person?";

export interface Uncompared {
  readonly recording: string;
  readonly request: number | null;
  readonly part: "sent" | "received" | "messages";
  readonly address: string | null;
  readonly state: HeldText["state"];
}

export interface Accepted {
  readonly texts?: ReadonlyArray<PublicText>;
  readonly numbers?: ReadonlyArray<PublicText>;
  readonly places?: ReadonlyArray<Exposed>;
  readonly gaps?: ReadonlyArray<Uncompared>;
}

export interface FolderCheck {
  readonly isClear: boolean;
  readonly texts: ReadonlyArray<FolderText>;
  readonly numbers: ReadonlyArray<FolderNumber>;
  readonly unknownFiles: ReadonlyArray<string>;
  readonly blocked: ReadonlyArray<Exposed>;
  readonly unproven: ReadonlyArray<Exposed>;
  readonly uncompared: ReadonlyArray<Uncompared>;
  readonly final: ReadonlyArray<Exposed>;
  readonly acceptedTexts: ReadonlyArray<FolderText>;
  readonly accepted: ReadonlyArray<Exposed>;
  readonly acceptedGaps: ReadonlyArray<Uncompared>;
}

const spelledIn = (text: string) => [...new Set([text, unescapedIn(text), unescapedIn(text.replaceAll(/<[^>]*>/gu, " "))].flatMap(spellingsOf))];

const shownIn = (text: string) => withJoinedNumbers(spelledIn(text));

const gapKey = ({ recording, request, part, address, state }: Uncompared) => JSON.stringify([recording, request, part, address, state]);

const gapsIn = (recordings: ReadonlyArray<TaskRecording>): ReadonlyArray<Uncompared> => {
  const gaps = recordings.flatMap(({ id, captures }) => {
    const hasMessages = captures.some(({ messages }) => messages !== undefined);
    const ofRequests = captures
      .flatMap(({ requests }) => requests)
      .flatMap((one, request): ReadonlyArray<Uncompared> => {
        if (one.kind === "WebSocket") return hasMessages ? [] : [{ recording: id, request, part: "messages", address: one.address, state: "unavailable" }];
        return (["sent", "received"] as const).flatMap((part) => (missesText(one[part]) ? [{ recording: id, request, part, address: one.address, state: one[part].state }] : []));
      });
    const ofMessages = captures
      .flatMap(({ messages }) => messages ?? [])
      .flatMap(({ sent, received }) => [sent, received].flatMap((body): ReadonlyArray<Uncompared> => (body !== undefined && missesText(body) ? [{ recording: id, request: null, part: "messages", address: null, state: body.state }] : [])));
    return [...ofRequests, ...ofMessages];
  });
  return [...new Map(gaps.map((gap) => [gapKey(gap), gap])).values()];
};

const ownName = /^(?:id|name)$/u;

const requestPart = /^(?:auth|(?:operations|pages|presses)\.[^.]+\.(?:path|origin|method|projection|subject|paging|landing|request\.(?:query|headers|body|slots\.[^.]+\.(?:otherwise|map))|page|steps|proof|outcomes|condition|evidence|rows))(?:\.|$)/u;

const isOrdinary = (text: string, value: string) => /^\p{Ll}+(?: \p{Ll}+){0,2}$/u.test(value) && (contains(text, value) || (!value.includes(" ") && new RegExp(`(?:^|[.!?]\\s+)${value}(?!\\p{L})`, "iu").test(text)));

const holdsMail = (spelling: string) => /[^\s@]@[^\s@]+\.\p{L}/u.test(spelling);

const holdsMailOrPhone = (text: string) => spelledIn(text).map(withoutDates).some((one) => holdsMail(one) || numbersIn(one).some(isPhone));

const holdsLongNumber = (text: string) => spelledIn(text).map(withoutDates).some(hasLongRun);

const hasManyDigits = (text: string) => spelledIn(text).map(withoutDates).some((one) => /\p{N}{7,}/u.test(one));

const isPersonal = (value: string, written: ReadonlyArray<string>) => holdsMailOrPhone(value) || ((hasManyDigits(value) || numbersIn(value).length > 0) && written.some((text) => hasManyDigits(text) || holdsMailOrPhone(text)));

const longNumber = "long number";

const placeKey = ({ file, at, value }: Exposed) => JSON.stringify([file, at, value]);

const textKey = ({ kind, text }: PublicText) => JSON.stringify([kind, text]);

const kinds: ReadonlyArray<TextKind> = ["text", "constant", "key"];

const turnOf = ({ kind, places, marks }: FolderText) => {
  if (marks.length > 0) return 0;
  return places.every(({ file }) => file === "cases.json") ? kinds.length + 1 : kinds.indexOf(kind) + 1;
};

export const folderCheck = ({ recipe, icon, cases, others, standIns }: PublicFolder, recordings: ReadonlyArray<TaskRecording>, randomIn: RandomIn, accepted: Accepted = {}): FolderCheck => {
  const written = writtenIn(recipe, cases).filter(({ text }) => hasText(text));
  const isCaseValue = (one: Written) => one.file === "cases.json" && !one.isKey && !isOwnPart(one);
  const values = written.filter(isCaseValue);
  const { whole, pieces } = iconWritten(icon);
  const { [readmeFile]: readme = "", ...unknown } = others;
  const free = [...written.filter((one) => !one.isOurs && !isCaseValue(one)), ...[...pieces, ...readmeWritten(readme)].filter(({ text }) => hasText(text))];
  const readings = new Map([...new Set([...free, ...values, whole].map(({ text }) => text))].map((text) => [text, shownIn(text)]));
  const readingsIn = (text: string) => readings.get(text) ?? [];
  const ofCases = values.flatMap(({ text }) => readingsIn(text).filter((reading) => reading.length >= shortest));
  const found = foundIn(recordings, { readings: [...new Set([...readings.values()].flat())], ofCases });
  const longest = (values: ReadonlyArray<string>) => values.filter((value) => !values.some((other) => other !== value && withJoinedNumbers([other]).some((one) => contains(one, value))));
  const markedIn = (text: string) => {
    const read = readingsIn(text);
    const original = [text, unescapedIn(text), withoutPercents(text)].map(evened);
    const held = longest(found.values.filter((value) => read.some((reading) => contains(reading, value))));
    const names = found.names.filter((name) => original.some((one) => contains(one, name) || contains(one, name.toUpperCase())) && !held.some((value) => contains(value, name.toLowerCase())));
    const runs = [...new Set(read.flatMap((reading) => runsIn(wordsIn(reading))))].filter((run) => found.runs.has(run) && !held.some((value) => wordsIn(value).join(" ").includes(run)));
    return { held, others: [...names, ...runs] };
  };
  const marked = new Map([...readings.keys()].map((text) => [text, markedIn(text)]));
  const marksOf = (text: string) => marked.get(text) ?? { held: [], others: [] };
  const ofRecipe = written.filter(({ file, kind }) => file === "recipe.json" && kind !== "text").map(({ text }) => text);
  const fixed = ofRecipe.flatMap(readingsOf);
  const isFixed = (value: string) => fixed.some((one) => contains(one, value.toLowerCase()));
  const blocked = [...free.filter(({ file }) => file !== "icon.svg"), whole, ...values].flatMap((one): ReadonlyArray<Exposed> => {
    const { file, at, text, isKey } = one;
    const { held, others } = marksOf(text);
    const those = () => {
      if (isCaseValue(one)) return longest([...new Set([...held, ...readingsIn(text).filter((reading) => found.insides.has(reading)), ...others])]).filter((value) => !isFixed(value));
      if (file === "recipe.json" && !isKey && (ownName.test(at) || requestPart.test(at))) return [];
      return held.filter((value) => !isOrdinary(text, value) && !(file === "cases.json" && isFixed(value)));
    };
    return [...new Set(those())].map((value) => ({ file, at, value }));
  });
  const unproven = [
    ...unprovenConstants(recipe, recordings).map(({ at, text }): Exposed => ({ file: "recipe.json", at, value: text })),
    ...unprovenValues(values, [...ofRecipe, ...standIns]).map(({ at, text }): Exposed => ({ file: "cases.json", at, value: text })),
  ];
  const texts = [...Map.groupBy(free, textKey).values()]
    .flatMap(([first, ...more]): ReadonlyArray<FolderText> => {
      if (first === undefined) return [];
      const { held, others } = marksOf(first.text);
      const marks = [...new Set([...(holdsLongNumber(first.text) ? [longNumber] : []), ...held, ...others, ...randomIn(first.text), ...numbersIn(withoutDates(evened(first.text))), ...invisibleIn(first.text)])];
      return [{ kind: first.kind, text: first.text, places: [first, ...more].map(({ file, at }) => ({ file, at })), marks }];
    })
    .toSorted((left, right) => turnOf(left) - turnOf(right) || left.text.localeCompare(right.text, "en"));
  const textsAt = Map.groupBy([...free, ...values, whole], ({ file, at }) => `${file} ${at}`);
  const isFinal = ({ file, at, value }: Exposed) => {
    const low = value.toLowerCase();
    const here = (textsAt.get(`${file} ${at}`) ?? []).map(({ text }) => text);
    const runs = here.flatMap(randomIn).map((run) => run.toLowerCase());
    return isPersonal(value, here) || runs.some((run) => contains(low, run) || contains(run, low));
  };
  const final = new Set([...blocked, ...unproven].filter(isFinal));
  const shown = shownAtTheirPlace(recipe, recordings);
  const isOfWebsite = ({ kind, places }: FolderText) => kind === "constant" && places.every(({ file, at }) => file === "recipe.json" && shown.has(at));
  const finalTexts = new Set(texts.filter((one) => holdsMailOrPhone(one.text) || (holdsLongNumber(one.text) && !isOfWebsite(one))));
  const isNumber = (one: FolderText) => holdsLongNumber(one.text) && !finalTexts.has(one);
  const places = new Set(accepted.places?.map(placeKey));
  const read = new Set(accepted.texts?.map(textKey));
  const isTaken = (one: Exposed) => places.has(placeKey(one)) && !final.has(one);
  const readNumbers = new Set(accepted.numbers?.map(textKey));
  const isRead = (one: FolderText) => (isNumber(one) ? readNumbers : read).has(textKey(one)) && !finalTexts.has(one);
  const gaps = gapsIn(recordings);
  const acceptedGaps = new Set(accepted.gaps?.map(gapKey));
  const open = {
    texts: texts.filter((one) => !isRead(one) && !isNumber(one)),
    numbers: texts.filter((one) => !isRead(one) && isNumber(one)).map((one): FolderNumber => ({ ...one, question: numberQuestion })),
    unknownFiles: Object.keys(unknown),
    blocked: blocked.filter((one) => !isTaken(one)),
    unproven: unproven.filter((one) => !isTaken(one)),
    uncompared: gaps.filter((gap) => !acceptedGaps.has(gapKey(gap))),
  };
  return {
    isClear: Object.values(open).every((entries) => entries.length === 0),
    ...open,
    final: [...final, ...[...finalTexts].flatMap(({ text, places: those }) => those.map((place): Exposed => ({ ...place, value: text })))],
    acceptedTexts: texts.filter(isRead),
    accepted: [...blocked, ...unproven].filter(isTaken),
    acceptedGaps: gaps.filter((gap) => acceptedGaps.has(gapKey(gap))),
  };
};
