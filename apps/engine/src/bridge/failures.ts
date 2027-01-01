import type { WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { Effect, Schema } from "effect";
import { ChatError } from "effect/chat";

export const failed = (platform: string, op: string, reason: ChatError.ChatErrorReason) => new ChatError.ChatError({ platform, op, reason });

export const notSent = (request: WriteRequestId): WriteOutcome => ({ _tag: "Rejected", request, reason: new ChatError.Transport({ retry: "retry" }) });

export const uncertain = (request: WriteRequestId): WriteOutcome => ({ _tag: "Unknown", request });

export const decoded = <A>(schema: Schema.Codec<A, Schema.Json>, json: Schema.Json) => Effect.fromResult(Schema.decodeUnknownResult(schema, { onExcessProperty: "error" })(json));
