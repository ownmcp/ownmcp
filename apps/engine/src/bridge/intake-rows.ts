import { type Capabilities, type ChangeKind, rowEntities } from "@ownmcp.dev/bridge-sdk/capabilities";
import { type BatchSource, type BridgeEvent, type Change, ThreadInfo } from "@ownmcp.dev/bridge-sdk/connect";
import { type Alias, MessageId, Person, PersonId, type ThreadAddress, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import type { BridgeAttachment } from "@ownmcp.dev/bridge-sdk/media";
import { Mention, Message, ReplyTo, validMentions } from "@ownmcp.dev/bridge-sdk/message";
import type { PostContent, Posted } from "@ownmcp.dev/bridge-sdk/post";
import type { Attribution } from "@ownmcp.dev/contracts/result";
import { mirrorScope } from "@ownmcp.dev/core/mirror-pages";
import type { Change as EntityChange, SourceGap } from "@ownmcp.dev/mirror/changelog";
import { type EndedClaim, type Marker, messageEntity, messageScope, type Note, type Recorded, type SavedAlias, type SavedEntity, type Time, type Trace } from "@ownmcp.dev/mirror/intake";
import { DateTime, Equal, Schema } from "effect";
import { ChatMessage } from "effect/chat";

type Named<Tag extends Change["_tag"]> = Extract<Change, { readonly _tag: Tag }>;

const SavedTime = Schema.NullOr(Schema.DateTimeUtcFromString);

const Reaction = Schema.Struct({ userId: Schema.NullOr(PersonId), emoji: Schema.String });

type Reaction = typeof Reaction.Type;

const added = { reactions: Schema.Array(Reaction), editedAt: SavedTime, filesAt: SavedTime, kept: Schema.optionalKey(Schema.Array(Schema.Literals(["text", "files"]))) };

const attachments = Schema.Array(ChatMessage.Attachment);

const [Normal, Expiring, Hidden] = Message.members;

const MessageBody = Schema.Union([Schema.Struct({ ...Normal.fields, attachments, ...added }), Schema.Struct({ ...Expiring.fields, ...added }), Schema.Struct({ ...Hidden.fields, ...added })]);

type SavedBody = typeof MessageBody.Type;

type Readable = Omit<Extract<SavedBody, { readonly contentState: "normal" }>, "attachments"> & { readonly attachments: ReadonlyArray<BridgeAttachment> };

export type MessageBody = Exclude<SavedBody, { readonly contentState: "normal" }> | Readable;

type Emptied = { readonly contentState: "view_once" } | { readonly contentState: "expiring"; readonly expiresAt?: DateTime.Utc };

const ThreadBody = Schema.Struct({ ...ThreadInfo.fields, updatedAt: SavedTime });

const PersonBody = Schema.Struct({ ...Person.fields, updatedAt: SavedTime });

const RowBody = Schema.Struct({ entity: Schema.String, key: Schema.String, row: Schema.Json, attachments: Schema.optionalKey(attachments), updatedAt: SavedTime });

const SavedPost = Schema.fromJsonString(Schema.Struct({ text: Schema.String, mentions: Schema.Array(Mention), replyTo: Schema.optionalKey(ReplyTo), attachments }));

const encodePost = Schema.encodeSync(SavedPost);

const decodePost = Schema.decodeUnknownSync(SavedPost);

const encodeMessage = Schema.encodeSync(Schema.fromJsonString(MessageBody));

const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(MessageBody));

const encodeThread = Schema.encodeSync(Schema.fromJsonString(ThreadBody));

const decodeThread = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadBody));

const encodePerson = Schema.encodeSync(Schema.fromJsonString(PersonBody));

const encodeRow = Schema.encodeSync(Schema.fromJsonString(RowBody));

const decodeUpdated = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ updatedAt: SavedTime })));

const decodeMessageEntity = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Tuple([MessageId, ThreadId])));

export interface Account {
  readonly platform: string;
  readonly id: string;
  readonly capabilities: Pick<Capabilities, "messageIds" | "operations">;
}

export interface Place {
  readonly id: MessageId;
  readonly thread: ThreadId;
}

export interface MessageRow extends Place {
  readonly number: number;
  readonly body: MessageBody | null;
  readonly isPost: boolean;
  readonly savedAt: number;
}

type Present<Body extends MessageBody = MessageBody> = MessageRow & { readonly body: Body };

export interface ThingRow {
  readonly kind: string;
  readonly id: string;
  readonly number: number;
  readonly shown: { readonly body: string; readonly updatedAt: Time } | null;
}

export interface Question {
  readonly thread: ThreadId;
  readonly isInDoubt: boolean;
  readonly changed: ReadonlyArray<Place>;
}

export interface Saved {
  readonly messages: ReadonlyMap<string, MessageRow>;
  readonly things: ReadonlyMap<string, ThingRow>;
  readonly markers: ReadonlyMap<string, Marker>;
  readonly traces: ReadonlyMap<string, Trace>;
  readonly aliases: ReadonlyMap<string, SavedAlias>;
  readonly occurrences: ReadonlyMap<string, Recorded>;
  readonly questions: ReadonlyMap<string, Question>;
}

export interface FileList {
  readonly kind: string;
  readonly id: string;
  readonly files: ReadonlyArray<BridgeAttachment> | null;
}

export interface Taken {
  readonly saved: Saved;
  readonly changes: ReadonlyArray<EntityChange>;
  readonly lists: ReadonlyArray<FileList>;
  readonly gaps: ReadonlyArray<SourceGap>;
  readonly notes: ReadonlyArray<Note>;
  readonly ended: ReadonlyArray<EndedClaim>;
  readonly leaving: number;
  readonly at: number;
  readonly posts: ReadonlyArray<EntityChange>;
  readonly emptied: ReadonlyArray<string>;
  readonly joined: ReadonlyArray<string>;
}

export interface Arrival {
  readonly source: BatchSource;
  readonly request?: string | undefined;
  readonly at: number;
}

interface Draft extends Saved {
  readonly messages: Map<string, MessageRow>;
  readonly things: Map<string, ThingRow>;
  readonly markers: Map<string, Marker>;
  readonly traces: Map<string, Trace>;
  readonly aliases: Map<string, SavedAlias>;
  readonly occurrences: Map<string, Recorded>;
  readonly questions: Map<string, Question>;
  readonly at: number;
  readonly changes: Array<EntityChange>;
  readonly lists: Array<FileList>;
  readonly gaps: Array<SourceGap>;
  readonly notes: Array<Note>;
  readonly ended: Array<EndedClaim>;
  leaving: number;
  readonly posts: Map<string, EntityChange>;
  readonly emptied: Set<string>;
  readonly joined: Set<string>;
}

