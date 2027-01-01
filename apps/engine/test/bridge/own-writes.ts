import { isDeepStrictEqual } from "node:util";
import type { BridgeEvent, Change } from "@ownmcp.dev/bridge-sdk/connect";
import type { Alias, ThreadAddress } from "@ownmcp.dev/bridge-sdk/identity";
import type { Attachment } from "@ownmcp.dev/bridge-sdk/media";
import type { Mention } from "@ownmcp.dev/bridge-sdk/message";
import { DateTime, Schema } from "effect";
import type { Engine } from "./harness.ts";

export interface SentFile {
  readonly name: string;
  readonly size: number;
  readonly contentType?: string;
}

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
  readonly began?: number;
  readonly isUntaken?: boolean;
  readonly isNamedByItsLink?: boolean;
  readonly author?: string | null;
  readonly text?: string;
  readonly mentions?: ReadonlyArray<Mention>;
  readonly files?: ReadonlyArray<SentFile>;
}

export interface Told {
  readonly event: BridgeEvent;
  readonly change?: Change;
  readonly place: number;
}

export interface Judging {
  readonly problemsOf?: (change: Change) => ReadonlyArray<string>;
  readonly isOfTheService?: (told: Told) => boolean;
  readonly strangers?: ReadonlyArray<string>;
  readonly recipients?: ReadonlyArray<string>;
  readonly isWithout?: (feature: "edits without a time" | "file types") => boolean;
}

type Joined = Pick<Engine, "known" | "binding">;

type Reader = Joined & Pick<Engine, "address">;

interface Fact {
  readonly part: string;
  readonly right: string;
  readonly isRight: (told: unknown) => boolean;
}

export const openFields = ["Batch.checkpoint", "Batch.changes", "MessageCreated.message.author.name", "MessageCreated.message.author.isBot"] as const;

const open = new Set<string>(openFields);

const wanted = { post: "PostLinked and no MessageCreated", edit: "MessageEdited", delete: "MessageDeleted" } as const;

export const toldIn = ({ known, binding }: Joined): ReadonlyArray<Told> =>
  known.events(binding).flatMap((event, place): ReadonlyArray<Told> => (event._tag === "Batch" ? event.changes.map((change) => ({ event, change, place })) : [{ event, place }]));

export const isSame = ({ known, binding }: Joined, kind: Alias["kind"], one: string | undefined, other: string | undefined) => one !== undefined && other !== undefined && known.isSame(binding, kind, one, other);

export const isAt = (reader: Reader, chat: string, told: ThreadAddress) => {
  const { platform, account } = reader.address(chat);
  return told.platform === platform && told.account === account && isSame(reader, "thread", chat, told.id);
};

export const isTaken = ({ outcome, isUntaken }: OwnWrite) => outcome !== "Rejected" && isUntaken !== true;

type Part = readonly [kind: Alias["kind"] | "word", value: string | null | undefined];

export const partsOf = (change: Change): ReadonlyArray<Part> => {
  switch (change._tag) {
    case "MessageCreated":
      return [["thread", change.message.thread.id], ["message", change.message.id]];
    case "MessageEdited":
      return [["thread", change.thread.id], ["message", change.messageId], ["word", change.content.text]];
    case "MessageDeleted":
      return [["thread", change.thread?.id], ["message", change.messageId]];
    case "ReactionAdded":
    case "ReactionRemoved":
      return [["thread", change.thread.id], ["message", change.messageId], ["person", change.userId], ["word", change.emoji]];
    case "ThreadUpdated":
      return [["thread", change.info.thread.id]];
    case "ThreadCleared":
    case "ThreadDeleted":
      return [["thread", change.thread.id]];
    case "PersonUpdated":
      return [["person", change.person.id]];
    case "RowObserved":
    case "RowRemoved":
      return [["word", change.entity], ["word", change.key]];
  }
};

export const isOneEvent = (reader: Joined, one: Change, other: Change) => {
  const held = partsOf(other);
  return one._tag === other._tag && partsOf(one).every(([kind, value], index) => {
    const told = held[index]?.[1];
    return value === told || value == null || told == null || (kind !== "word" && isSame(reader, kind, value, told));
  });
};

const isStrange = (reader: Reader, id: string, { strangers = [] }: Judging) => strangers.some((stranger) => isSame(reader, "message", stranger, id));

