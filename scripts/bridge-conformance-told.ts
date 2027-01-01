import type { Engine } from "../apps/engine/test/bridge/harness.ts";
import { isAt, isSame, isTaken, type OwnWrite } from "../apps/engine/test/bridge/own-writes.ts";
import { messagesOf } from "../fixtures/chat/case.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import type { BridgeEvent, Change } from "../packages/bridge-sdk/connect.ts";
import type { ThreadAddress } from "../packages/bridge-sdk/identity.ts";
import type { Message } from "../packages/bridge-sdk/message.ts";
import type { PostUpdate } from "../packages/bridge-sdk/post.ts";

export interface Played {
  readonly happening: Happening;
  readonly after: number;
}

interface Causes {
  readonly engine: Engine;
  readonly self: string;
  readonly writes: ReadonlyArray<OwnWrite>;
  readonly played: ReadonlyArray<Happening>;
  readonly strangers: ReadonlyArray<string>;
}

type Judges = { readonly [Kind in Change["_tag"]]: (change: Extract<Change, { readonly _tag: Kind }>, causes: Causes) => boolean };

const playedAs = <Kind extends Happening["_tag"]>({ played }: Causes, kind: Kind) => played.filter((happening): happening is Extract<Happening, { readonly _tag: Kind }> => happening._tag === kind);

const isWritten = ({ engine, writes }: Causes, operation: OwnWrite["operation"], id: string) => writes.some((write) => write.operation === operation && (operation !== "post" || isTaken(write)) && isSame(engine, "message", write.message, id));

const isBy = ({ engine }: Causes, who: string | undefined, told: string | null | undefined) => who === undefined || told === undefined || told === null || isSame(engine, "person", who, told);

const isSent = (causes: Causes, message: Message) =>
  causes.played.flatMap(messagesOf).some(({ id, chat, from, mine }) => {
    if (!isSame(causes.engine, "message", id, message.id) || !isAt(causes.engine, chat, message.thread)) return false;
    return !("author" in message) || (isBy(causes, from, message.author.id) && (mine === undefined || message.author.isSelf === null || message.author.isSelf === mine));
  });

const isOfAnUnnamedPost = (causes: Causes, id: string, thread: ThreadAddress, author: string | null | undefined, request?: string) =>
  causes.writes.some((write) => write.operation === "post" && isTaken(write) && write.message === undefined && (request === undefined || write.request === request) && isAt(causes.engine, write.thread, thread)) &&
  isBy(causes, causes.self, author) &&
  ![...causes.strangers, ...causes.writes.flatMap(({ message }) => message ?? []), ...causes.played.flatMap(messagesOf).map((sent) => sent.id)].some((known) => isSame(causes.engine, "message", known, id));

const isReacted = (causes: Causes, { messageId, thread, userId }: Extract<Change, { readonly _tag: "ReactionAdded" | "ReactionRemoved" }>) =>
  playedAs(causes, "Reacted").some(({ id, chat, who }) => isSame(causes.engine, "message", id, messageId) && isAt(causes.engine, chat, thread) && isBy(causes, who, userId));