interface Thing {
  readonly kind: string;
  readonly id: string;
  readonly text: string;
  readonly files?: ReadonlyArray<BridgeAttachment> | undefined;
  readonly bodyOf: (id: string) => string;
}

const revisionEpoch = "bridge";

export const postSource = "post";

const nobody: Attribution = { author: null };

const keyOf = (...parts: ReadonlyArray<string>) => JSON.stringify(parts);

const traceKey = ({ what, id, thread, author }: Trace) => keyOf(what, id, thread, author);

const later = (one: Time, other: Time): Time => (one === null ? other : other === null ? one : DateTime.max(one, other));

const isOlder = (time: Time | undefined, saved: Time) => time !== undefined && time !== null && saved !== null && DateTime.isLessThan(time, saved);

const isPresent = (row: MessageRow): row is Present => row.body !== null;

const isReadable = (row: MessageRow): row is Present<Readable> => row.body?.contentState === "normal";

const emptiedAs = (body: Message | MessageBody): Emptied | undefined => {
  if (body.contentState === "view_once") return { contentState: "view_once" };
  if (body.contentState !== "expiring") return undefined;
  return { contentState: "expiring", ...(body.expiresAt === undefined ? {} : { expiresAt: body.expiresAt }) };
};

const authorOf = (message: Message | MessageBody): PersonId | null => (message.contentState === "normal" ? message.author.id : (message.authorId ?? null));

const attributionOf = (body: MessageBody): Attribution => {
  const id = authorOf(body);
  return id === null ? nobody : { author: { id, name: body.contentState === "normal" ? (body.author.name ?? null) : null } };
};

const stringsIn = (value: Schema.Json): ReadonlyArray<string> => {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(stringsIn) : [];
};

const decodedMessage = ({ id: entity, number, body, source, savedAt = 0 }: SavedEntity): MessageRow => {
  const [id, thread] = decodeMessageEntity(entity);
  return { id, thread, number, body: body === null ? null : decodeMessage(body), isPost: source === postSource, savedAt };
};

const decodedThing = ({ kind, id, number, body }: SavedEntity): ThingRow => ({ kind, id, number, shown: body === null ? null : { body, updatedAt: decodeUpdated(body).updatedAt } });

export const savedOf = ({
  entities = [],
  markers = [],
  traces = [],
  aliases = [],
  occurrences = [],
  questions = [],
}: {
  readonly entities?: Iterable<SavedEntity>;
  readonly markers?: Iterable<Marker>;
  readonly traces?: Iterable<Trace>;
  readonly aliases?: Iterable<SavedAlias>;
  readonly occurrences?: Iterable<readonly [string, Recorded]>;
  readonly questions?: Iterable<readonly [string, Question]>;
}): Saved => {
  const all = [...entities];
  return {
    messages: new Map(all.filter(({ kind }) => kind === "message").map((entity) => [entity.id, decodedMessage(entity)])),
    things: new Map(all.filter(({ kind }) => kind !== "message").map((entity) => [keyOf(entity.kind, entity.id), decodedThing(entity)])),
    markers: new Map([...markers].map((marker) => [keyOf(marker.kind, marker.id), marker])),
    traces: new Map([...traces].map((trace) => [traceKey(trace), trace])),
    aliases: new Map([...aliases].map((alias) => [keyOf(alias.kind, alias.id), alias])),
    occurrences: new Map(occurrences),
    questions: new Map(questions),
  };
};

const drafted = (saved: Saved, at: number): Draft => ({
  messages: new Map(saved.messages),
  things: new Map(saved.things),
  markers: new Map(saved.markers),
  traces: new Map(saved.traces),
  aliases: new Map(saved.aliases),
  occurrences: new Map(saved.occurrences),
  questions: new Map(saved.questions),
  at,
  changes: [],
  lists: [],
  gaps: [],
  notes: [],
  ended: [],
  leaving: 0,
  posts: new Map(),
  emptied: new Set(),
  joined: new Set(),
});

const takenOf = ({ changes, lists, gaps, notes, ended, leaving, at, posts, emptied, joined, ...saved }: Draft): Taken => ({ saved, changes, lists, gaps, notes, ended, leaving, at, posts: [...posts.values()], emptied: [...emptied], joined: [...joined] });

const groupOf = (saved: Saved, kind: Alias["kind"], id: string) => saved.aliases.get(keyOf(kind, id))?.group ?? id;

const sameAs = (saved: Saved, kind: Alias["kind"], id: string) => {
  if (!saved.aliases.has(keyOf(kind, id))) return (other: string) => other === id;
  const group = groupOf(saved, kind, id);
  return (other: string) => other === id || groupOf(saved, kind, other) === group;
};

const isPerson = (saved: Saved, one: string | null, other: string | null) => one !== null && other !== null && sameAs(saved, "person", one)(other);

const isOther = (saved: Saved, one: string | null, other: string | null) => one !== null && other !== null && !isPerson(saved, one, other);

const isWriter = (saved: Saved, row: Present, author: string) => isPerson(saved, authorOf(row.body), author) || (authorOf(row.body) === null && !isReadable(row));

type Version = Pick<Present, "isPost"> & { readonly body: Message | MessageBody };

const saysIsSelf = ({ body }: Version) => (body.contentState === "normal" ? body.author.isSelf : null);

const isSameWriter = (saved: Saved, one: Version, other: Version) => {
  if (one.isPost || other.isPost) {
    const sides = [one, other].map((version) => version.isPost || saysIsSelf(version));
    if (sides.includes(false)) return false;
    if (sides.every((isSelf) => isSelf === true)) return true;
  }
  return !isOther(saved, authorOf(one.body), authorOf(other.body));
};

const isInSeveralChats = (saved: Saved, threads: ReadonlyArray<string>) => {
  const [first] = threads;
  return first !== undefined && !threads.every(sameAs(saved, "thread", first));
};

const rowsNamed = (saved: Saved, id: string) => {
  const isSame = sameAs(saved, "message", id);
  return [...saved.messages.values()].filter((row) => isSame(row.id));
};

const isAmbiguous = (saved: Saved, { id, thread }: { readonly id: string; readonly thread: string }) =>
  saved.aliases.has(keyOf("message", id)) && isInSeveralChats(saved, [thread, ...rowsNamed(saved, id).map((row) => row.thread)]);

