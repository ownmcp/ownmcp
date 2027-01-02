import { Result } from "effect";
import type { CompiledPage } from "./document.ts";
import type { Head, NotReadReason, PageOperation, PagePaging, PageRead, PageTask, SectionsTask } from "./page.ts";
import { filterOf, regionOf } from "./page-check.ts";
import { type BuildFailure, buildRequest } from "./request.ts";
import type { Json } from "./source.ts";
import { fieldOf } from "./address-check.ts";
import { type JsonObject, lookupValueOf, type QueryEntry, slotValueOf } from "./values.ts";

const own = <V>(record: { readonly [name: string]: V }, name: string): V | undefined => (Object.hasOwn(record, name) ? record[name] : undefined);

export const pageValueOf = ({ first, step = 1 }: Extract<PagePaging, { readonly kind: "pageNumber" }>, ordinal: number) => first + (ordinal - 1) * step;

export const linkAddress = (link: string, origin: string, input: JsonObject): Result.Result<string, BuildFailure> => Result.map(buildRequest({ method: "GET", path: link }, origin, (name) => own(input, name)), ({ url }) => url);

export const visitAddress = (
  { path, request, paging }: Pick<PageOperation, "path" | "request" | "paging">,
  origin: string,
  input: JsonObject,
  ordinal = 1,
  found?: JsonObject,
): Result.Result<string, BuildFailure> =>
  Result.map(
    buildRequest({ method: "GET", path, ...(request === undefined ? {} : { request }) }, origin, (name) => {
      const slot = own(request?.slots ?? {}, name);
      if (slot !== undefined) return slot.from === "lookup" ? lookupValueOf(slot, found) : slotValueOf(slot, input);
      return paging?.kind === "pageNumber" && paging.page === name ? pageValueOf(paging, ordinal) : undefined;
    }),
    ({ url }) => url,
  );

export const proofAddress = ({ request }: Pick<PageOperation, "request">, proof: { readonly path: string; readonly query?: ReadonlyArray<QueryEntry> }, origin: string, input: JsonObject) =>
  visitAddress({ path: proof.path, request: { slots: request?.slots ?? {}, query: proof.query ?? [] } }, origin, input);

export const hasNextPage = ({ page: { entries }, paging }: Pick<PageOperation, "page" | "paging">, read: PageRead) =>
  paging?.kind === "pager" ? read.further === true : paging !== undefined && entries !== undefined && read.entries >= entries.perLoad;

export const wantedEntries = ({ page: { entries }, input: schema, paging }: Pick<PageOperation, "page" | "input" | "paging">, input: JsonObject) => {
  if (entries === undefined || paging !== undefined) return 0;
  if (entries.limit === undefined) return entries.most;
  const wanted = own(input, entries.limit) ?? fieldOf(schema, entries.limit)?.["default"];
  return Math.min(typeof wanted === "number" && wanted > 0 ? wanted : entries.perLoad, entries.most);
};

export interface ReadSeen {
  readonly read: PageRead;
  readonly ageSeconds: number;
}
export type Seen = ReadSeen | { readonly notRead: NotReadReason };

const regionAnswer = ({ read, ageSeconds }: ReadSeen, region: string | undefined) => {
  const found = region === undefined ? undefined : own(read.regions, region);
  return found === undefined ? undefined : { ...found, ...(read.unsettled === undefined ? {} : { unsettled: read.unsettled }), ageSeconds };
};

export const pageAnswer = ({ declaration }: CompiledPage, task: Pick<PageTask, "region" | "lookup">, seen: ReadSeen, address: string, continuation: string | undefined) => {
  const answer = regionAnswer(seen, regionOf(declaration.page, task.region));
  if (answer === undefined) return undefined;
  const sent = new URL(address).searchParams;
  const ignored = (declaration.page.kept ?? []).flatMap((name) => {
    const slot = sent.has(name) && !(seen.read.kept ?? []).includes(name) ? filterOf(declaration, name) : undefined;
    return slot === undefined ? [] : [slot.from === "input" ? slot.field : (task.lookup?.when ?? name)];
  });
  return { ...answer, ...(ignored.length === 0 ? {} : { ignoredFilters: ignored }), ...(declaration.page.fields === undefined ? {} : { fields: seen.read.fields }), ...(continuation === undefined ? {} : { continuation }) };
};

export const askedSections = ({ sections, default: first }: SectionsTask, input: JsonObject): ReadonlyArray<string> => {
  const asked = input["sections"];
  return Array.isArray(asked) ? Object.keys(sections).filter((name) => asked.includes(name)) : first;
};

export const askedPages = ({ sections }: Pick<SectionsTask, "sections">, asked: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(asked.flatMap((name) => own(sections, name)?.page ?? []))];

export const pageOfSubject = (pages: ReadonlyMap<string, CompiledPage>, { head, sections }: Pick<SectionsTask, "head" | "sections">): string | undefined => {
  const name = "operation" in head ? undefined : head.name;
  return name === undefined ? undefined : Object.values(sections).find(({ page }) => own(pages.get(page)?.declaration.page.fields ?? {}, name) !== undefined)?.page;
};

const subjectOf = (head: Head, subject: Json, seen: ReadonlyArray<Seen | undefined>): Json => {
  if ("operation" in head) return subject;
  const { name } = head;
  const shown = name === undefined ? undefined : seen.flatMap((page) => (page !== undefined && "read" in page ? (own(page.read.fields, name) ?? []) : []))[0];
  return shown === undefined ? { id: subject } : { id: subject, name: shown };
};

export const sectionsAnswer = (pages: ReadonlyMap<string, CompiledPage>, { head, sections }: SectionsTask, subject: Json, asked: ReadonlyArray<string>, seen: ReadonlyMap<string, Seen>) => {
  const entries = Object.entries(sections).map(([name, { page, region }]) => {
    const found = asked.includes(name) ? seen.get(page) : undefined;
    if (found === undefined) return { name, reason: "not_asked" as const };
    if ("notRead" in found) return { name, reason: found.notRead };
    const answer = regionAnswer(found, regionOf(pages.get(page)?.declaration.page, region));
    return answer === undefined ? { name, reason: "page_changed" as const } : { name, answer };
  });
  return {
    [head.as]: subjectOf(head, subject, Object.values(sections).map(({ page }) => seen.get(page))),
    sections: Object.fromEntries(entries.flatMap((entry) => ("answer" in entry ? [[entry.name, entry.answer] as const] : []))),
    notRead: entries.flatMap((entry) => ("answer" in entry ? [] : [{ section: entry.name, reason: entry.reason }])),
  };
};
