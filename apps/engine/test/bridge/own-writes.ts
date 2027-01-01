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
}

type Reader = Pick<Engine, "known" | "binding">;

const wanted = { post: "PostLinked, no SyncGap of its chat and no MessageCreated", edit: "MessageEdited", delete: "MessageDeleted" } as const;

const changesIn = (event: BridgeEvent): ReadonlyArray<Change> => (event._tag === "Batch" ? event.changes : []);

const isSame = ({ known, binding }: Reader, kind: Alias["kind"], one: string | undefined, other: string | undefined) => one !== undefined && other !== undefined && known.isSame(binding, kind, one, other);

const heardAfter = ({ known, binding }: Reader, { after }: OwnWrite) => known.events(binding).slice(after);

const postsTold = (reader: Reader, { request, message }: OwnWrite, event: BridgeEvent): ReadonlyArray<Posted | Message> =>
  event._tag === "PostLinked" ? (event.request === request ? [event.posted] : []) : changesIn(event).flatMap((change) => (change._tag === "MessageCreated" && isSame(reader, "message", message, change.message.id) ? [change.message] : []));

const changesTold = (reader: Reader, { operation, message }: OwnWrite, event: BridgeEvent) =>
  changesIn(event).flatMap((change) => ((operation === "edit" && change._tag === "MessageEdited") || (operation === "delete" && change._tag === "MessageDeleted") ? (isSame(reader, "message", message, change.messageId) ? [change] : []) : []));

const isGap = (reader: Reader, { thread }: OwnWrite, event: BridgeEvent) => event._tag === "SyncGap" && isSame(reader, "thread", thread, event.thread?.id) && event.changeKinds.includes("MessageCreated");

const isTold = (reader: Reader, write: OwnWrite) =>
  heardAfter(reader, write).some((event) => (write.operation === "post" ? postsTold(reader, write, event).length > 0 || (write.outcome !== "Rejected" && isGap(reader, write, event)) : changesTold(reader, write, event).length > 0));

export const hiddenWrites = (reader: Reader, writes: ReadonlyArray<OwnWrite>): ReadonlyArray<string> =>
  writes.filter((write) => write.outcome === "Submitted" && write.message !== undefined && !isTold(reader, write)).map(({ operation, request }) => `${operation} ${request}: the service accepted it, and no ${wanted[operation]} arrived`);

const inventedWrites = (reader: Reader, writes: ReadonlyArray<OwnWrite>): ReadonlyArray<string> =>
  writes
    .filter((write) => write.outcome === "Rejected" && !writes.some(({ outcome, operation, message }) => outcome !== "Rejected" && operation === write.operation && message === write.message) && isTold(reader, write))
    .map(({ operation, request }) => `${operation} ${request}: the service refused it, and the bridge told of it`);

const timeOf = (time: DateTime.Utc | undefined) => (time === undefined ? undefined : DateTime.formatIso(time));

const authorOf = (told: Posted | Message) => ("author" in told ? told.author.id : told.authorId);

const wrongFacts = (reader: Reader, write: OwnWrite, problemsOf: (change: Change) => ReadonlyArray<string>): ReadonlyArray<string> => {
  const { operation, request, self, thread, message, at, expires } = write;
  const named = `${operation} ${request}`;
  const unless = (isRight: boolean, part: string, heard: unknown, right: unknown) => (isRight ? [] : [`${named}: the bridge told the ${part} ${String(heard)}, and only ${String(right)} is right`]);
  const isHere = (told: { readonly id: string } | undefined) => unless(told === undefined || isSame(reader, "thread", thread, told.id), "chat", told?.id, thread);
  const isMine = (author: string | null | undefined) => unless(author !== null && isSame(reader, "person", self, author), "author", author, self);
  return heardAfter(reader, write).flatMap((event) => [
    ...(operation === "post" && message !== undefined ? postsTold(reader, write, event) : []).flatMap((told) => {
      const isExpiring = told.contentState === "expiring";
      const until = isExpiring || "expiresAt" in told ? timeOf(told.expiresAt) : undefined;
      return [
        ...unless(isSame(reader, "message", message, told.id), "id", told.id, message),
        ...isHere(told.thread),
        ...unless(at === undefined || timeOf(told.timestamp) === at, "time", timeOf(told.timestamp), at),
        ...unless(isExpiring === (expires !== undefined) || !["normal", "expiring"].includes(told.contentState), "state", told.contentState, expires === undefined ? "normal" : "expiring"),
        ...unless(!isExpiring || until === expires?.until, "end", until, expires?.until),
        ...("author" in told || told.authorId !== undefined ? isMine(authorOf(told)) : []),
      ];
    }),
    ...changesTold(reader, write, event).flatMap((change) => [...problemsOf(change).map((problem) => `${named}: ${problem}`), ...isHere(change.thread), ...(change.authorId === undefined ? [] : isMine(change.authorId))]),
  ]);
};

export const writeProblems = (reader: Reader, writes: ReadonlyArray<OwnWrite>, problemsOf: (change: Change) => ReadonlyArray<string> = () => []): ReadonlyArray<string> => [
  ...hiddenWrites(reader, writes),
  ...inventedWrites(reader, writes),
  ...writes.filter(({ outcome }) => outcome !== "Rejected").flatMap((write) => wrongFacts(reader, write, problemsOf)),
];

const hasAuthor = (value: Schema.Json | undefined): value is { readonly [field: string]: Schema.Json; readonly authorId: string } => Schema.is(Schema.Struct({ authorId: Schema.String }))(value);

export const withWantedAuthor = ({ known, binding }: Reader, wantedPost: Schema.Json | undefined, post: Schema.Json): Schema.Json =>
  hasAuthor(wantedPost) && hasAuthor(post) && known.isSame(binding, "person", wantedPost.authorId, post.authorId) ? { ...post, authorId: wantedPost.authorId } : post;
