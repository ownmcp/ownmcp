import { DateTime, Redacted } from "effect";
import type { Sample } from "../fixtures/chat/case.ts";
import type { BridgeEvent, Change } from "../packages/bridge-sdk/connect.ts";
import type { Mention } from "../packages/bridge-sdk/message.ts";
import type { Posted, WriteOutcome } from "../packages/bridge-sdk/post.ts";

type Whole = "replyTo" | "reason" | "row";

type Part = string | number | boolean | null | ReadonlyArray<unknown> | { readonly _tag: string };

type PathsIn<Value, At extends string> = Value extends Part ? At : { readonly [Key in Exclude<keyof Value & string, "_tag">]-?: Key extends Whole ? `${At}.${Key}` : PathsIn<Exclude<Value[Key], undefined>, `${At}.${Key}`> }[Exclude<keyof Value & string, "_tag">];

type FieldsOf<Union extends { readonly _tag: string }> = { readonly [Tag in Union["_tag"]]: PathsIn<Omit<Extract<Union, { readonly _tag: Tag }>, "_tag">, Tag> }[Union["_tag"]];

export type Field = FieldsOf<BridgeEvent> | FieldsOf<Change> | FieldsOf<WriteOutcome> | PathsIn<Posted, "Posted">;

export interface Told {
  readonly sample: Sample;
  readonly messageId: string;
}

type Wrong = (right: unknown, told: Told) => ReadonlyArray<unknown>;

export type Answer =
  | { readonly wrong: Wrong }
  | { readonly cells: string }
  | { readonly free: (typeof contractLines)[keyof typeof contractLines] }
  | { readonly later: string };

const atAnInstant = (at: string) => DateTime.makeUnsafe(at);

const aMessage = { wrong: (_, { sample }) => [sample.one.id, "local-9"] } satisfies Answer;

const aPerson = { wrong: (_, { sample }) => [sample.other] } satisfies Answer;

const aPersonOrNull = { wrong: (_, { sample }) => [sample.other, null] } satisfies Answer;

const aPlatform = { wrong: () => ["another"] } satisfies Answer;

const anAccount = { wrong: () => ["account-2"] } satisfies Answer;

const aChat = { wrong: (_, { sample }) => [sample.other] } satisfies Answer;

const aRequest = { wrong: () => ["write-9"] } satisfies Answer;

const aTime = { wrong: () => [atAnInstant("2001-01-01T00:00:00.000Z"), DateTime.nowUnsafe(), DateTime.add(DateTime.nowUnsafe(), { hours: 8 })] } satisfies Answer;

const theClock = { wrong: () => [DateTime.nowUnsafe(), DateTime.add(DateTime.nowUnsafe(), { hours: 8 })] } satisfies Answer;

const anEnd = { wrong: (right) => [atAnInstant("2001-01-01T00:00:00.000Z"), ...(right === undefined ? [] : [undefined])] } satisfies Answer;

const aPostedState = { wrong: (right) => [right === "normal" ? "expiring" : "normal"] } satisfies Answer;

const aHistoryRequest = { wrong: () => ["history-9"] } satisfies Answer;

const ofTheMessage = { wrong: (_, { messageId }) => [messageId] } satisfies Answer;

const mentions = {
  wrong: (right, { sample }) => {
    const [first, ...others] = right as ReadonlyArray<Mention>;
    return first === undefined ? [[{ kind: "user", id: sample.person, start: 0, end: 2, isSelf: false }]] : [[], [{ ...first, id: sample.other }, ...others], [{ ...first, isSelf: true }, ...others], [{ ...first, end: first.end - 1 }, ...others]];
  },
} satisfies Answer;

const key = "https://media.invented.example/1?key=secret";

const files = {
  wrong: (right) => {
    const held = right as ReadonlyArray<{ readonly size: number }>;
    return held.length === 0 ? [[{ id: "file-9" }]] : [[], ...(held.length > 1 ? [held.slice(1)] : []), held.map((file) => ({ ...file, size: file.size + 1 })), held.map((file) => ({ ...file, name: "another.txt" })), held.map((file) => ({ ...file, contentType: "image/png" })), held.map((file) => ({ ...file, id: key, locator: Redacted.make(key) })), held.map((file, index) => ({ ...file, id: `${index}-secret`, locator: Redacted.make(key) })), held.map((file, index) => ({ ...file, id: `${index}?key=secret` })), ...(held.length > 1 ? [held.map((file) => ({ ...file, id: "file-9" }))] : [])];
  },
} satisfies Answer;

const aText = { wrong: () => ["An invented tale"] } satisfies Answer;