const isAt = (saved: Saved, place: { readonly id: string; readonly thread: string }) => {
  const isId = isAmbiguous(saved, place) ? (id: string) => id === place.id : sameAs(saved, "message", place.id);
  const isThread = sameAs(saved, "thread", place.thread);
  return ({ id, thread }: { readonly id: string; readonly thread: string }) => isId(id) && (thread === "" || isThread(thread));
};

const messagesAt = (saved: Saved, place: Place) => [...saved.messages.values()].filter(isAt(saved, place));

const thingsAt = (saved: Saved, kind: string, id: string) => {
  const isId = kind === "thread" || kind === "person" ? sameAs(saved, kind, id) : (other: string) => other === id;
  return [...saved.things.values()].filter((row) => row.kind === kind && isId(row.id));
};

const everyIdOf = (saved: Saved, thread: string) => {
  const isThread = sameAs(saved, "thread", thread);
  return [...new Set([thread, ...[...saved.aliases.values()].filter(({ kind, id }) => kind === "thread" && isThread(id)).map(({ id }) => id)])];
};

const boundOf = (saved: Saved, thread: string) => {
  const isThread = sameAs(saved, "thread", thread);
  return [...saved.markers.values()].reduce<Time>((bound, { kind, id, through }) => (kind === "thread" && isThread(id) ? later(bound, through) : bound), null);
};

const isWithin = (time: DateTime.Utc, bound: Time) => bound !== null && DateTime.isLessThanOrEqualTo(time, bound);

const isOlderBound = (own: Time, bound: Time) => bound !== null && (own === null || DateTime.isLessThan(own, bound));

const tracesAt = (saved: Saved, what: Trace["what"], place: Place) => {
  const isHere = isAt(saved, place);
  return [...saved.traces.values()].filter((trace) => trace.what === what && isHere(trace));
};

const isTraced = (saved: Saved, place: Place, author: string | null) => tracesAt(saved, "deleted", place).some((trace) => trace.author === "" || isPerson(saved, trace.author, author));

const isDeleted = (saved: Saved, place: Place, time: DateTime.Utc, author: string | null) => isWithin(time, boundOf(saved, place.thread)) || isTraced(saved, place, author);

const besideIn = (saved: Saved, place: Place, author: string | null) => {
  if (!isAmbiguous(saved, place)) return { rows: [], traces: [] };
  const [isId, isThread] = [sameAs(saved, "message", place.id), sameAs(saved, "thread", place.thread)];
  const isBeside = ({ id, thread }: { readonly id: string; readonly thread: string }) => id !== place.id && isId(id) && (thread === "" || isThread(thread));
  return {
    rows: [...saved.messages.values()].filter(isPresent).filter((row) => isBeside(row) && !isOther(saved, authorOf(row.body), author)),
    traces: [...saved.traces.values()].filter((trace) => isBeside(trace) && (trace.author === "" || !isOther(saved, trace.author, author))),
  };
};

const isDeletedUnderOtherId = (saved: Saved, place: Place, author: string | null) => besideIn(saved, place, author).traces.some(({ what }) => what === "deleted");

const withoutLocators = (files: ReadonlyArray<BridgeAttachment>): ReadonlyArray<BridgeAttachment> => files.map(({ locator: _, ...file }) => file);

export const withoutPlaces = (message: Message): Message => (message.contentState === "normal" ? { ...message, attachments: withoutLocators(message.attachments) } : message);

const contentOf = (body: MessageBody) => (body.contentState === "normal" ? { text: body.text, files: withoutLocators(body.attachments), reactions: body.reactions } : "gone");

const hasContent = (before: MessageBody | null | undefined, after: MessageBody) => before !== undefined && before !== null && before.contentState === after.contentState && Equal.equals(contentOf(before), contentOf(after));

const isChangedUnderOtherId = (saved: Saved, row: Present) => {
  const { rows, traces } = besideIn(saved, row, authorOf(row.body));
  return traces.length > 0 || (row.body.contentState !== "withheld" && rows.some(({ body }) => body.contentState !== "withheld" && !Equal.equals(contentOf(body), contentOf(row.body))));
};

const isUnclear = (saved: Saved, place: Place, author: string | null) => (author === null && tracesAt(saved, "deleted", place).length > 0) || isDeletedUnderOtherId(saved, place, author);

const isChangedSince = (saved: Saved, { changed }: Question, place: Place) => changed.some(isAt(saved, place));

const endClaims = (draft: Draft, thread: string | null, at: Time = null) => {
  const isThread = thread === null ? () => true : sameAs(draft, "thread", thread);
  draft.ended.push({ threads: thread === null ? null : everyIdOf(draft, thread), at });
  if (at !== null) return;
  for (const [request, question] of draft.questions) if (isThread(question.thread)) draft.questions.set(request, { ...question, isInDoubt: true });
};

interface Lost {
  readonly from?: string;
  readonly to?: string;
  readonly epoch?: string;
}

const recordGap = (draft: Draft, scope: string | null, kinds: ReadonlyArray<string>, { from, to, epoch = "" }: Lost = {}) => {
  const gap = { scope, epoch, start: from ?? null, end: to ?? null, noticedAt: draft.at, kinds };
  if (!draft.gaps.some((other) => Equal.equals(other, gap))) draft.gaps.push(gap);
};

const loseIn = (draft: Draft, thread: string | null, kinds: ReadonlyArray<string>, range?: Lost) => {
  if (thread === null) recordGap(draft, null, kinds, range);
  else for (const kind of kinds) recordGap(draft, kind === "message" ? messageScope(thread) : mirrorScope(kind), [kind], range);
  if (kinds.includes("message")) endClaims(draft, thread);
};

const loseThing = (draft: Draft, kind: string) => recordGap(draft, mirrorScope(kind), [kind]);

const revisionOf = (number: number) => ({ epoch: revisionEpoch, number });

