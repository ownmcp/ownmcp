import { Schema } from "effect";
import { Coverage, MessageId, Position, ThreadAddress } from "./identity.ts";
import { Message } from "./message.ts";

export const HistoryRequestId = Schema.NonEmptyString.pipe(Schema.brand("HistoryRequestId"));

export type HistoryRequestId = typeof HistoryRequestId.Type;

export const Direction = Schema.Literals(["backward", "forward"]);

export type Direction = typeof Direction.Type;

export const More = Schema.Literals(["yes", "no", "unknown"]);

export type More = typeof More.Type;

export const KnownMessage = Schema.Struct({ messageId: MessageId, timestamp: Schema.DateTimeUtcFromString, isSelf: Schema.NullOr(Schema.Boolean) }).annotate({ identifier: "KnownMessage" });

export type KnownMessage = typeof KnownMessage.Type;

export const HistoryRequest = Schema.Struct({
  id: HistoryRequestId,
  thread: ThreadAddress,
  direction: Direction,
  from: Schema.optionalKey(Schema.Union([Position, KnownMessage])),
  limit: Schema.Int.check(Schema.isGreaterThan(0)),
}).annotate({ identifier: "HistoryRequest" });

export type HistoryRequest = typeof HistoryRequest.Type;

export const Page = Schema.TaggedStruct("Page", {
  rows: Schema.Array(Message),
  reached: Schema.optionalKey(Position),
  more: More,
  coverage: Schema.optionalKey(Coverage),
}).annotate({ identifier: "Page" });

export type Page = typeof Page.Type;

export const Pending = Schema.TaggedStruct("Pending", { request: HistoryRequestId }).annotate({ identifier: "Pending" });

export type Pending = typeof Pending.Type;

export const HistoryAnswer = Schema.Union([Page, Pending]).annotate({ identifier: "HistoryAnswer" });

export type HistoryAnswer = typeof HistoryAnswer.Type;
