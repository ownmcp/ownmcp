import { Effect, Schema, Stream } from "effect";
import { ChatMessage } from "effect/chat";
import type { BridgeFailure } from "./connect.ts";
import { MessageId, ThreadAddress } from "./identity.ts";

export const Attachment = ChatMessage.Attachment;

export type Attachment = ChatMessage.Attachment;

const Bytes = Schema.Int.check(Schema.isGreaterThan(0));

export const DownloadRequest = Schema.Struct({
  source: Schema.Union([Schema.Struct({ thread: ThreadAddress, messageId: MessageId }), Schema.Struct({ entity: Schema.NonEmptyString, key: Schema.NonEmptyString })]),
  attachment: Attachment,
  maxBytes: Bytes,
  resume: Schema.optionalKey(Schema.Struct({ from: Bytes, version: Schema.NonEmptyString })),
}).annotate({ identifier: "DownloadRequest" });

export type DownloadRequest = typeof DownloadRequest.Type;

export class DownloadStopped extends Schema.TaggedError<DownloadStopped>()("DownloadStopped", { reason: Schema.Literals(["expired", "interrupted", "limit"]) }) {}

export interface Download {
  readonly from: number;
  readonly version?: string;
  readonly size?: number;
  readonly sha256?: string;
  readonly content: Stream.Stream<Uint8Array, BridgeFailure | DownloadStopped>;
}

export class FileStopped extends Schema.TaggedError<FileStopped>()("FileStopped", {}) {}

export interface OutgoingFile {
  readonly name: string;
  readonly contentType: string;
  readonly size: number;
  readonly sha256: string;
  readonly content: Stream.Stream<Uint8Array, FileStopped>;
}

export const bounded =
  ({ maxBytes, attachment, from = 0, size = attachment.size }: Pick<DownloadRequest, "maxBytes" | "attachment"> & Partial<Pick<Download, "from" | "size">>) =>
  <E, R>(source: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E | DownloadStopped, R> =>
    Stream.suspend(() => {
      let read = from;
      const isWhole = () => size === undefined || size === read;
      return source.pipe(
        Stream.mapEffect((chunk) => {
          read += chunk.byteLength;
          return read > maxBytes ? Effect.fail(new DownloadStopped({ reason: "limit" })) : Effect.succeed(chunk);
        }),
        Stream.onEnd(Effect.suspend(() => (isWhole() ? Effect.void : Effect.fail(new DownloadStopped({ reason: "interrupted" }))))),
      );
    });