const writeMessage = (draft: Draft, { id, thread }: Place, body: MessageBody | null, isPost = false) => {
  const entity = messageEntity(id, thread);
  const before = draft.messages.get(entity);
  const number = (before?.number ?? 0) + 1;
  const arrivedAt = Math.max(draft.at, before?.savedAt ?? 0);
  draft.messages.set(entity, { id, thread, number, body, isPost, savedAt: arrivedAt });
  if (before !== undefined && isReadable(before) && (body?.contentState !== "normal" || body.text !== before.body.text)) draft.leaving += 1;
  const files = body?.contentState === "normal" ? body.attachments : [];
  if (body === null || files.length > 0 || (before !== undefined && isReadable(before) && before.body.attachments.length > 0)) draft.lists.push({ kind: "message", id: entity, files: body === null ? null : files });
  const shared = { kind: "message", id: entity, scope: messageScope(thread), arrivedAt, revision: revisionOf(number) };
  const change: EntityChange = body === null ? { ...shared, removed: true } : { ...shared, removed: false, body: encodeMessage(body), attribution: attributionOf(body), text: body.contentState === "normal" ? body.text : "" };
  draft.changes.push(change);
  if (isPost) draft.posts.set(entity, { ...change, revision: { epoch: postSource, number } });
  else draft.posts.delete(entity);
};

const writeThing = (draft: Draft, kind: string, id: string, shown: { readonly body: string; readonly text: string; readonly files?: ReadonlyArray<BridgeAttachment> | undefined } | null) => {
  const key = keyOf(kind, id);
  const before = draft.things.get(key);
  const number = (before?.number ?? 0) + 1;
  if (before !== undefined && before.shown !== null && shown?.text !== "") draft.leaving += 1;
  draft.things.set(key, { kind, id, number, shown: shown === null ? null : { body: shown.body, updatedAt: decodeUpdated(shown.body).updatedAt } });
  if (shown === null || shown.files !== undefined) draft.lists.push({ kind, id, files: shown?.files ?? null });
  const shared = { kind, id, scope: mirrorScope(kind), arrivedAt: draft.at, revision: revisionOf(number) };
  draft.changes.push(shown === null ? { ...shared, removed: true } : { ...shared, removed: false, body: shown.body, attribution: nobody, text: shown.text });
};

const saveMarker = (draft: Draft, kind: string, id: string, part: Partial<Pick<Marker, "removedAt" | "isUnsure" | "through">>) => {
  const key = keyOf(kind, id);
  const marker = { kind, id, removedAt: null, isUnsure: false, through: null, ...draft.markers.get(key), ...part };
  draft.markers.set(key, marker);
  draft.notes.push({ _tag: "MarkerSaved", marker });
};

const saveTrace = (draft: Draft, trace: Trace) => {
  draft.traces.set(traceKey(trace), trace);
  draft.notes.push({ _tag: "TraceSaved", trace });
};

const takeTraces = (draft: Draft, traces: ReadonlyArray<Trace>) => {
  for (const trace of traces) {
    draft.traces.delete(traceKey(trace));
    draft.notes.push({ _tag: "TraceTaken", trace });
  }
};

const settleMissed = (draft: Draft, place: Place, author: string | null, question: Question | undefined) => {
  const reactions = tracesAt(draft, "reaction", place);
  const edits = tracesAt(draft, "missed", place).filter((trace) => trace.author === "" || !isOther(draft, trace.author, author));
  takeTraces(draft, [...reactions, ...edits]);
  if (reactions.length > 0 || (edits.length > 0 && (question === undefined || isChangedSince(draft, question, place)))) loseIn(draft, place.thread, ["message"]);
  return { editedAt: edits.reduce<Time>((latest, trace) => later(latest, trace.editedAt), null), filesAt: edits.reduce<Time>((latest, trace) => later(latest, trace.filesAt), null) };
};

const isUnread = (rows: ReadonlyArray<MessageRow>) => !rows.some(isReadable) && (rows.length === 0 || rows.some(({ body }) => body?.contentState === "withheld"));

const emptyText = (draft: Draft, rows: ReadonlyArray<Present>, emptied: Emptied) => {
  for (const { id, thread, body } of rows) {
    const authorId = authorOf(body);
    endClaims(draft, thread, body.timestamp);
    writeMessage(draft, { id, thread }, null);
    writeMessage(draft, { id, thread }, { id, thread: body.thread, timestamp: body.timestamp, ...(authorId === null ? {} : { authorId }), ...emptied, reactions: [], editedAt: body.editedAt, filesAt: body.filesAt });
  }
};

const replacePost = (draft: Draft, rows: ReadonlyArray<Present>, message: Message, question: Question | undefined) => {
  const isNewest = question !== undefined && !question.isInDoubt && !isChangedSince(draft, question, { id: message.id, thread: message.thread.id });
  const emptied = [message, ...rows.map(({ body }) => body)].map(emptiedAs).find((state) => state !== undefined);
  if (emptied !== undefined) endClaims(draft, message.thread.id, message.timestamp);
  const readable = rows.find(isReadable)?.body;
  for (const row of rows) {
    const { body } = row;
    const before = body.contentState === "normal" ? body : readable;
    const { editedAt, filesAt } = before ?? body;
    const shared = { id: body.id, thread: body.thread, timestamp: message.timestamp, editedAt, filesAt };
    const author = authorOf(message) ?? authorOf(body);
    if (emptied !== undefined) {
      writeMessage(draft, row, null);
      writeMessage(draft, row, { ...shared, ...(author === null ? {} : { authorId: author }), ...emptied, reactions: [] });
      continue;
    }
    if (message.contentState !== "normal") continue;
    const stays = (part: "text" | "files") => before !== undefined && !isNewest && before.kept?.includes(part) === true;
    if (before !== body && stays("files")) loseIn(draft, row.thread, ["message"]);
    writeMessage(draft, row, {
      ...message,
      ...shared,
      author: { ...message.author, id: author },
      reactions: readable?.reactions ?? [],
      ...(before !== undefined && stays("text") ? { text: before.text, mentions: before.mentions } : {}),
      ...(before !== undefined && stays("files") ? { attachments: before.attachments } : {}),
    });
  }
};