const judges: Judges = {
  MessageCreated: ({ message }, causes) => isWritten(causes, "post", message.id) || isSent(causes, message) || (!("author" in message && message.author.isSelf === false) && isOfAnUnnamedPost(causes, message.id, message.thread, "author" in message ? message.author.id : undefined)),
  MessageEdited: ({ messageId, thread }, causes) => isWritten(causes, "edit", messageId) || playedAs(causes, "MessageChanged").some(({ id, chat }) => isSame(causes.engine, "message", id, messageId) && isAt(causes.engine, chat, thread)),
  MessageDeleted: ({ messageId, thread }, causes) =>
    isWritten(causes, "delete", messageId) || playedAs(causes, "MessageGone").some(({ id, chat }) => isSame(causes.engine, "message", id, messageId) && (chat === undefined || thread === undefined || isAt(causes.engine, chat, thread))),
  ReactionAdded: (change, causes) => isReacted(causes, change),
  ReactionRemoved: (change, causes) => isReacted(causes, change),
  ThreadUpdated: ({ info: { thread } }, { engine }) => isAt(engine, thread.id, thread),
  ThreadCleared: ({ thread }, causes) => playedAs(causes, "ChatEmptied").some(({ chat }) => isAt(causes.engine, chat, thread)),
  ThreadDeleted: ({ thread }, causes) => playedAs(causes, "ChatGone").some(({ chat }) => isAt(causes.engine, chat, thread)),
  PersonUpdated: ({ person: { id, isSelf } }, { engine, self }) => typeof isSelf !== "boolean" || isSelf === isSame(engine, "person", self, id),
  RowObserved: () => true,
  RowRemoved: ({ entity, key }, causes) => playedAs(causes, "RowGone").some((gone) => gone.kind === entity && gone.key === key),
};

const isCaused = <Kind extends Change["_tag"]>(change: Extract<Change, { readonly _tag: Kind }>, causes: Causes) => (judges[change._tag] as (change: Change, causes: Causes) => boolean)(change, causes);

const isStateOfAPost = (causes: Causes, { request, messageId, thread, state, upTo, recipient }: PostUpdate) => {
  const { engine, writes } = causes;
  const isOfAWrite = writes.some((write) => {
    if (write.operation !== "post" || upTo === true || !isAt(engine, write.thread, thread)) return false;
    if ((request !== undefined && request !== write.request) || (messageId !== undefined && !isSame(engine, "message", write.message, messageId))) return false;
    return (state === "accepted" && isTaken(write)) || (state === "refused" && request !== undefined && !isTaken(write));
  });
  return isOfAWrite || playedAs(causes, "Receipt").some((receipt) => receipt.state === state && isSame(engine, "message", receipt.id, messageId) && isAt(engine, receipt.chat, thread) && isBy(causes, receipt.who, recipient) && (upTo !== true || receipt.andBefore === true));
};

const subjectOf = (change: Change) => {
  if (change._tag === "MessageCreated") return change.message.id;
  if ("messageId" in change) return change.messageId;
  if ("thread" in change) return change.thread.id;
  if (change._tag === "ThreadUpdated") return change.info.thread.id;
  return change._tag === "PersonUpdated" ? change.person.id : change.key;
};

const uncaused = (event: BridgeEvent, causes: Causes): ReadonlyArray<string> => {
  switch (event._tag) {
    case "Batch":
      return event.changes.filter((change) => !isCaused(change, causes)).map((change) => `${change._tag} of ${subjectOf(change)}`);
    case "PostLinked":
      return causes.writes.some(({ operation, request, message }) => operation === "post" && request === event.request && message !== undefined) || isOfAnUnnamedPost(causes, event.posted.id, event.posted.thread, event.posted.authorId, event.request) ? [] : [`PostLinked of ${event.request}`];
    case "PostUpdated":
      return isStateOfAPost(causes, event.update) ? [] : [`PostUpdated ${event.update.state} of ${event.update.messageId ?? event.update.request}`];
    case "HistoryDone":
    case "SyncGap":
    case "Health":
    case "AliasFound":
      return [];
  }
};

export const uncausedEvents = (engine: Engine, self: string, writes: ReadonlyArray<OwnWrite>, played: ReadonlyArray<Played>, strangers: ReadonlyArray<string>): ReadonlyArray<string> =>
  engine.known.events(engine.binding).flatMap((event, place) => {
    const hasBegun = ({ after }: { readonly after: number }) => after <= place;
    const causes = { engine, self, writes: writes.filter(hasBegun), played: played.filter(hasBegun).map(({ happening }) => happening), strangers };
    return uncaused(event, causes).map((told) => `the bridge told ${told}, and neither a write nor the service did that`);
  });
