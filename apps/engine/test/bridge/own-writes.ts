import type { BridgeEvent, Change } from "@ownmcp.dev/bridge-sdk/connect";
import type { Alias } from "@ownmcp.dev/bridge-sdk/identity";
import type { Message } from "@ownmcp.dev/bridge-sdk/message";
import type { Posted } from "@ownmcp.dev/bridge-sdk/post";
import { DateTime, Schema } from "effect";
import type { Engine } from "./harness.ts";

export interface OwnWrite {
  readonly operation: "post" | "edit" | "delete";
  readonly request: string;
  readonly outcome: "Submitted" | "Rejected" | "Unknown";
  readonly self: string;
  readonly thread: string;
  readonly message: string | undefined;
  readonly at?: string;
  readonly expires?: { readonly until?: string };
  readonly after: number;
  readonly until?: number;
  readonly began?: number;
  readonly isUntaken?: boolean;
  readonly author?: string | null;
}

type Reader = Pick<Engine, "known" | "binding">;

const wanted = { post: "PostLinked and no MessageCreated", edit: "MessageEdited", delete: "MessageDeleted" } as const;

const changesIn = (event: BridgeEvent): ReadonlyArray<Change> => (event._tag === "Batch" ? event.changes : []);

const isSame = ({ known, binding }: Reader, kind: Alias["kind"], one: string | undefined, other: string | undefined) => one !== undefined && other !== undefined && known.isSame(binding, kind, one, other);

const heardAfter = ({ known, binding }: Reader, { after }: OwnWrite) => known.events(binding).slice(after);

const postsTold = (reader: Reader, { request, message }: OwnWrite, event: BridgeEvent): ReadonlyArray<Posted | Message> =>
  event._tag === "PostLinked" ? (event.request === request ? [event.posted] : []) : changesIn(event).flatMap((change) => (change._tag === "MessageCreated" && isSame(reader, "message", message, change.message.id) ? [change.message] : []));

const changesTold = (reader: Reader, { operation, message }: OwnWrite, event: BridgeEvent) =>
  changesIn(event).flatMap((change) => ((operation === "edit" && change._tag === "MessageEdited") || (operation === "delete" && change._tag === "MessageDeleted") ? (isSame(reader, "message", message, change.messageId) ? [change] : []) : []));

const isShown = (told: Posted | Message | Change) => !("contentState" in told) || told.contentState !== "withheld";

const isTold = (reader: Reader, write: OwnWrite) => heardAfter(reader, write).some((event) => (write.operation === "post" ? postsTold(reader, write, event) : changesTold(reader, write, event)).some(isShown));

const isTaken = ({ outcome, isUntaken }: OwnWrite) => outcome !== "Rejected" && isUntaken !== true;

const isInvented = (reader: Reader, write: OwnWrite, taken: ReadonlyArray<OwnWrite>) => {
  const isOfAnother = (id: string) => taken.some(({ operation, message }) => operation === write.operation && isSame(reader, "message", message, id));
  return reader.known
    .events(reader.binding)
    .slice(write.after, write.until)
    .some((event) => (write.operation === "post" ? event._tag === "PostLinked" && event.request === write.request : changesTold(reader, write, event).some(({ messageId }) => !isOfAnother(messageId))));
};

const operations = { MessageCreated: "post", MessageEdited: "edit", MessageDeleted: "delete" } as const;

export interface Sent {
  readonly operation: OwnWrite["operation"];
  readonly message: string;
  readonly after: number;
}

const isOfAWrite = (change: Change): change is Extract<Change, { readonly _tag: keyof typeof operations }> => change._tag in operations;

const isOfAnUnnamedPost = (reader: Reader, { operation, message, thread }: OwnWrite, change: Change) =>
  operation === "post" && message === undefined && change._tag === "MessageCreated" && isSame(reader, "thread", thread, change.message.thread.id) && (!("author" in change.message) || change.message.author.isSelf !== false);

export const extraEvents = (reader: Reader, writes: ReadonlyArray<OwnWrite>, sent: ReadonlyArray<Sent>): ReadonlyArray<string> => {
  const made = [...sent, ...writes.filter((write) => write.operation !== "post" || isTaken(write))];
  return reader.known.events(reader.binding).flatMap((event, place) => {
    const hasBegun = ({ after }: { readonly after: number }) => after <= place;
    if (event._tag === "PostLinked") return writes.filter(hasBegun).some(({ operation, request }) => operation === "post" && request === event.request) ? [] : [`the bridge told PostLinked of ${event.request}, and no post had that id`];
    return changesIn(event)
      .filter(isOfAWrite)
      .flatMap((change) => {
        const id = change._tag === "MessageCreated" ? change.message.id : change.messageId;
        const isMade = made.filter(hasBegun).some(({ operation, message }) => operation === operations[change._tag] && isSame(reader, "message", message, id));
        return isMade || writes.filter(hasBegun).filter(isTaken).some((write) => isOfAnUnnamedPost(reader, write, change)) ? [] : [`the bridge told ${change._tag} of ${id}, and neither a write nor the service did that`];
      });
  });
};