export const contractLines = {
  early: "If the answer to a post names the message, the bridge reports `PostLinked` or its `MessageCreated` before `Submitted`, otherwise once it knows the id.",
  itself: "The message of a write may also arrive as `MessageCreated`, with the id that `PostLinked` names, before or after it.",
  once: "The engine keeps one message per id.",
  joined: "`AliasFound` says that two ids are the same person, thread or message. Both ids stay valid.",
  state: "`PostUpdated` has the state for each recipient.",
  occurrence: "`occurrence` is the provider's id of one event. It is unique in the whole account",
  author: "Without `authorId` the change applies to whoever wrote the message.",
  source: "An event of a write has the source `live` or `repair`.",
  evidence: "`evidence` says how the bridge learned it, and no rule depends on it.",
  named: "`name` and `isBot` of an author come from the provider, or are left out.",
  reference: "`reference` is the provider's name for the write, and no rule depends on it.",
  twice: "An event of a write may arrive twice.",
  overlap: "A bridge can also send them one after the other.",
  learned: "After an `Unknown` the bridge reports the events of the write once it learns that the provider took it, still without a second send.",
  link: "`PostLinked` names the message",
  noFiles: "It leaves `attachments` out, or names the files that the message still has",
  recipient: "With `accepted`, `recipient` is missing or a person of the chat.",
  parts: "A bridge leaves out a file's `name`, `contentType` or `size` if the provider gives none.",
  signedOut: "The provider has ended the session.",
} as const;

export const unruledFor = (what: string) => `The contract has no rule for ${what}, and the check names it as not judged.`;

const ofTheService = { later: "it describes the service, and the check compares it in the cases alone" } satisfies Answer;

const ofThePerson = { later: "the service does not say how it calls the own person" } satisfies Answer;

const ofTheConnection = { later: "it describes the connection, and the check compares it in the cases alone" } satisfies Answer;