const created = (draft: Draft, message: Message, request: string | undefined, isPost: boolean) => {
  const place = { id: message.id, thread: message.thread.id };
  const author = authorOf(message);
  const version = { body: message, isPost };
  const all = messagesAt(draft, place);
  const present = all.filter(isPresent);
  const rows = present.filter((row) => isSameWriter(draft, row, version));
  if (isDeleted(draft, place, message.timestamp, author)) {
    for (const row of rows) if (row.isPost) writeMessage(draft, row, null);
    return;
  }
  const leaveOut = () => loseIn(draft, place.thread, ["message"]);
  if (isUnclear(draft, place, author)) return leaveOut();
  if (isPost && all.length > 0 && present.length === 0) return;
  if (rows.length === 0 && present.some(({ id, thread }) => id === place.id && thread === place.thread)) return leaveOut();
  const saved = rows.find(isReadable) ?? rows[0];
  if (isPost && message.contentState === "normal" && saved !== undefined && isReadable(saved)) return;
  if (!isPost && message.contentState !== "withheld" && rows.some((row) => row.isPost)) return replacePost(draft, rows, message, request === undefined ? undefined : draft.questions.get(request));
  if (message.contentState !== "normal" && !(message.contentState === "withheld" && saved !== undefined && isReadable(saved))) endClaims(draft, place.thread, message.timestamp);
  const question = request === undefined ? undefined : draft.questions.get(request);
  if (saved === undefined) {
    const times = message.contentState === "normal" ? settleMissed(draft, place, author, question) : { editedAt: null, filesAt: null };
    return writeMessage(draft, place, { ...message, reactions: [], ...times }, isPost);
  }
  if (emptiedAs(saved.body) !== undefined) return;
  if (message.contentState !== "normal") {
    const emptied = emptiedAs(message);
    return emptied === undefined ? undefined : emptyText(draft, rows, emptied);
  }
  const { text, attachments: files } = message;
  const filled = ({ body }: Present): Readable => ({
    ...message,
    id: body.id,
    thread: body.thread,
    timestamp: body.timestamp,
    author: { ...message.author, id: authorOf(body) ?? (body.contentState === "normal" ? null : author) },
    reactions: body.contentState === "normal" ? body.reactions : saved.body.reactions,
    editedAt: body.editedAt,
    filesAt: body.filesAt,
  });
  const isNamedOnce = rows.some((row) => (authorOf(row.body) === null) !== (author === null) && (authorOf(row.body) !== null || isReadable(row)));
  if (!isReadable(saved)) {
    if (isNamedOnce) return leaveOut();
    const times = settleMissed(draft, place, author, question);
    for (const row of rows) writeMessage(draft, row, { ...filled(row), ...times }, isPost);
    return;
  }
  if (isNamedOnce && rows.some((row) => !isReadable(row) || row.body.text !== text || !Equal.equals(withoutLocators(row.body.attachments), withoutLocators(files)))) return leaveOut();
  if (question === undefined || question.isInDoubt || isChangedSince(draft, question, place)) return;
  for (const row of rows) writeMessage(draft, row, filled(row));
};

const edited = (draft: Draft, { thread: { id: thread }, messageId: id, authorId, content, timestamp }: Named<"MessageEdited">) => {
  const place = { id, thread };
  const all = messagesAt(draft, place);
  const present = all.filter(isPresent);
  const rows = authorId === undefined ? present : present.filter((row) => isWriter(draft, row, authorId));
  if (rows.length < present.length) loseIn(draft, thread, ["message"]);
  if (rows.length === 0 && (present.length > 0 || (authorId === undefined ? all.length > 0 : isTraced(draft, place, authorId)))) return;
  const { text, mentions, attachments: files } = content;
  const time = timestamp ?? null;
  if (isUnread(rows)) {
    const trace: Trace = { what: "missed", id, thread, author: authorId ?? "", editedAt: time, filesAt: files === undefined ? null : time };
    const before = draft.traces.get(traceKey(trace));
    saveTrace(draft, { ...trace, editedAt: later(before?.editedAt ?? null, trace.editedAt), filesAt: later(before?.filesAt ?? null, trace.filesAt) });
  }
  const reached = rows.filter(isReadable);
  const editedAt = reached.reduce<Time>((latest, { body }) => later(latest, body.editedAt), null);
  const filesAt = reached.reduce<Time>((latest, { body }) => later(latest, body.filesAt), null);
  const textPart = isOlder(time, editedAt) ? undefined : { text, mentions, editedAt: later(editedAt, time) };
  const filesPart = files === undefined || isOlder(time, filesAt) ? undefined : { attachments: files, filesAt: later(filesAt, time) };
  if (textPart === undefined && filesPart === undefined) return;
  const brought = [...(textPart === undefined ? [] : ["text" as const]), ...(filesPart === undefined ? [] : ["files" as const])];
  for (const row of reached) writeMessage(draft, row, { ...row.body, ...textPart, ...filesPart, ...(row.isPost ? { kept: [...new Set([...(row.body.kept ?? []), ...brought])] } : {}) }, row.isPost);
  for (const [request, question] of draft.questions) draft.questions.set(request, { ...question, changed: [...question.changed, place] });
};

const reacted = (draft: Draft, change: Named<"ReactionAdded" | "ReactionRemoved">) => {
  const { messageId: id, userId, emoji } = change;
  const place = { id, thread: change.thread.id };
  const rows = messagesAt(draft, place);
  if (isUnread(rows)) saveTrace(draft, { what: "reaction", ...place, author: "", editedAt: null, filesAt: null });
  const isOwn = (one: Reaction) => (one.userId === userId || isPerson(draft, one.userId, userId)) && (emoji === undefined || one.emoji === emoji);
  const own = change._tag === "ReactionAdded" ? [{ userId, emoji: change.emoji }] : [];
  const inOrder = ({ userId: one, emoji: sign }: Reaction) => keyOf(one ?? "", sign);
  for (const row of rows.filter(isReadable)) {
    const reactions = [...row.body.reactions.filter((one) => !isOwn(one)), ...own].toSorted((left, right) => (inOrder(left) < inOrder(right) ? -1 : 1));
    writeMessage(draft, row, { ...row.body, reactions }, row.isPost);
  }
};

const deleted = (draft: Draft, { messageId: id, thread, authorId }: Named<"MessageDeleted">) => {
  const all = thread === undefined ? rowsNamed(draft, id) : messagesAt(draft, { id, thread: thread.id });
  if (thread === undefined && isInSeveralChats(draft, all.map((row) => row.thread))) return loseIn(draft, null, ["message"]);
  saveTrace(draft, { what: "deleted", id, thread: thread?.id ?? "", author: authorId ?? "", editedAt: null, filesAt: null });
  const present = all.filter(isPresent);
  const own = authorId === undefined ? present : present.filter((row) => isWriter(draft, row, authorId));
  if (own.length < present.length) loseIn(draft, thread?.id ?? present[0]?.thread ?? null, ["message"]);
  for (const row of own) writeMessage(draft, row, null);
};

const markedOf = (saved: Saved, rows: ReadonlyArray<ThingRow>) => {
  const marked = rows.map(({ kind, id, shown }) => (shown === null ? saved.markers.get(keyOf(kind, id)) : { removedAt: shown.updatedAt, isUnsure: false }) ?? { removedAt: null, isUnsure: true });
  return { removedAt: marked.reduce<Time>((latest, { removedAt }) => later(latest, removedAt), null), isUnsure: marked.some(({ isUnsure }) => isUnsure) };
};

