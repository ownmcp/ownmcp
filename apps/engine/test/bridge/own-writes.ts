import type { BridgeEvent, Change } from "@ownmcp.dev/bridge-sdk/connect";
import type { Message } from "@ownmcp.dev/bridge-sdk/message";
import type { Posted } from "@ownmcp.dev/bridge-sdk/post";
import { DateTime, Schema } from "effect";
import type { Engine } from "./harness.ts";

export interface OwnWrite {
  readonly operation: "post" | "edit" | "delete";
  readonly request: string;
  readonly thread: string;
  readonly message: string;
  readonly after: number;
}

type Reader = Pick<Engine, "known" | "binding">;

const wanted = { post: "PostLinked, no SyncGap of its chat and no MessageCreated", edit: "MessageEdited", delete: "MessageDeleted" } as const;

const changesIn = (event: BridgeEvent): ReadonlyArray<Change> => (event._tag === "Batch" ? event.changes : []);

const tells = ({ known, binding }: Reader, { operation, request, thread, message }: OwnWrite, event: BridgeEvent) => {
  const isHere = (named: string | undefined) => named !== undefined && known.isSame(binding, "thread", thread, named);
  const isIt = (named: string) => known.isSame(binding, "message", message, named);
  const changes = changesIn(event);
  switch (operation) {
    case "post":
      if (event._tag === "PostLinked") return event.request === request;
      if (event._tag === "SyncGap") return isHere(event.thread?.id) && event.changeKinds.includes("MessageCreated");
      return changes.some((change) => change._tag === "MessageCreated" && isHere(change.message.thread.id) && isIt(change.message.id));
    case "edit":
      return changes.some((change) => change._tag === "MessageEdited" && isHere(change.thread.id) && isIt(change.messageId));
    case "delete":
      return changes.some((change) => change._tag === "MessageDeleted" && (change.thread === undefined || isHere(change.thread.id)) && isIt(change.messageId));
  }
};

export const hiddenWrites = (reader: Reader, writes: ReadonlyArray<OwnWrite>): ReadonlyArray<string> =>
  writes.filter((write) => !reader.known.events(reader.binding).slice(write.after).some((event) => tells(reader, write, event))).map(({ operation, request }) => `${operation} ${request}: the service accepted it, and no ${wanted[operation]} arrived`);

const authorOf = (message: Message) => (message.contentState === "normal" ? message.author.id : message.authorId) ?? null;

const clashes = ({ known, binding }: Reader, request: string, posted: Posted, message: Message): ReadonlyArray<string> => {
  const author = authorOf(message);
  const isSameAuthor = author === null || (posted.authorId !== null && known.isSame(binding, "person", posted.authorId, author));
  const isSameState = posted.contentState === message.contentState || !["normal", "expiring"].includes(message.contentState);
  const [linked, created] = [posted.timestamp, message.timestamp].map(DateTime.formatIso);
  const clash = (part: string, one: string | null | undefined, other: string | null | undefined) => `post ${request}: PostLinked has the ${part} ${String(one)}, and MessageCreated of ${message.id} has ${String(other)}`;
  return [...(linked === created ? [] : [clash("time", linked, created)]), ...(isSameState ? [] : [clash("state", posted.contentState, message.contentState)]), ...(isSameAuthor ? [] : [clash("author", posted.authorId, author)])];
};

export const clashingLinks = (reader: Reader): ReadonlyArray<string> => {
  const { known, binding } = reader;
  const events = known.events(binding);
  const messages = events.flatMap(changesIn).flatMap((change) => (change._tag === "MessageCreated" ? [change.message] : []));
  return events.flatMap((event) => {
    if (event._tag !== "PostLinked") return [];
    const { request, posted } = event;
    return messages.filter(({ id, thread }) => known.isSame(binding, "message", posted.id, id) && known.isSame(binding, "thread", posted.thread.id, thread.id)).flatMap((message) => clashes(reader, request, posted, message));
  });
};

const hasAuthor = (value: Schema.Json | undefined): value is { readonly [field: string]: Schema.Json; readonly authorId: string } => Schema.is(Schema.Struct({ authorId: Schema.String }))(value);

export const withWantedAuthor = ({ known, binding }: Reader, wantedPost: Schema.Json | undefined, post: Schema.Json): Schema.Json =>
  hasAuthor(wantedPost) && hasAuthor(post) && known.isSame(binding, "person", wantedPost.authorId, post.authorId) ? { ...post, authorId: wantedPost.authorId } : post;