export const fields: { readonly [Name in Field]: Answer } = {
  "Batch.source": { wrong: () => ["history"] },
  "Batch.request": aHistoryRequest,
  "Batch.changes": { later: "the check plays no batch with two changes of a write" },
  "Batch.checkpoint.scope": ofTheConnection,
  "Batch.checkpoint.epoch": ofTheConnection,
  "Batch.checkpoint.after": ofTheConnection,
  "Batch.checkpoint.value": ofTheConnection,
  "HistoryDone.request": ofTheConnection,
  "HistoryDone.more": ofTheConnection,
  "HistoryDone.coverage.from": ofTheConnection,
  "HistoryDone.coverage.to": ofTheConnection,
  "HistoryDone.coverage.since": ofTheConnection,
  "HistoryDone.coverage.until": ofTheConnection,
  "HistoryDone.coverage.covered": ofTheConnection,
  "SyncGap.source": { wrong: () => ["repair", "history"] },
  "SyncGap.thread.platform": aPlatform,
  "SyncGap.thread.account": anAccount,
  "SyncGap.thread.id": aChat,
  "SyncGap.changeKinds": { wrong: () => [["MessageEdited"]] },
  "SyncGap.range.from": ofTheConnection,
  "SyncGap.range.to": ofTheConnection,
  "Health.state": { cells: "tells the state signed_out" },
  "Health.until": ofTheConnection,
  "Health.symptom": ofTheConnection,
  "AliasFound.alias.kind": { cells: "joins " },
  "AliasFound.alias.from": { cells: "joins " },
  "AliasFound.alias.to": { cells: "joins " },
  "AliasFound.alias.evidence": { free: contractLines.evidence },
  "PostLinked.request": aRequest,
  "PostLinked.posted.id": aMessage,
  "PostLinked.posted.thread.platform": aPlatform,
  "PostLinked.posted.thread.account": anAccount,
  "PostLinked.posted.thread.id": aChat,
  "PostLinked.posted.timestamp": aTime,
  "PostLinked.posted.authorId": aPersonOrNull,
  "PostLinked.posted.contentState": aPostedState,
  "PostLinked.posted.expiresAt": anEnd,
  "PostUpdated.update.thread.platform": aPlatform,
  "PostUpdated.update.thread.account": anAccount,
  "PostUpdated.update.thread.id": aChat,
  "PostUpdated.update.request": aRequest,
  "PostUpdated.update.messageId": aMessage,
  "PostUpdated.update.upTo": { wrong: () => [true] },
  "PostUpdated.update.state": { wrong: () => ["refused", "delivered", "read"] },
  "PostUpdated.update.recipient": aPerson,
  "PostUpdated.update.timestamp": theClock,
  "MessageCreated.occurrence": { cells: "gives two events one occurrence" },
  "MessageCreated.timestamp": aTime,
  "MessageCreated.message.id": aMessage,
  "MessageCreated.message.thread.platform": aPlatform,
  "MessageCreated.message.thread.account": anAccount,
  "MessageCreated.message.thread.id": aChat,
  "MessageCreated.message.timestamp": aTime,
  "MessageCreated.message.contentState": { wrong: (right) => ["view_once", "withheld", ...(right === "normal" ? ["expiring"] : [])] },
  "MessageCreated.message.expiresAt": anEnd,
  "MessageCreated.message.authorId": aPerson,
  "MessageCreated.message.author.id": aPersonOrNull,
  "MessageCreated.message.author.name": ofThePerson,
  "MessageCreated.message.author.isBot": ofThePerson,
  "MessageCreated.message.author.isSelf": { wrong: () => [false, null] },
  "MessageCreated.message.text": aText,
  "MessageCreated.message.mentions": mentions,
  "MessageCreated.message.replyTo": { wrong: (_, { sample }) => [{ messageId: sample.one.id }] },
  "MessageCreated.message.attachments": files,
  "MessageEdited.occurrence": ofTheMessage,
  "MessageEdited.timestamp": aTime,
  "MessageEdited.authorId": aPerson,
  "MessageEdited.thread.platform": aPlatform,
  "MessageEdited.thread.account": anAccount,
  "MessageEdited.thread.id": aChat,
  "MessageEdited.messageId": aMessage,
  "MessageEdited.content.text": aText,
  "MessageEdited.content.mentions": mentions,
  "MessageEdited.content.attachments": { wrong: () => [[{ id: "file-9" }]] },
  "MessageDeleted.occurrence": ofTheMessage,
  "MessageDeleted.timestamp": aTime,
  "MessageDeleted.authorId": aPerson,
  "MessageDeleted.thread.platform": aPlatform,
  "MessageDeleted.thread.account": anAccount,
  "MessageDeleted.thread.id": aChat,
  "MessageDeleted.messageId": aMessage,
  "ReactionAdded.occurrence": ofTheService,
  "ReactionAdded.timestamp": ofTheService,
  "ReactionAdded.thread.platform": { cells: "tells a reaction" },
  "ReactionAdded.thread.account": { cells: "tells a reaction" },
  "ReactionAdded.thread.id": { cells: "tells a reaction" },
  "ReactionAdded.messageId": { cells: "tells a reaction" },
  "ReactionAdded.userId": { cells: "tells a reaction" },
  "ReactionAdded.emoji": ofTheService,
  "ReactionRemoved.occurrence": ofTheService,
  "ReactionRemoved.timestamp": ofTheService,
  "ReactionRemoved.thread.platform": ofTheService,
  "ReactionRemoved.thread.account": ofTheService,
  "ReactionRemoved.thread.id": ofTheService,
  "ReactionRemoved.messageId": ofTheService,
  "ReactionRemoved.userId": ofTheService,
  "ReactionRemoved.emoji": ofTheService,
  "ThreadUpdated.occurrence": ofTheService,
  "ThreadUpdated.timestamp": ofTheService,
  "ThreadUpdated.info.thread.platform": ofTheService,
  "ThreadUpdated.info.thread.account": ofTheService,
  "ThreadUpdated.info.thread.id": ofTheService,
  "ThreadUpdated.info.kind": ofTheService,
  "ThreadUpdated.info.name": ofTheService,
  "ThreadUpdated.info.topic": ofTheService,
  "ThreadUpdated.info.parent.kind": ofTheService,
  "ThreadUpdated.info.parent.id": ofTheService,
  "ThreadUpdated.info.createdAt": ofTheService,
  "ThreadUpdated.info.capabilities": ofTheService,
  "ThreadCleared.occurrence": ofTheService,
  "ThreadCleared.timestamp": ofTheService,
  "ThreadCleared.thread.platform": { cells: "tells ThreadCleared" },
  "ThreadCleared.thread.account": { cells: "tells ThreadCleared" },
  "ThreadCleared.thread.id": { cells: "tells ThreadCleared" },
  "ThreadCleared.lastMessageAt": ofTheService,
  "ThreadCleared.keepsStarred": ofTheService,
  "ThreadDeleted.occurrence": ofTheService,
  "ThreadDeleted.timestamp": ofTheService,
  "ThreadDeleted.thread.platform": { cells: "tells ThreadDeleted" },
  "ThreadDeleted.thread.account": { cells: "tells ThreadDeleted" },
  "ThreadDeleted.thread.id": { cells: "tells ThreadDeleted" },
  "ThreadDeleted.lastMessageAt": ofTheService,
  "PersonUpdated.occurrence": ofTheService,
  "PersonUpdated.timestamp": ofTheService,
  "PersonUpdated.person.id": { cells: "names " },
  "PersonUpdated.person.name": ofTheService,
  "PersonUpdated.person.handle": ofTheService,
  "PersonUpdated.person.isBot": ofTheService,
  "PersonUpdated.person.isSelf": { cells: "names " },
  "RowObserved.occurrence": ofTheService,
  "RowObserved.timestamp": ofTheService,
  "RowObserved.entity": ofTheService,
  "RowObserved.key": ofTheService,
  "RowObserved.row": ofTheService,
  "RowObserved.attachments": ofTheService,
  "RowRemoved.occurrence": ofTheService,
  "RowRemoved.timestamp": ofTheService,
  "RowRemoved.entity": ofTheService,
  "RowRemoved.key": ofTheService,
  "Submitted.request": aRequest,
  "Submitted.reference": { free: contractLines.reference },
  "Rejected.request": aRequest,
  "Rejected.reason": { later: "the check compares the kind of the answer, and the reason in the cases alone" },
  "Unknown.request": aRequest,
  "Posted.id": aMessage,
  "Posted.thread.platform": aPlatform,
  "Posted.thread.account": anAccount,
  "Posted.thread.id": aChat,
  "Posted.timestamp": aTime,
  "Posted.authorId": aPersonOrNull,
  "Posted.contentState": aPostedState,
  "Posted.expiresAt": anEnd,
};

