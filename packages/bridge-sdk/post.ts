import { Schema } from "effect";
import { ChatError } from "effect/chat";
import { MessageId, PersonId, ThreadAddress } from "./identity.ts";
import type { OutgoingFile } from "./media.ts";
import { Mention, ReplyTo } from "./message.ts";

export const WriteRequestId = Schema.NonEmptyString.pipe(Schema.brand("WriteRequestId"));

export type WriteRequestId = typeof WriteRequestId.Type;

export interface PostContent {
  readonly text: string;
  readonly mentions?: ReadonlyArray<Mention>;
  readonly replyTo?: ReplyTo;
  readonly files?: ReadonlyArray<OutgoingFile>;
}

export interface PostRequest {
  readonly id: WriteRequestId;
  readonly thread: ThreadAddress;
  readonly content: PostContent;
}

export const EditRequest = Schema.Struct({
  id: WriteRequestId,
  thread: ThreadAddress,
  messageId: MessageId,
  content: Schema.Struct({ text: Schema.String, mentions: Schema.optionalKey(Schema.Array(Mention)), replyTo: Schema.optionalKey(ReplyTo), files: Schema.optionalKey(Schema.Never) }),
}).annotate({ identifier: "EditRequest" });

export type EditRequest = typeof EditRequest.Type;

export const DeleteRequest = Schema.Struct({
  id: WriteRequestId,
  thread: ThreadAddress,
  messageId: MessageId,
  authorId: Schema.NullOr(PersonId),
  isSelf: Schema.NullOr(Schema.Boolean),
  scope: Schema.Literals(["self", "everyone"]),
}).annotate({ identifier: "DeleteRequest" });

export type DeleteRequest = typeof DeleteRequest.Type;

const isProof = (reason: ChatError.ChatErrorReason) => {
  if (reason._tag === "PlatformUnavailable" || reason._tag === "InvalidResponse") return false;
  return reason._tag === "Transport" ? reason.retry === "retry" : reason.retry !== "uncertain";
};

export const WriteOutcome = Schema.TaggedUnion({
  Submitted: { request: WriteRequestId, reference: Schema.optionalKey(Schema.NonEmptyString) },
  Rejected: { request: WriteRequestId, reason: ChatError.ChatErrorReason.check(Schema.makeFilter(isProof, { expected: "a reason that proves that nothing was sent" })) },
  Unknown: { request: WriteRequestId },
}).annotate({ identifier: "WriteOutcome" });

export type WriteOutcome = typeof WriteOutcome.Type;

export const Posted = Schema.Struct({
  id: MessageId,
  thread: ThreadAddress,
  timestamp: Schema.DateTimeUtcFromString,
  authorId: Schema.NullOr(PersonId),
  contentState: Schema.Literals(["normal", "expiring"]),
  expiresAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
}).annotate({ identifier: "Posted" });

export type Posted = typeof Posted.Type;

export const PostUpdate = Schema.Struct({
  thread: ThreadAddress,
  request: Schema.optionalKey(WriteRequestId),
  messageId: Schema.optionalKey(MessageId),
  upTo: Schema.optionalKey(Schema.Literal(true)),
  state: Schema.Literals(["accepted", "refused", "delivered", "read"]),
  recipient: Schema.optionalKey(PersonId),
  timestamp: Schema.optionalKey(Schema.DateTimeUtcFromString),
})
  .check(Schema.makeFilter(({ request, messageId, upTo }) => messageId !== undefined || (request !== undefined && upTo === undefined), { expected: "a message or a write, and a message for upTo" }))
  .annotate({ identifier: "PostUpdate" });

export type PostUpdate = typeof PostUpdate.Type;
