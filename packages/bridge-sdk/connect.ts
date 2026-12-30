import { type Effect, Schema, type Scope, type Stream } from "effect";
import type { ChatError } from "effect/chat";
import { type ChangeKind, ChangeKind as AnyChangeKind, ChatOperation } from "./capabilities.ts";
import { type HistoryAnswer, type HistoryRequest, HistoryRequestId, More } from "./history.ts";
import { Alias, Coverage, MessageId, OccurrenceId, Person, PersonId, Position, ThreadAddress, ThreadKind, ThreadParent } from "./identity.ts";
import { BridgeAttachment, type Download, type DownloadRequest, type DownloadStopped } from "./media.ts";
import { EditedContent, Message } from "./message.ts";
import { type DeleteRequest, type EditRequest, Posted, type PostRequest, PostUpdate, type WriteOutcome, WriteRequestId } from "./post.ts";
import type { SessionStoreError } from "./session-store.ts";

export type BridgeFailure = ChatError.ChatError | SessionStoreError;

const Id = Schema.NonEmptyString;

const Instant = Schema.DateTimeUtcFromString;

export const ThreadInfo = Schema.Struct({
  thread: ThreadAddress,
  kind: ThreadKind,
  name: Schema.optionalKey(Schema.String),
  topic: Schema.optionalKey(Schema.String),
  parent: Schema.optionalKey(ThreadParent),
  createdAt: Schema.optionalKey(Instant),
  capabilities: Schema.optionalKey(Schema.UniqueArray(ChatOperation)),
}).annotate({ identifier: "ThreadInfo" });

export type ThreadInfo = typeof ThreadInfo.Type;

const happened = { occurrence: Schema.optionalKey(OccurrenceId), timestamp: Schema.optionalKey(Instant) };

const byAuthor = { authorId: Schema.optionalKey(PersonId) };

const emptied = { ...happened, thread: ThreadAddress, lastMessageAt: Schema.optionalKey(Instant) };

const reaction = { ...happened, thread: ThreadAddress, messageId: MessageId, userId: Schema.NullOr(PersonId) };

export const Change = Schema.TaggedUnion({
  MessageCreated: { ...happened, message: Message },
  MessageEdited: { ...happened, ...byAuthor, thread: ThreadAddress, messageId: MessageId, content: EditedContent },
  MessageDeleted: { ...happened, ...byAuthor, thread: Schema.optionalKey(ThreadAddress), messageId: MessageId },
  ReactionAdded: { ...reaction, emoji: Id },
  ReactionRemoved: { ...reaction, emoji: Schema.optionalKey(Id) },
  ThreadUpdated: { ...happened, info: ThreadInfo },
  ThreadCleared: { ...emptied, keepsStarred: Schema.optionalKey(Schema.Literal(true)) },
  ThreadDeleted: emptied,
  PersonUpdated: { ...happened, person: Person },
  RowObserved: { ...happened, entity: Id, key: Id, row: Schema.Json, attachments: Schema.optionalKey(Schema.Array(BridgeAttachment)) },
  RowRemoved: { ...happened, entity: Id, key: Id },
} satisfies Record<ChangeKind, Schema.Struct.Fields>).annotate({ identifier: "Change" });

export type Change = typeof Change.Type;

export const BatchSource = Schema.Literals(["live", "repair", "history"]);

export type BatchSource = typeof BatchSource.Type;

export const Checkpoint = Schema.Struct({ scope: Id, epoch: Id, after: Schema.NullOr(Id), value: Id }).annotate({ identifier: "Checkpoint" });

export type Checkpoint = typeof Checkpoint.Type;

export const HealthState = Schema.Literals(["ready", "disconnected", "locked", "signed_out", "rate_limited", "replaced", "outdated", "incompatible"]);

export type HealthState = typeof HealthState.Type;

export const BridgeEvent = Schema.TaggedUnion({
  Batch: { source: BatchSource, request: Schema.optionalKey(HistoryRequestId), changes: Schema.Array(Change), checkpoint: Schema.optionalKey(Checkpoint) },
  HistoryDone: { request: Schema.optionalKey(HistoryRequestId), more: More, coverage: Schema.optionalKey(Coverage) },
  SyncGap: { source: BatchSource, thread: Schema.optionalKey(ThreadAddress), changeKinds: Schema.NonEmptyArray(AnyChangeKind), range: Schema.optionalKey(Schema.Struct({ from: Position, to: Position })) },
  Health: { state: HealthState, until: Schema.optionalKey(Instant), symptom: Schema.optionalKey(Schema.String) },
  AliasFound: { alias: Alias },
  PostLinked: { request: WriteRequestId, posted: Posted },
  PostUpdated: { update: PostUpdate },
}).annotate({ identifier: "BridgeEvent" });

export type BridgeEvent = typeof BridgeEvent.Type;

export interface ReadOperation {
  readonly effect: "read";
  readonly run: (input: Schema.Json) => Effect.Effect<Schema.Json, BridgeFailure>;
}

export interface WriteOperation {
  readonly effect: "write";
  readonly run: (input: Schema.Json, id: WriteRequestId) => Effect.Effect<WriteOutcome>;
}

export interface Connection {
  readonly events: Stream.Stream<BridgeEvent, BridgeFailure>;
  readonly history?: (request: HistoryRequest) => Effect.Effect<HistoryAnswer, BridgeFailure>;
  readonly post?: (request: PostRequest) => Effect.Effect<WriteOutcome>;
  readonly edit?: (request: EditRequest) => Effect.Effect<WriteOutcome>;
  readonly delete?: (request: DeleteRequest) => Effect.Effect<WriteOutcome>;
  readonly fetchMessage?: (thread: ThreadAddress, messageId: MessageId) => Effect.Effect<Message, BridgeFailure>;
  readonly download?: (request: DownloadRequest) => Effect.Effect<Download, BridgeFailure | DownloadStopped, Scope.Scope>;
  readonly getThread?: (thread: ThreadAddress) => Effect.Effect<ThreadInfo, BridgeFailure>;
  readonly findPost?: (id: WriteRequestId) => Effect.Effect<Posted | null, BridgeFailure>;
  readonly operations?: Readonly<Record<string, ReadOperation | WriteOperation>>;
}