export const axes: Readonly<Record<string, Answer>> = {
  "an event that is missing": { cells: "tells nothing" },
  "an event that breaks its schema": { cells: "tells an event that breaks its schema" },
  "an event for a write that the service did not take": { cells: "tells a link of this write" },
  "two ids joined in several steps": { cells: "joins the message of the write with a foreign one in two steps" },
  "the answer and the event of a write disagree": { cells: "tells that the write alone is refused" },
  "two writes at once": { cells: "gives each of two writes the event of the other one" },
  "one occurrence for two events": { cells: "gives two events one occurrence" },
  "the message and the time of the second of two posts at once": { later: "the service names the first message alone" },
  "one occurrence in two chats": { cells: "counts its events in each chat" },
  "the same event twice": { free: contractLines.twice },
  "the files in an edit by somebody else": ofTheService,
  "the files in an own edit of a message that has files": { later: "the check edits no message with files, so it takes an empty list as right" },
  "an occurrence of an own event that the provider did not give": { later: "the check does not know the ids that the provider gives to events" },
  "a join of two ids that nobody named": { later: "a bridge can know people and chats that the check did not name" },
  "a join that comes after the first event with the second id": { later: "the cases refuse it, and the probes do not look at the order" },
  "a bridge that names no author at all": { later: "the cases expect an author, and each platform of fixtures/conformance names one, while a service such as ntfy has none" },
  "the time of an own edit or deletion by a candidate without `edits without a time`": { later: "the check does not know the time that the service gives" },
  "the gap of a post without a time": { cells: "tells no gap for a post without a time" },
  "the states ready, disconnected, rate_limited and incompatible": ofTheConnection,
  "a SyncGap that nothing caused": ofTheConnection,
  "the request of a batch that tells of no write": ofTheConnection,
  "the text, the time, the state and the files of a message of somebody else": ofTheService,
  "the moment of an event": { later: "the contract has no limit for it, and the check waits 3 seconds" },
  "an event in the next connection": { later: "the check looks up a post there, and sends none" },
  "a key in the id of a file whose locator does not name it as a key": { later: "the check knows a key by its name in a JSON object or an address, and any other part of a locator by 16 characters" },
  "the same gap twice": { later: "the cases expect one gap for a post without a time" },
  "a state with `accepted` for the own person": { later: "the check takes the other people of the chat alone" },
  "an id of a message that holds its author": { later: "the sample of Signal has one such id with another author" },
  "a deletion counted in each chat": { later: "the check deletes no message in two chats" },
  "a live change of a write beside the change of its chat": { later: "the cases expect the change of the write alone, and the guide asks for the chat as `repair`" },
  "a write under `operations`": { later: "the check runs no write under operations" },
};

const isLater = (answer: Answer): answer is Extract<Answer, { readonly later: string }> => "later" in answer;

export const unjudgedLines = (): ReadonlyArray<string> => {
  const open = [...Object.entries<Answer>(fields), ...Object.entries(axes)].flatMap(([name, answer]) => (isLater(answer) ? [[answer.later, name] as const] : []));
  return [...Map.groupBy(open, ([why]) => why)].map(([why, held]) => `not judged: ${held.map(([, name]) => name).join(", ")}: ${why}`);
};