const isAbout = (reader: Reader, write: OwnWrite, { event, change, place }: Told, judging: Judging): boolean => {
  const { operation, request, message, thread, self, after } = write;
  if (place < after) return false;
  if (event._tag === "PostLinked") return operation === "post" && event.request === request;
  if (event._tag === "PostUpdated") return operation === "post" && (event.update.request === undefined ? isSame(reader, "message", message, event.update.messageId) : event.update.request === request);
  if (change?._tag === "MessageEdited") return operation === "edit" && isSame(reader, "message", message, change.messageId);
  if (change?._tag === "MessageDeleted") return operation === "delete" && isSame(reader, "message", message, change.messageId);
  if (change?._tag !== "MessageCreated" || operation !== "post") return false;
  if (message !== undefined) return isSame(reader, "message", message, change.message.id);
  const author = "author" in change.message ? change.message.author.id : change.message.authorId;
  return isTaken(write) && isAt(reader, thread, change.message.thread) && isSame(reader, "person", self, author ?? undefined) && !isStrange(reader, change.message.id, judging);
};

const namedByTheirLinks = (reader: Reader, writes: ReadonlyArray<OwnWrite>, judging: Judging): ReadonlyArray<OwnWrite> =>
  writes.map((write) => {
    if (write.operation !== "post" || write.message !== undefined || !isTaken(write)) return write;
    const strangers = [...(judging.strangers ?? []), ...writes.flatMap(({ message }) => (message === undefined ? [] : [message]))];
    const linked = toldIn(reader).flatMap(({ event, place }) => (event._tag === "PostLinked" && place >= write.after && event.request === write.request ? [event.posted.id] : []));
    const shown = toldIn(reader).flatMap((told) => (told.change?._tag === "MessageCreated" && "text" in told.change.message && told.change.message.text === write.text && isAbout(reader, write, told, { strangers }) ? [told.change.message.id] : []));
    const id = [...linked, ...shown].find((told) => !isStrange(reader, told, { strangers }));
    return id === undefined ? write : { ...write, message: id, isNamedByItsLink: true };
  });

const isShown = ({ change }: Told) => change?._tag !== "MessageCreated" || change.message.contentState !== "withheld";

const isGapOf = (reader: Reader, { thread, after }: OwnWrite, { event, place }: Told) => place >= after && event._tag === "SyncGap" && event.source === "live" && event.changeKinds.includes("MessageCreated") && event.thread !== undefined && isAt(reader, thread, event.thread);

const isTold = (reader: Reader, write: OwnWrite, judging: Judging) =>
  toldIn(reader).some((told) => (told.event._tag !== "PostUpdated" && isShown(told) && isAbout(reader, write, told, judging)) || (write.operation === "post" && write.at === undefined && isGapOf(reader, write, told)));

export const hiddenWrites = (reader: Reader, writes: ReadonlyArray<OwnWrite>, judging: Judging = {}): ReadonlyArray<string> =>
  writes
    .filter((write) => write.outcome === "Submitted" && write.message !== undefined && !isTold(reader, write, judging))
    .map(({ operation, request, at }) => `${operation} ${request}: ${operation === "post" && at === undefined ? "the service gave it no time, and no live SyncGap of its chat with MessageCreated" : `the service accepted it, and no ${wanted[operation]}`} arrived`);

const shownAs = (told: unknown): string => {
  if (DateTime.isDateTime(told)) return DateTime.formatIso(told);
  return typeof told === "object" && told !== null ? JSON.stringify(told) : String(told);
};

const aSecond = 1000;

const aQuarter = 15 * 60 * aSecond;

const mostAway = 14 * 60 * 60 * aSecond;