const isShown = (row: ThingRow): row is ThingRow & { readonly shown: NonNullable<ThingRow["shown"]> } => row.shown !== null;

const updated = (draft: Draft, { kind, id, text, files, bodyOf }: Thing, time: Time, source: BatchSource) => {
  const rows = thingsAt(draft, kind, id);
  const present = rows.filter(isShown);
  const arrives = () => {
    writeThing(draft, kind, id, { body: bodyOf(id), text, files });
    if (draft.markers.has(keyOf(kind, id))) saveMarker(draft, kind, id, { removedAt: null, isUnsure: false });
  };
  if (rows.length === 0) return arrives();
  if (source === "history") return;
  if (present.length > 0) {
    if (present.some(({ shown }) => isOlder(time, shown.updatedAt))) return;
    for (const row of present) writeThing(draft, kind, row.id, { body: bodyOf(row.id), text, files });
    return;
  }
  const { removedAt, isUnsure } = markedOf(draft, rows);
  if (isOlder(time, removedAt)) return;
  if (source === "live" || (time !== null && !isUnsure && isOlder(removedAt, time))) return arrives();
  loseThing(draft, kind);
};

const removed = (draft: Draft, kind: string, id: string, time: Time) => {
  const rows = thingsAt(draft, kind, id);
  const present = rows.filter(isShown);
  if (present.some(({ shown }) => isOlder(time, shown.updatedAt))) return;
  const before = markedOf(draft, rows);
  const marker = { removedAt: later(before.removedAt, time), isUnsure: time === null || (present.length === 0 && before.isUnsure) };
  for (const gone of new Set([...rows.map((row) => row.id), id])) {
    writeThing(draft, kind, gone, null);
    saveMarker(draft, kind, gone, marker);
  }
};

const removeUpTo = (draft: Draft, thread: string, bound: Time) => {
  const isThread = sameAs(draft, "thread", thread);
  for (const row of [...draft.messages.values()]) if (isPresent(row) && isThread(row.thread) && isWithin(row.body.timestamp, bound)) writeMessage(draft, row, null);
};

export const boundIn = ({ lastMessageAt, timestamp }: Named<"ThreadCleared" | "ThreadDeleted">): Time => lastMessageAt ?? timestamp ?? null;

const emptiedChat = (draft: Draft, change: Named<"ThreadCleared" | "ThreadDeleted">) => {
  const thread = change.thread.id;
  const time = change.timestamp ?? null;
  const bound = boundIn(change);
  const keepsSome = change._tag === "ThreadCleared" && change.keepsStarred === true;
  const isNews = change.occurrence === undefined ? keepsSome || bound === null || isOlderBound(boundOf(draft, thread), bound) : !draft.occurrences.has(change.occurrence);
  if (isNews) for (const id of everyIdOf(draft, thread)) draft.emptied.add(id);
  if (keepsSome) return loseIn(draft, thread, ["message"]);
  if (bound === null) return loseIn(draft, thread, change._tag === "ThreadDeleted" ? ["message", "thread"] : ["message"]);
  saveMarker(draft, "thread", thread, { through: later(draft.markers.get(keyOf("thread", thread))?.through ?? null, bound) });
  if (change._tag === "ThreadDeleted") removed(draft, "thread", thread, time);
  removeUpTo(draft, thread, bound);
};

const threadOf = (info: ThreadInfo, updatedAt: Time): Thing => ({
  kind: "thread",
  id: info.thread.id,
  text: [info.name, info.topic].filter((part) => part !== undefined).join("\n"),
  bodyOf: (id) => encodeThread({ ...info, thread: { ...info.thread, id: ThreadId.make(id) }, updatedAt }),
});

const personOf = (person: Person, updatedAt: Time): Thing => ({ kind: "person", id: person.id, text: "", bodyOf: (id) => encodePerson({ ...person, id: PersonId.make(id), updatedAt }) });

const rowOf = ({ entity, key, row, attachments: files }: Named<"RowObserved">, updatedAt: Time): Thing => ({
  kind: entity,
  id: key,
  text: stringsIn(row).join("\n"),
  files: files ?? [],
  bodyOf: () => encodeRow({ entity, key, row, ...(files === undefined ? {} : { attachments: files }), updatedAt }),
});

const arrived = (draft: Draft, message: Message, request: string | undefined, isPost = false) => {
  const place = { id: message.id, thread: message.thread.id };
  const before = new Map(messagesAt(draft, place).map((row) => [messageEntity(row.id, row.thread), row.body]));
  created(draft, message, request, isPost);
  const changed = messagesAt(draft, place).filter(isPresent).filter((row) => !hasContent(before.get(messageEntity(row.id, row.thread)), row.body));
  if (changed.some((row) => isChangedUnderOtherId(draft, row))) loseIn(draft, place.thread, ["message"]);
};

const messageNamedBy = (change: Change) => {
  switch (change._tag) {
    case "MessageEdited":
    case "MessageDeleted":
      return change.thread === undefined ? undefined : { place: { id: change.messageId, thread: change.thread.id }, author: change.authorId ?? null };
    case "ReactionAdded":
    case "ReactionRemoved":
      return { place: { id: change.messageId, thread: change.thread.id }, author: null };
  }
};

const applyChange = (draft: Draft, change: Change, { source, request }: Arrival) => {
  const named = messageNamedBy(change);
  if (named !== undefined && besideIn(draft, named.place, named.author).rows.length > 0) loseIn(draft, named.place.thread, ["message"]);
  const time = change.timestamp ?? null;
  switch (change._tag) {
    case "MessageCreated":
      return arrived(draft, change.message, request);
    case "MessageEdited":
      return edited(draft, change);
    case "MessageDeleted":
      return deleted(draft, change);
    case "ReactionAdded":
    case "ReactionRemoved":
      return reacted(draft, change);
    case "ThreadUpdated":
      return updated(draft, threadOf(change.info, time), time, source);
    case "ThreadCleared":
    case "ThreadDeleted":
      return emptiedChat(draft, change);
    case "PersonUpdated":
      return updated(draft, personOf(change.person, time), time, source);
    case "RowObserved":
      return updated(draft, rowOf(change, time), time, source);
    case "RowRemoved":
      return removed(draft, change.entity, change.key, time);
  }
};