const isNamed = ({ operation, message, at }: OwnWrite) => message !== undefined && (operation !== "post" || at !== undefined);

export const hiddenWrites = (reader: Reader, writes: ReadonlyArray<OwnWrite>): ReadonlyArray<string> =>
  writes.filter((write) => write.outcome === "Submitted" && isNamed(write) && !isTold(reader, write)).map(({ operation, request }) => `${operation} ${request}: the service accepted it, and no ${wanted[operation]} arrived`);

const inventedWrites = (reader: Reader, writes: ReadonlyArray<OwnWrite>): ReadonlyArray<string> =>
  writes
    .filter((write) => !isTaken(write) && isInvented(reader, write, writes.filter(isTaken)))
    .map(({ operation, request }) => `${operation} ${request}: the service did not take it, and the bridge told of it`);

const timeOf = (time: DateTime.Utc | undefined) => (time === undefined ? undefined : DateTime.formatIso(time));

const authorOf = (told: Posted | Message) => ("author" in told ? told.author.id : told.authorId);

const wrongFacts = (reader: Reader, write: OwnWrite, problemsOf: (change: Change) => ReadonlyArray<string>): ReadonlyArray<string> => {
  const { operation, request, self, thread, message, at, expires, began = Infinity, author = self } = write;
  const named = `${operation} ${request}`;
  const unless = (isRight: boolean, part: string, heard: unknown, right: unknown) => (isRight ? [] : [`${named}: the bridge told the ${part} ${String(heard)}, and only ${String(right)} is right`]);
  const isHere = (told: { readonly id: string } | undefined) => unless(told === undefined || isSame(reader, "thread", thread, told.id), "chat", told?.id, thread);
  const isBy = (right: string, told: string | null | undefined) => unless(told !== null && isSame(reader, "person", right, told), "author", told, right);
  const isOfTheClock = (time: DateTime.Utc) => DateTime.toEpochMillis(time) >= Math.floor(began / 1000) * 1000 && DateTime.toEpochMillis(time) <= Date.now();
  return heardAfter(reader, write).flatMap((event) => [
    ...(operation === "post" && message !== undefined ? postsTold(reader, write, event) : []).flatMap((told) => {
      const isExpiring = told.contentState === "expiring";
      const until = isExpiring || "expiresAt" in told ? timeOf(told.expiresAt) : undefined;
      return [
        ...unless(isSame(reader, "message", message, told.id), "id", told.id, message),
        ...isHere(told.thread),
        ...unless(at === undefined ? event._tag !== "PostLinked" && !isOfTheClock(told.timestamp) : timeOf(told.timestamp) === at, "time", timeOf(told.timestamp), at ?? "a time of the service"),
        ...unless(isExpiring === (expires !== undefined) && told.contentState !== "view_once", "state", told.contentState, expires === undefined ? "normal" : "expiring"),
        ...unless(!isExpiring || until === expires?.until, "end", until, expires?.until),
        ...("author" in told || told.authorId !== undefined ? isBy(self, authorOf(told)) : []),
        ...unless(!("author" in told) || told.author.isSelf !== false, "isSelf", false, true),
      ];
    }),
    ...changesTold(reader, write, event).flatMap((change) => [...problemsOf(change).map((problem) => `${named}: ${problem}`), ...isHere(change.thread), ...(change.authorId === undefined || author === null ? [] : isBy(author, change.authorId))]),
  ]);
};

export const writeProblems = (reader: Reader, writes: ReadonlyArray<OwnWrite>, problemsOf: (change: Change) => ReadonlyArray<string> = () => []): ReadonlyArray<string> => [
  ...hiddenWrites(reader, writes),
  ...inventedWrites(reader, writes),
  ...writes.filter(({ outcome }) => outcome !== "Rejected").flatMap((write) => wrongFacts(reader, write, problemsOf)),
];

const kinds = { id: "message", messageId: "message", thread: "thread", authorId: "person" } as const;

const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const isText = Schema.is(Schema.String);

export const withWantedIds = (reader: Reader, wantedOne: Schema.Json | undefined, held: Schema.Json): Schema.Json => {
  if (!isObject(wantedOne) || !isObject(held)) return held;
  const same = Object.entries(kinds).flatMap(([field, kind]) => {
    const [right, told] = [wantedOne[field], held[field]];
    return isText(right) && isText(told) && isSame(reader, kind, right, told) ? [[field, right]] : [];
  });
  const [author, told] = [wantedOne["author"], held["author"]];
  const isSameAuthor = isObject(author) && isObject(told) && isText(author["id"]) && isText(told["id"]) && isSame(reader, "person", author["id"], told["id"]);
  return { ...held, ...Object.fromEntries(same), ...(isSameAuthor ? { author: { ...told, id: author["id"] } } : {}) };
};