const factsOf = (reader: Reader, write: OwnWrite, told: Told, judging: Judging): Readonly<Record<string, Fact>> => {
  const { event, change } = told;
  const isOfTheService = judging.isOfTheService?.(told) === true;
  const { operation, request, self, thread, message, at, expires, began = Infinity, author = self, text, mentions = [], files: sent, isNamedByItsLink = message === undefined } = write;
  const isOne = (kind: Alias["kind"], part: string, right: string): Fact => ({ part, right, isRight: (told) => typeof told === "string" && isSame(reader, kind, right, told) });
  const exactly = (part: string, right: unknown): Fact => ({ part, right: shownAs(right), isRight: (told) => isDeepStrictEqual(told, right) });
  const marks: Fact = {
    part: "mentions",
    right: shownAs(mentions),
    isRight: (told) => {
      const held = told as ReadonlyArray<Mention>;
      const inOrder = (given: ReadonlyArray<Mention>) => given.toSorted((a, b) => a.start - b.start);
      return held.length === mentions.length && inOrder(mentions).every(({ id, kind, ...mention }, index) => {
        const { id: toldId, kind: toldKind, ...others } = inOrder(held)[index] as Mention;
        return toldKind === kind && isDeepStrictEqual(others, mention) && (toldId === id || (kind === "user" && isSame(reader, "person", id, toldId)));
      });
    },
  };
  const nothing = (part: string): Fact => ({ part, right: "nothing", isRight: () => false });
  const whatever = (part: string): Fact => ({ part, right: "anything", isRight: () => true });
  const isOfTheClock = (time: DateTime.DateTime) => {
    const away = Math.round((DateTime.toEpochMillis(time) - Date.now()) / aQuarter) * aQuarter;
    const shown = DateTime.toEpochMillis(time) - (Math.abs(away) <= mostAway ? away : 0);
    return shown >= Math.floor(began / 1000) * 1000 - aSecond && shown <= Date.now() + aSecond;
  };
  const isUntimed = operation !== "post" && at === undefined && judging.isWithout?.("edits without a time") === true;
  const time: Fact = {
    part: "time",
    right: at ?? (operation === "post" ? "a time of the service" : "nothing"),
    isRight: (held) => {
      if (!DateTime.isDateTime(held)) return false;
      if (at !== undefined) return DateTime.formatIso(held) === at;
      if (operation === "post") return event._tag === "PostLinked" ? isNamedByItsLink : !isOfTheClock(held);
      return isUntimed || (isOfTheService && !isOfTheClock(held));
    },
  };
  const chat: Fact = { part: "chat", right: shownAs(reader.address(thread)), isRight: (told) => isAt(reader, thread, told as ThreadAddress) };
  const occurrence: Fact = {
    part: "occurrence",
    right: "the id of this event alone",
    isRight: (told) => {
      const isOfTheMessage = operation !== "post" && typeof told === "string" && isSame(reader, "message", message, told);
      return !isOfTheMessage && change !== undefined && toldIn(reader).every((other) => other.change === undefined || other.change.occurrence !== told || isOneEvent(reader, other.change, change));
    },
  };
  const person = (right: string | null): Fact => (right === null ? whatever("author") : isOne("person", "author", right));
  const state = expires === undefined ? "normal" : "expiring";
  const files: Fact = {
    part: "files",
    right: sent === undefined ? "anything" : shownAs(sent),
    isRight: (told) => {
      const held = told as ReadonlyArray<Attachment>;
      const agrees = (one: string | number | undefined, other: string | number | undefined) => one === undefined || other === undefined || one === other;
      if (new Set(held.map(({ id }) => id)).size < held.length) return false;
      return sent === undefined || (held.length === sent.length && held.every(({ name, size, contentType }, index) => agrees(name, sent[index]?.name) && agrees(size, sent[index]?.size) && (judging.isWithout?.("file types") === true || agrees(contentType, sent[index]?.contentType))));
    },
  };
  const postIn = (at: string): Readonly<Record<string, Fact>> => ({
    [`${at}.id`]: message === undefined ? { part: "id", right: "an id that no other message has", isRight: (told) => typeof told === "string" && !isStrange(reader, told, judging) } : isOne("message", "id", message),
    [`${at}.thread`]: chat,
    [`${at}.timestamp`]: time,
    [`${at}.contentState`]: exactly("state", state),
    [`${at}.expiresAt`]: expires?.until === undefined ? nothing("end") : { part: "end", right: expires.until, isRight: (told) => DateTime.isDateTime(told) && DateTime.formatIso(told) === expires.until },
    [`${at}.authorId`]: person(self),
  });
  const changed = {
    [`${change?._tag}.occurrence`]: occurrence,
    "Batch.source": { part: "source", right: "live or repair", isRight: (held: unknown) => held !== "history" || isOfTheService },
    "Batch.request": isOfTheService ? whatever("history request") : nothing("history request"),
  };
  if (event._tag === "PostLinked") return { "PostLinked.request": exactly("request", request), ...postIn("PostLinked.posted") };
  if (event._tag === "PostUpdated") {
    return {
      "PostUpdated.update.request": exactly("request", request),
      "PostUpdated.update.messageId": message === undefined ? nothing("message") : isOne("message", "message", message),
      "PostUpdated.update.thread": chat,
      "PostUpdated.update.state": isTaken(write) ? exactly("state", "accepted") : write.outcome === "Rejected" ? exactly("state", "refused") : nothing("state"),
      "PostUpdated.update.upTo": nothing("upTo"),
      "PostUpdated.update.timestamp": { part: "time", right: "a time of the service", isRight: (held) => DateTime.isDateTime(held) && !isOfTheClock(held) },
      "PostUpdated.update.recipient": { part: "recipient", right: (judging.recipients ?? []).join(" or ") || "nothing", isRight: (told) => typeof told === "string" && (judging.recipients ?? []).some((one) => isSame(reader, "person", one, told)) },
    };
  }
  if (change?._tag === "MessageCreated") {
    return {
      ...changed,
      "MessageCreated.timestamp": time,
      ...postIn("MessageCreated.message"),
      "MessageCreated.message.author.id": person(self),
      "MessageCreated.message.author.isSelf": exactly("isSelf", true),
      "MessageCreated.message.text": text === undefined ? whatever("text") : exactly("text", text),
      "MessageCreated.message.mentions": marks,
      "MessageCreated.message.replyTo": nothing("reply"),
      "MessageCreated.message.attachments": files,
    };
  }
  const kind = operation === "edit" ? "MessageEdited" : "MessageDeleted";
  return {
    ...changed,
    [`${kind}.messageId`]: isOne("message", "id", message ?? ""),
    [`${kind}.thread`]: chat,
    [`${kind}.authorId`]: person(author),
    [`${kind}.timestamp`]: time,
    ...(operation === "edit" ? { "MessageEdited.content.text": text === undefined ? whatever("text") : exactly("text", text), "MessageEdited.content.mentions": marks, "MessageEdited.content.attachments": exactly("files", []) } : {}),
  };
};

