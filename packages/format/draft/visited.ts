import { Result } from "effect";
import type { PageOperation, PagePaging } from "../page.ts";
import type { JsonObject } from "../values.ts";
import { visitAddress } from "../visit.ts";
import { draftedOperation, inputAt, openIn } from "./draft.ts";
import { countIn, isPageName, type Occurrence, type OutlinedRequest, type OutlinedValue, outlineOf } from "./outline.ts";
import { originOf, queryOf, segmentsOf } from "./places.ts";
import type { TaskRecording } from "./recorded.ts";

export interface Visit {
  readonly recording: string;
  readonly address: string;
  readonly input: JsonObject;
  readonly ordinal: number;
}

export interface VisitedPage {
  readonly id: string;
  readonly address: Pick<PageOperation, "origin" | "path" | "input" | "request" | "paging">;
  readonly visits: ReadonlyArray<Visit>;
  readonly open: ReadonlyArray<string>;
}

interface Numbered {
  readonly value: OutlinedValue;
  readonly first: 0 | 1;
  readonly step: number;
}

const opened = ({ captures, ...recording }: TaskRecording): TaskRecording => ({
  ...recording,
  captures: captures.flatMap(({ action }) => (action.kind === "navigate" ? [{ action, requests: [{ method: "GET", address: action.address, status: null, headers: {}, sent: { state: "absent" }, received: { state: "absent" } }] }] : [])),
});

const at = ({ seen }: OutlinedValue, { id }: Occurrence) => seen.find(({ occurrence }) => occurrence === id)?.value;

const numberedIn = ({ occurrences, values }: OutlinedRequest): Numbered | undefined => {
  const turns = occurrences.flatMap((to, index) => {
    const from = occurrences[index - 1];
    return from === undefined || from.recording !== to.recording ? [] : [values.filter((value) => at(value, from) !== at(value, to))];
  });
  const [turned] = turns.find((changed) => changed.length === 1) ?? [];
  if (turned === undefined || turned.place.in !== "query") return undefined;
  const numbers = turned.seen.map(({ value }) => countIn(value));
  const counts = numbers.flatMap((count) => count ?? []).toSorted((left, right) => left - right);
  const [lowest] = counts;
  if (lowest === undefined || counts.length < numbers.length) return undefined;
  const isFirstShown = turned.seen.length === occurrences.length;
  const isPage = isPageName(turned.place);
  const first = isFirstShown ? lowest : isPage ? lowest - 1 : 0;
  if (first !== 0 && first !== 1) return undefined;
  const step = counts.find((count) => count > first);
  if (step === undefined || (!isPage && step - first === 1) || counts.some((count) => (count - first) % (step - first) !== 0)) return undefined;
  return { value: turned, first, step: step - first };
};

const partsOf = (address: string) => JSON.stringify([originOf(address), segmentsOf(address), queryOf(address)]);

const otherwiseBuilt = (address: VisitedPage["address"], visits: ReadonlyArray<Visit>): ReadonlyArray<string> => {
  const shown = new Set(visits.map((visit) => partsOf(visit.address)));
  return visits.flatMap(({ recording, address: opened, input, ordinal }) => {
    const built = visitAddress(address, address.origin, input, ordinal);
    if (Result.isFailure(built)) return [`The recipe cannot build the address ${opened} of the recording ${recording}.`];
    return shown.has(partsOf(built.success)) ? [] : [`The recording ${recording} opened ${opened}. The recipe opens ${built.success} for it, which no recording shows.`];
  });
};

export const visitedPages = (recordings: ReadonlyArray<TaskRecording>): ReadonlyArray<VisitedPage> =>
  outlineOf(recordings.map(opened)).map((request) => {
    const numbered = numberedIn(request);
    const place = numbered?.value.place;
    const rest = { ...request, values: request.values.filter((value) => value !== numbered?.value), paging: numbered === undefined || place === undefined ? undefined : { kind: "pageNumber" as const, place, first: numbered.first, omitFirst: false } };
    const drafted = draftedOperation(rest, { request: request.id, set: { projection: "#", class: "read", route: "api" } });
    const { origin, path, input, request: sent, paging } = drafted.operation;
    const turning: PagePaging | undefined = numbered === undefined || paging?.kind !== "pageNumber" ? undefined : { kind: "pageNumber", page: paging.page, first: numbered.first, ...(numbered.step === 1 ? {} : { step: numbered.step }) };
    const ordinalAt = (occurrence: Occurrence) => (numbered === undefined ? 1 : ((countIn(at(numbered.value, occurrence)) ?? numbered.first) - numbered.first) / numbered.step + 1);
    const address = { origin, path, input, ...(sent === undefined ? {} : { request: sent }), ...(turning === undefined ? {} : { paging: turning }) } as VisitedPage["address"];
    const visits = request.occurrences.map((occurrence) => ({ recording: occurrence.recording, address: occurrence.hop.address, input: inputAt(drafted, occurrence.id, (text) => text), ordinal: ordinalAt(occurrence) }));
    return { id: request.id, address, visits, open: [...openIn(request.id, drafted), ...otherwiseBuilt(address, visits)] };
  });
