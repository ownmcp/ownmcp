import { Option, Redacted, Schema } from "effect";
import type { Engine } from "../apps/engine/test/bridge/harness.ts";
import { isAt, isOneEvent, isSame, partsOf, type Told, toldIn } from "../apps/engine/test/bridge/own-writes.ts";
import { messagesOf } from "../fixtures/chat/case.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import type { BridgeEvent, Change } from "../packages/bridge-sdk/connect.ts";
import type { BridgeAttachment } from "../packages/bridge-sdk/media.ts";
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
  causes.played.flatMap(messagesOf).some(({ id, chat, from, mine, hides }) => {
    if (!isSame(causes.engine, "message", id, message.id) || !isAt(causes.engine, chat, message.thread)) return false;
    if ((message.contentState === "normal") !== (hides === undefined)) return false;
    if (!("author" in message)) return message.authorId === undefined || isBy(causes, from, message.authorId);
    return (from === undefined || isSame(causes.engine, "person", from, message.author.id ?? undefined)) && (mine === undefined || message.author.isSelf === mine);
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

const placeOf = (told: Told) => {
  const chat = told.change === undefined ? undefined : partsOf(told.change).find(([kind]) => kind === "thread")?.[1];
  return `${nameOf(told)}${chat == null ? "" : ` in ${chat}`}`;
};

export const sharedOccurrences = (engine: Engine): ReadonlyArray<string> =>
  [...Map.groupBy(toldIn(engine), ({ change }) => change?.occurrence)].flatMap(([occurrence, [first, ...others]]) => {
    const second = occurrence === undefined ? undefined : others.find(({ change }) => first?.change !== undefined && change !== undefined && !isOneEvent(engine, first.change, change));
    return first === undefined || second === undefined ? [] : [`the bridge told the occurrence ${occurrence} for ${placeOf(first)} and for ${placeOf(second)}, and only one event is right`];
  });

const filesOf = (change: Change): ReadonlyArray<BridgeAttachment> => {
  if (change._tag === "MessageCreated") return "attachments" in change.message ? change.message.attachments : [];
  if (change._tag === "MessageEdited") return change.content.attachments ?? [];
  return change._tag === "RowObserved" ? (change.attachments ?? []) : [];
};

const shortestKey = 4;

const shortestPart = 16;

const KeyedText = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

const ofAKey = /key|secret|token|signature|^sig$|password|credential|authori[sz]ation/iu;

interface Hidden {
  readonly value: string;
  readonly isKey: boolean;
}

const hiddenIn = (text: string, isKey = false): ReadonlyArray<Hidden> => {
  const held = Option.getOrUndefined(Schema.decodeUnknownOption(KeyedText)(text));
  if (held !== undefined) return Object.entries(held).flatMap(([name, value]) => (value === null || typeof value === "number" || typeof value === "boolean" ? [] : hiddenIn(typeof value === "string" ? value : JSON.stringify(value), ofAKey.test(name))));
  const [, query] = text.split("?", 2);
  const named = [...new URLSearchParams(query ?? "")].map(([name, value]) => ({ value, isKey: ofAKey.test(name) }));
  return [{ value: text, isKey }, ...named];
};

const isShownIn = (shown: string, known: ReadonlyArray<string>) => ({ value, isKey }: Hidden) => shown.includes(value) && (isKey ? value.length >= shortestKey : value.length >= shortestPart && !known.some((id) => id.includes(value)));

export const shownLocators = (engine: Engine): ReadonlyArray<string> =>
  toldIn(engine).flatMap(({ change }) =>
    (change === undefined ? [] : filesOf(change)).flatMap(({ id, name, locator }) => {
      const hidden = locator === undefined ? undefined : Redacted.value(locator);
      const ids = change === undefined ? [] : partsOf(change).flatMap(([, value]) => (value == null ? [] : [value]));
      const isShown = (value: string) => value === hidden || hiddenIn(value).some(({ isKey }) => isKey) || (hidden !== undefined && (value.includes(hidden) || hiddenIn(hidden).some(isShownIn(value, [...ids, value]))));
      const shown = Object.entries({ occurrence: change?.occurrence, id, name }).filter(([, value]) => value !== undefined && isShown(value));
      return shown.map(([field]) => `the bridge told a key or the locator of a file in its ${field}, and only ${field === "occurrence" ? "the id of the event" : `the ${field} of the file`} is right`);
    }),
  );
