import type { Engine } from "../apps/engine/test/bridge/harness.ts";
import { isAt, isSame, type Told } from "../apps/engine/test/bridge/own-writes.ts";
import { messagesOf } from "../fixtures/chat/case.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import type { BridgeEvent, Change } from "../packages/bridge-sdk/connect.ts";
import type { Message } from "../packages/bridge-sdk/message.ts";

export interface Played {
  readonly happening: Happening;
  readonly after: number;
}

interface Causes {
  readonly engine: Engine;
  readonly self: string;
  readonly played: ReadonlyArray<Happening>;
}

type Judges = { readonly [Kind in Change["_tag"]]: (change: Extract<Change, { readonly _tag: Kind }>, causes: Causes) => boolean };

const playedAs = <Kind extends Happening["_tag"]>({ played }: Causes, kind: Kind) => played.filter((happening): happening is Extract<Happening, { readonly _tag: Kind }> => happening._tag === kind);

const isBy = ({ engine }: Causes, who: string | undefined, told: string | null | undefined) => who === undefined || told === undefined || told === null || isSame(engine, "person", who, told);

const isSent = (causes: Causes, message: Message) =>
  causes.played.flatMap(messagesOf).some(({ id, chat, from, mine }) => {
    if (!isSame(causes.engine, "message", id, message.id) || !isAt(causes.engine, chat, message.thread)) return false;
    return !("author" in message) || (isBy(causes, from, message.author.id) && (mine === undefined || message.author.isSelf === null || message.author.isSelf === mine));
  });

const isReacted = (causes: Causes, { messageId, thread, userId }: Extract<Change, { readonly _tag: "ReactionAdded" | "ReactionRemoved" }>) =>
  playedAs(causes, "Reacted").some(({ id, chat, who }) => isSame(causes.engine, "message", id, messageId) && isAt(causes.engine, chat, thread) && isBy(causes, who, userId));

const judges: Judges = {
  MessageCreated: ({ message }, causes) => isSent(causes, message),
  MessageEdited: ({ messageId, thread }, causes) => playedAs(causes, "MessageChanged").some(({ id, chat }) => isSame(causes.engine, "message", id, messageId) && isAt(causes.engine, chat, thread)),
  MessageDeleted: ({ messageId, thread }, causes) => playedAs(causes, "MessageGone").some(({ id, chat }) => isSame(causes.engine, "message", id, messageId) && (chat === undefined || thread === undefined || isAt(causes.engine, chat, thread))),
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

const isReceipt = (causes: Causes, { messageId, thread, state, upTo, recipient }: Extract<BridgeEvent, { readonly _tag: "PostUpdated" }>["update"]) =>
  playedAs(causes, "Receipt").some((receipt) => receipt.state === state && isSame(causes.engine, "message", receipt.id, messageId) && isAt(causes.engine, receipt.chat, thread) && isBy(causes, receipt.who, recipient) && (upTo !== true || receipt.andBefore === true));

const isEndOfTheSession = (causes: Causes, state: string) => playedAs(causes, "SessionEnded").some(({ why }) => state === "signed_out" || why === state) || (state === "signed_out" && playedAs(causes, "TokenEnds").length > 0);

const sessionStates: ReadonlyArray<string> = ["signed_out", "locked", "replaced", "outdated"];

const isOfTheService = ({ event, change }: Told, causes: Causes): boolean => {
  if (change !== undefined) return isCaused(change, causes);
  if (event._tag === "PostLinked") return false;
  if (event._tag === "PostUpdated") return isReceipt(causes, event.update);
  return event._tag !== "Health" || !sessionStates.includes(event.state) || isEndOfTheSession(causes, event.state);
};

const subjectOf = (change: Change) => {
  if (change._tag === "MessageCreated") return change.message.id;
  if ("messageId" in change) return change.messageId;
  if ("thread" in change) return change.thread.id;
  if (change._tag === "ThreadUpdated") return change.info.thread.id;
  return change._tag === "PersonUpdated" ? change.person.id : change.key;
};

const nameOf = ({ event, change }: Told) => {
  if (change !== undefined) return `${change._tag} of ${subjectOf(change)}`;
  if (event._tag === "PostLinked") return `PostLinked of ${event.request}`;
  if (event._tag === "PostUpdated") return `PostUpdated ${event.update.state} of ${event.update.messageId ?? event.update.request}`;
  return event._tag === "Health" ? `Health ${event.state}` : event._tag;
};

export const causedBy = (engine: Engine, self: string, played: ReadonlyArray<Played>) => (told: Told) => isOfTheService(told, { engine, self, played: played.filter(({ after }) => after <= told.place).map(({ happening }) => happening) });

export const uncaused = (told: Told) => `the bridge told ${nameOf(told)}, and neither a write nor the service did that`;