const kindsOf = (kind: ChangeKind, { capabilities }: Account): ReadonlyArray<string> => {
  switch (kind) {
    case "ThreadUpdated":
      return ["thread"];
    case "ThreadDeleted":
      return ["message", "thread"];
    case "PersonUpdated":
      return ["person"];
    case "RowObserved":
    case "RowRemoved":
      return rowEntities(capabilities).toSorted();
    default:
      return ["message"];
  }
};

export const isForeign = (address: ThreadAddress | undefined, { platform, id }: Account) => address !== undefined && (address.platform !== platform || address.account !== id);

export const addressOf = (change: Change) => {
  if ("message" in change) return change.message.thread;
  if ("info" in change) return change.info.thread;
  return "thread" in change ? change.thread : undefined;
};

const breaksContract = (change: Change, account: Account) => {
  if (isForeign(addressOf(change), account)) return true;
  if (change._tag === "MessageDeleted") return change.thread === undefined && account.capabilities.messageIds !== "account";
  return "entity" in change && !rowEntities(account.capabilities).includes(change.entity);
};

const doubtForeignOrHidden = (draft: Draft, { thread, contentState }: Message, request: string) => {
  const question = draft.questions.get(request);
  if (question !== undefined && (contentState !== "normal" || !sameAs(draft, "thread", question.thread)(thread.id))) draft.questions.set(request, { ...question, isInDoubt: true });
};

const recordOccurrence = (draft: Draft, { _tag, occurrence }: Change, recorded: Recorded | undefined, from: number) => {
  if (occurrence === undefined || recorded === "committed") return;
  const carrier = _tag === "ThreadCleared" || _tag === "ThreadDeleted" ? from : draft.changes.length - 1;
  const change = draft.changes.length === from ? undefined : draft.changes[carrier];
  if (change === undefined) {
    if (recorded === "left") return;
    draft.occurrences.set(occurrence, "left");
    draft.notes.push({ _tag: "OccurrenceLeft", occurrence });
    return;
  }
  draft.changes[carrier] = { ...change, occurrence };
  draft.occurrences.set(occurrence, "committed");
  if (recorded === "left") draft.notes.push({ _tag: "OccurrenceCommitted", occurrence });
};

const takeInto = (draft: Draft, account: Account, change: Change, arrival: Arrival) => {
  const recorded = change.occurrence === undefined ? undefined : draft.occurrences.get(change.occurrence);
  if (recorded !== undefined && arrival.source !== "repair") return;
  if (change._tag === "MessageCreated" && arrival.request !== undefined) doubtForeignOrHidden(draft, change.message, arrival.request);
  const from = draft.changes.length;
  if (breaksContract(change, account)) loseIn(draft, null, kindsOf(change._tag, account));
  else applyChange(draft, change, arrival);
  recordOccurrence(draft, change, recorded, from);
};

export const takeChanges = (account: Account, saved: Saved, changes: ReadonlyArray<Change>, arrival: Arrival, most = Number.POSITIVE_INFINITY, mostLeaving = Number.POSITIVE_INFINITY): Taken & { readonly used: number } => {
  const draft = drafted(saved, arrival.at);
  let used = 0;
  for (const change of changes) {
    if (draft.changes.length >= most || draft.leaving >= mostLeaving) break;
    takeInto(draft, account, change, arrival);
    used += 1;
  }
  return { ...takenOf(draft), used };
};

export const takeChange = (account: Account, saved: Saved, change: Change, arrival: Arrival): Taken => takeChanges(account, saved, [change], arrival);

const kindsOfAll = (kinds: ReadonlyArray<ChangeKind>, account: Account) => [...new Set(kinds.flatMap((kind) => kindsOf(kind, account)))].toSorted();

export const takeLoss = (account: Account, saved: Saved, changeKinds: ReadonlyArray<ChangeKind>, at: number, lost?: { readonly from: string; readonly epoch: string }): Taken => {
  const draft = drafted(saved, at);
  loseIn(draft, null, kindsOfAll(changeKinds, account), lost);
  return takenOf(draft);
};

export const postContentOf = ({ text, mentions = [], replyTo, files = [] }: PostContent) => {
  const words = text.toWellFormed();
  return encodePost({ text: words, mentions: validMentions(words, mentions), ...(replyTo === undefined ? {} : { replyTo }), attachments: files.map(({ name, contentType, size }, index) => ({ id: `own-${index + 1}`, name, contentType, size })) });
};

export const messageOfPost = ({ id, thread, timestamp, authorId, contentState, expiresAt }: Posted, content: string): Message => {
  const shared = { id, thread, timestamp };
  if (contentState === "expiring") return { ...shared, contentState, ...(authorId === null ? {} : { authorId }), ...(expiresAt === undefined ? {} : { expiresAt }) };
  return { ...shared, contentState, author: { id: authorId, isSelf: true }, ...decodePost(content) };
};

export const takePost = (saved: Saved, message: Message, at: number): Taken => {
  const draft = drafted(saved, at);
  arrived(draft, message, undefined, true);
  return takenOf(draft);
};

export const takeLostPosts = (saved: Saved, threads: Iterable<string>, at: number): Taken => {
  const draft = drafted(saved, at);
  for (const thread of threads) loseIn(draft, thread, ["message"]);
  return takenOf(draft);
};

export const takeGap = (account: Account, saved: Saved, { thread, changeKinds, range }: Extract<BridgeEvent, { readonly _tag: "SyncGap" }>, at: number): Taken => {
  const draft = drafted(saved, at);
  loseIn(draft, thread === undefined || isForeign(thread, account) ? null : thread.id, kindsOfAll(changeKinds, account), range);
  return takenOf(draft);
};

const mergePost = (draft: Draft, { body: post }: Present, row: Present) => {
  const { body } = row;
  const emptied = emptiedAs(post);
  if (emptied !== undefined) return isReadable(row) ? emptyText(draft, [row], emptied) : undefined;
  if (post.contentState !== "normal" || body.contentState !== "normal") return;
  const { kept = [] } = post;
  const isEditedTwice = kept.length > 0 && (body.editedAt !== null || body.filesAt !== null);
  if (isEditedTwice || kept.includes("files") || !Equal.equals(body.reactions, post.reactions)) loseIn(draft, row.thread, ["message"]);
  const textPart = kept.includes("text") && !isOlder(post.editedAt, body.editedAt) ? { text: post.text, mentions: post.mentions, editedAt: later(post.editedAt, body.editedAt) } : undefined;
  const filesPart = kept.includes("files") && !isOlder(post.filesAt, body.filesAt) ? { attachments: post.attachments, filesAt: later(post.filesAt, body.filesAt) } : undefined;
  if (textPart !== undefined || filesPart !== undefined) writeMessage(draft, row, { ...body, ...textPart, ...filesPart });
};