const isGroup = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value) && !DateTime.isDateTime(value);

const wrongParts = (facts: Readonly<Record<string, Fact>>, value: unknown, at: string): ReadonlyArray<string> => {
  if (value === undefined || open.has(at)) return [];
  const fact = facts[at];
  if (fact === undefined && isGroup(value)) return Object.entries(value).flatMap(([name, held]) => (name === "_tag" ? [] : wrongParts(facts, held, `${at}.${name}`)));
  if (fact?.isRight(value) === true) return [];
  const right = fact?.right ?? "nothing";
  return [`the bridge told the ${fact?.part ?? at} ${shownAs(value)}, and only ${right} is right`];
};

const wrongFacts = (reader: Reader, write: OwnWrite, told: Told, judging: Judging): ReadonlyArray<string> => {
  const { event, change } = told;
  const facts = factsOf(reader, write, told, judging);
  const wrong = change === undefined ? wrongParts(facts, event, event._tag) : [...(event._tag === "Batch" ? [...wrongParts(facts, event.source, "Batch.source"), ...wrongParts(facts, event.request, "Batch.request")] : []), ...wrongParts(facts, change, change._tag)];
  return [...(change === undefined || change._tag === "MessageCreated" ? [] : (judging.problemsOf?.(change) ?? [])), ...wrong].map((problem) => `${write.operation} ${write.request}: ${problem}`);
};

export const isOfAWrite = (reader: Reader, writes: ReadonlyArray<OwnWrite>, told: Told, judging: Judging) => namedByTheirLinks(reader, writes, judging).some((write) => isAbout(reader, write, told, judging));

const toldWrongly = (reader: Reader, writes: ReadonlyArray<OwnWrite>, told: Told, judging: Judging): ReadonlyArray<string> => {
  const about = writes.filter((write) => isAbout(reader, write, told, judging));
  const [first] = about;
  const isOwnMessage = told.change?._tag === "MessageCreated" && first?.message !== undefined;
  if (first === undefined || (!isOwnMessage && judging.isOfTheService?.(told) === true)) return [];
  const right = told.event._tag === "PostUpdated" ? about : about.filter(isTaken);
  if (right.length === 0) return [`${first.operation} ${first.request}: the service did not take it, and the bridge told of it`];
  return right.map((write) => wrongFacts(reader, write, told, judging)).reduce((best, one) => (one.length < best.length ? one : best));
};

export const writeProblems = (reader: Reader, asked: ReadonlyArray<OwnWrite>, judging: Judging = {}): ReadonlyArray<string> => {
  const writes = namedByTheirLinks(reader, asked, judging);
  return [...hiddenWrites(reader, writes, judging), ...toldIn(reader).flatMap((told) => toldWrongly(reader, writes, told, judging))];
};

const kinds = { id: "message", messageId: "message", thread: "thread", authorId: "person" } as const;

const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const isText = Schema.is(Schema.String);

export const withWantedIds = (reader: Joined, wantedOne: Schema.Json | undefined, held: Schema.Json): Schema.Json => {
  if (!isObject(wantedOne) || !isObject(held)) return held;
  const same = Object.entries(kinds).flatMap(([field, kind]) => {
    const [right, told] = [wantedOne[field], held[field]];
    return isText(right) && isText(told) && isSame(reader, kind, right, told) ? [[field, right]] : [];
  });
  const [chat, toldChat] = [wantedOne["thread"], held["thread"]];
  const isSameChat = isObject(chat) && isObject(toldChat) && isText(chat["id"]) && isText(toldChat["id"]) && isSame(reader, "thread", chat["id"], toldChat["id"]);
  const [author, told] = [wantedOne["author"], held["author"]];
  const isSameAuthor = isObject(author) && isObject(told) && isText(author["id"]) && isText(told["id"]) && isSame(reader, "person", author["id"], told["id"]);
  return { ...held, ...Object.fromEntries(same), ...(isSameChat ? { thread: { ...toldChat, id: chat["id"] } } : {}), ...(isSameAuthor ? { author: { ...told, id: author["id"] } } : {}) };
};
