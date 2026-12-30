import { ChatOperation } from "@ownmcp.dev/bridge-sdk/capabilities";
import { BridgeEvent, ThreadInfo } from "@ownmcp.dev/bridge-sdk/connect";
import { HistoryAnswer, HistoryRequest } from "@ownmcp.dev/bridge-sdk/history";
import { MessageId, ThreadAddress } from "@ownmcp.dev/bridge-sdk/identity";
import { DownloadRequest, DownloadStopped, FileStopped } from "@ownmcp.dev/bridge-sdk/media";
import { Mention, Message, ReplyTo } from "@ownmcp.dev/bridge-sdk/message";
import { DeleteRequest, EditRequest, Posted, WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { KeyUnread, SessionLocked, WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import { Schema } from "effect";
import { ChatError } from "effect/chat";

const Bytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const NamedFile = Schema.Struct({ name: Schema.String, contentType: Schema.String, size: Bytes, sha256: Schema.String });

const PostMessage = Schema.Struct({
  id: WriteRequestId,
  thread: ThreadAddress,
  content: Schema.Struct({ text: Schema.String, mentions: Schema.optionalKey(Schema.Array(Mention)), replyTo: Schema.optionalKey(ReplyTo), files: Schema.optionalKey(Schema.Array(NamedFile)) }),
});

const DownloadHead = Schema.Struct({ from: Bytes, version: Schema.optionalKey(Schema.String), size: Schema.optionalKey(Bytes), sha256: Schema.optionalKey(Schema.String) });

const operation = <Input, Output>(input: Schema.Codec<Input, unknown>, output: Schema.Codec<Output, unknown>) => ({ input: Schema.toCodecJson(input), output: Schema.toCodecJson(output) });

export type Operation<Input, Output> = ReturnType<typeof operation<Input, Output>>;

export const operations = {
  history: operation(HistoryRequest, HistoryAnswer),
  post: operation(PostMessage, WriteOutcome),
  edit: operation(EditRequest, WriteOutcome),
  delete: operation(DeleteRequest, WriteOutcome),
  fetchMessage: operation(Schema.Struct({ thread: ThreadAddress, messageId: MessageId }), Message),
  download: operation(DownloadRequest, DownloadHead),
  getThread: operation(ThreadAddress, ThreadInfo),
  findPost: operation(WriteRequestId, Schema.NullOr(Posted)),
  ownRead: operation(Schema.Struct({ name: Schema.String, input: Schema.Json }), Schema.Json),
  ownWrite: operation(Schema.Struct({ name: Schema.String, input: Schema.Json, id: WriteRequestId }), WriteOutcome),
};

export const OperationName = Schema.Literals([...ChatOperation.literals, "ownRead", "ownWrite"]);
export type OperationName = typeof OperationName.Type;

export const Offers = Schema.Struct({ chat: Schema.Array(ChatOperation), own: Schema.Array(Schema.Struct({ name: Schema.String, effect: Schema.Literals(["read", "write"]) })) });
export type Offers = typeof Offers.Type;

const AnyCallFailure = Schema.Union([ChatError.ChatError, WriterRetired, SessionLocked, KeyUnread, DownloadStopped, FileStopped]);
export type CallFailure = typeof AnyCallFailure.Type;

const AnySessionFailure = Schema.Union([WriterRetired, SessionLocked, KeyUnread]);

export const CallFailure = Schema.toCodecJson(AnyCallFailure);
export const SessionFailure = Schema.toCodecJson(AnySessionFailure);
export const EventJson = Schema.toCodecJson(BridgeEvent);
