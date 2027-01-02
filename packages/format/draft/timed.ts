import type { Draft } from "./draft.ts";
import { hopsOf, type RecordedAction, type RecordedCapture, type RecordedState, type StateKind, type TaskRecording } from "./recorded.ts";

export type TimelineEntry = { readonly at: number; readonly until?: number } & ({ readonly step: RecordedAction["kind"] } | { readonly state: StateKind; readonly reason?: string });

const endOf = (capture: RecordedCapture & { readonly at: number }) => Math.max(capture.at, ...hopsOf(capture).flatMap((hop) => hop.until ?? hop.at ?? []));

const isTimed = (capture: RecordedCapture): capture is RecordedCapture & { readonly at: number } => capture.at !== undefined;

export const timelineOf = ({ captures, states = [] }: TaskRecording): ReadonlyArray<TimelineEntry> =>
  [
    ...captures.filter(isTimed).map((capture): TimelineEntry => ({ at: capture.at, until: endOf(capture), step: capture.action.kind })),
    ...states.map(({ kind, ...state }): TimelineEntry => ({ ...state, state: kind })),
  ].toSorted((left, right) => left.at - right.at);

const words: Readonly<Record<StateKind, string>> = {
  offline: "The internet was gone",
  asleep: "The computer slept",
  loading: "The page was loading",
  waiting: "The assistant waited",
  person: "It was the person's turn",
  rateLimited: "The website asked for a wait",
  gone: "The tab was gone",
};

const seconds = (time: number) => `${Math.round(time / 1000)} s`;

const slower = { factor: 3, by: 2_000 };

interface Spell {
  readonly recording: string;
  readonly from: number;
  readonly until: number;
  readonly answer: number;
}

const length = ({ from, until }: Pick<Spell, "from" | "until">) => until - from;

const reasonsOf = (spell: Spell, states: ReadonlyArray<RecordedState>) => {
  const shares = states.flatMap(({ kind, at, until = spell.until }) => {
    const shared = length({ from: Math.max(at, spell.from), until: Math.min(until, spell.until) });
    return shared > 0 ? [`${words[kind]} for ${seconds(shared)} of it.`] : [];
  });
  const found = spell.answer < slower.by ? shares : [...shares, `The website took ${seconds(spell.answer)} to answer.`];
  return found.length === 0 ? "Nothing in the recording explains it." : found.join(" ");
};

export const unevenIn = ({ operations }: Draft, recordings: ReadonlyArray<TaskRecording>): ReadonlyArray<string> =>
  [...operations].flatMap(([name, { request }]) => {
    const spells = request.occurrences.flatMap(({ recording, hop }): ReadonlyArray<Spell> => {
      const from = recordings.find(({ id }) => id === recording)?.captures.find(({ requests }) => requests.includes(hop))?.at;
      const until = hop.until ?? hop.at;
      return from === undefined || until === undefined || hop.status === null ? [] : [{ recording, from, until, answer: until - (hop.at ?? until) }];
    });
    const [quickest, ...others] = spells.toSorted((left, right) => length(left) - length(right));
    return others.flatMap((spell) =>
      quickest === undefined || length(spell) < length(quickest) * slower.factor || length(spell) - length(quickest) < slower.by
        ? []
        : [`${name} took ${seconds(length(quickest))} in ${quickest.recording} and ${seconds(length(spell))} in ${spell.recording}. ${reasonsOf(spell, recordings.find(({ id }) => id === spell.recording)?.states ?? [])}`],
    );
  });
