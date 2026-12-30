import { Effect, Schema, Stream } from "effect";
import { type ChatAdapter, ChatMessage } from "effect/chat";
import { MessageId, ThreadAddress } from "./identity.ts";

export const Attachment = ChatMessage.Attachment;

export type Attachment = ChatMessage.Attachment;

export type File = ChatAdapter.File;

const Bytes = Schema.Int.check(Schema.isGreaterThan(0));

export const DownloadRequest = Schema.Struct({
  source: Schema.Union([Schema.Struct({ thread: ThreadAddress, messageId: MessageId }), Schema.Struct({ entity: Schema.NonEmptyString, key: Schema.NonEmptyString })]),
  attachment: Attachment,
  maxBytes: Bytes,
}).annotate({ identifier: "DownloadRequest" });

export type DownloadRequest = typeof DownloadRequest.Type;

export class DownloadStopped extends Schema.TaggedError<DownloadStopped>()("DownloadStopped", { reason: Schema.Literals(["expired", "interrupted", "limit"]) }) {}

export const bounded =
  ({ maxBytes, attachment }: Pick<DownloadRequest, "maxBytes" | "attachment">) =>
  <E, R>(source: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E | DownloadStopped, R> =>
    Stream.suspend(() => {
      let read = 0;
      const isWhole = () => attachment.size === undefined || attachment.size === read;
      return source.pipe(
        Stream.mapEffect((chunk) => {
          read += chunk.byteLength;
          return read > maxBytes ? Effect.fail(new DownloadStopped({ reason: "limit" })) : Effect.succeed(chunk);
        }),
        Stream.onEnd(Effect.suspend(() => (isWhole() ? Effect.void : Effect.fail(new DownloadStopped({ reason: "interrupted" }))))),
      );
    });