const settlePosts = (draft: Draft, rows: ReadonlyArray<Present>): ReadonlyArray<Present> => {
  const posts = rows.filter((row) => row.isPost);
  const versions = rows.filter((row) => !row.isPost && row.body.contentState !== "withheld");
  if (posts.length === 0 || versions.length === 0) return rows;
  const now = () => rows.flatMap((row) => draft.messages.get(messageEntity(row.id, row.thread)) ?? []).filter(isPresent);
  for (const post of posts) {
    writeMessage(draft, post, null);
    for (const row of now()) if (versions.some(({ id, thread }) => id === row.id && thread === row.thread)) mergePost(draft, post, row);
  }
  return now();
};

const settleRows = (draft: Draft, all: ReadonlyArray<Present>) => {
  if (all.some((row) => isDeleted(draft, row, row.body.timestamp, authorOf(row.body)))) {
    for (const row of all) writeMessage(draft, row, null);
    return;
  }
  const rows = settlePosts(draft, all);
  const [first] = rows;
  if (first === undefined) return;
  if (rows.some((row) => isChangedUnderOtherId(draft, row))) loseIn(draft, first.thread, ["message"]);
  const emptied = rows.map(({ body }) => emptiedAs(body)).find((state) => state !== undefined);
  if (emptied !== undefined) return emptyText(draft, rows.filter(({ body }) => emptiedAs(body) === undefined), emptied);
  const readable = rows.filter(isReadable);
  const [one] = readable;
  if (one === undefined) return;
  const { editedAt, filesAt } = settleMissed(draft, first, authorOf(one.body), undefined);
  if (editedAt !== null || filesAt !== null) for (const row of readable) writeMessage(draft, row, { ...row.body, editedAt: later(row.body.editedAt, editedAt), filesAt: later(row.body.filesAt, filesAt) }, row.isPost);
  if (readable.some((row) => !Equal.equals(contentOf(row.body), contentOf(one.body)))) loseIn(draft, first.thread, ["message"]);
};

const settleMessages = (draft: Draft, isConcerned: (row: Present) => boolean) => {
  const done = new Set<string>();
  for (const { id, thread } of [...draft.messages.values()].filter(isPresent).filter(isConcerned)) {
    if (done.has(messageEntity(id, thread))) continue;
    let left = messagesAt(draft, { id, thread }).filter(isPresent);
    for (const row of left) done.add(messageEntity(row.id, row.thread));
    while (left[0] !== undefined) {
      const first = left[0];
      const own = left.filter((row) => row === first || isSameWriter(draft, first, row));
      left = left.filter((row) => !own.includes(row));
      settleRows(draft, own);
    }
  }
};

const settleThreads = (draft: Draft, one: ReadonlyArray<ThingRow>, other: ReadonlyArray<ThingRow>) => {
  const [first, second] = [one.find(isShown), other.find(isShown)];
  if (first !== undefined && second !== undefined) {
    const infoOf = (body: string) => {
      const { thread: _thread, updatedAt: _updatedAt, ...info } = decodeThread(body);
      return info;
    };
    if (!Equal.equals(infoOf(first.shown.body), infoOf(second.shown.body))) loseThing(draft, "thread");
    return;
  }
  const [present, markers] = first === undefined ? [other.filter(isShown), one] : [one.filter(isShown), other];
  if (present.length === 0 || markers.length === 0) return;
  const marker = markedOf(draft, markers);
  for (const { id } of present) {
    writeThing(draft, "thread", id, null);
    saveMarker(draft, "thread", id, marker);
  }
  loseThing(draft, "thread");
};

const joinGroups = (draft: Draft, { kind, from, to }: Alias) => {
  const [group, gone] = [groupOf(draft, kind, from), groupOf(draft, kind, to)];
  const members = [...draft.aliases.values()].filter((alias) => alias.kind === kind && alias.group === gone).map(({ id }) => id);
  for (const id of new Set([from, to, gone, ...members])) {
    if (draft.aliases.get(keyOf(kind, id))?.group === group) continue;
    const alias = { kind, id, group };
    draft.aliases.set(keyOf(kind, id), alias);
    draft.notes.push({ _tag: "AliasSaved", alias });
  }
};

export const takeAlias = (saved: Saved, alias: Alias, at: number): Taken => {
  const draft = drafted(saved, at);
  const { kind, from, to } = alias;
  if (sameAs(saved, kind, from)(to)) return takenOf(draft);
  const [one, other] = [thingsAt(saved, "thread", from), thingsAt(saved, "thread", to)];
  joinGroups(draft, alias);
  const isJoined = sameAs(draft, kind, from);
  if (kind === "message") settleMessages(draft, ({ id }) => isJoined(id));
  if (kind === "person") settleMessages(draft, ({ body }) => isJoined(authorOf(body) ?? ""));
  if (kind === "thread") {
    const bound = boundOf(draft, from);
    for (const id of everyIdOf(draft, from)) draft.joined.add(id);
    for (const id of [from, to]) if (isOlderBound(draft.markers.get(keyOf("thread", id))?.through ?? null, bound)) saveMarker(draft, "thread", id, { through: bound });
    removeUpTo(draft, from, bound);
    settleMessages(draft, ({ thread }) => isJoined(thread));
    endClaims(draft, from);
    settleThreads(draft, one, other);
  }
  return takenOf(draft);
};

export const applyBounds = (saved: Saved, at: number): Taken => {
  const draft = drafted(saved, at);
  for (const { kind, id, through } of saved.markers.values()) if (kind === "thread") removeUpTo(draft, id, through);
  return takenOf(draft);
};

const needsProof = ({ _tag }: Change) => _tag === "RowRemoved" || _tag === "ThreadDeleted" || _tag === "ReactionRemoved";

export const lacksProof = ({ changes, checkpoint }: Extract<BridgeEvent, { readonly _tag: "Batch" }>) => checkpoint === undefined && changes.some((change) => change.occurrence === undefined && needsProof(change));

export const mayShow = (saved: Saved, message: Message) => {
  const place = { id: message.id, thread: message.thread.id };
  const author = authorOf(message);
  if (isDeleted(saved, place, message.timestamp, author) || isUnclear(saved, place, author)) return false;
  return message.contentState !== "normal" || !messagesAt(saved, place).some(({ body }) => body !== null && emptiedAs(body) !== undefined && !isOther(saved, authorOf(body), author));
};
