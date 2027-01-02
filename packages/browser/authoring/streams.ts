import { Deferred, Effect, Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";
import { bodyLimits } from "./body.ts";

export interface Streams {
  readonly begins: (event: Event) => Effect.Effect<void> | undefined;
  readonly see: (event: Event) => void;
  readonly whole: (session: string, request: string, size: number) => Effect.Effect<Uint8Array | undefined>;
  readonly soFar: (session: string, request: string) => Uint8Array | undefined;
  readonly used: () => number;
  readonly stop: () => void;
}

interface Stream {
  readonly isAsked: Deferred.Deferred<void>;
  readonly pieces: Array<Uint8Array>;
  early: Uint8Array | undefined;
  size: number;
}

const Named = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String }));
const Arrived = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, data: Schema.String }));
const Buffered = Schema.decodeUnknownOption(Schema.Struct({ bufferedData: Schema.String }));

const bytesIn = (text: string): Uint8Array => Buffer.from(text, "base64");

export const makeStreams = (ask: (request: string, session: string | undefined) => Effect.Effect<unknown, unknown>): Streams => {
  const streams = new Map<string, Stream>();
  let used = 0;

  const keyOf = (session: string | undefined, request: string) => `${session ?? ""}/${request}`;

  const drop = (key: string) => {
    used -= streams.get(key)?.size ?? 0;
    streams.delete(key);
  };

  const keeps = (key: string, stream: Stream, bytes: Uint8Array) => {
    if (streams.get(key) !== stream) return false;
    [stream.size, used] = [stream.size + bytes.length, used + bytes.length];
    if (stream.size <= bodyLimits.decoded && used <= bodyLimits.held) return true;
    drop(key);
    return false;
  };

  const joined = (stream: Stream | undefined) => (stream?.early === undefined ? undefined : Buffer.concat([stream.early, ...stream.pieces]));

  return {
    begins: (event) => {
      const request = Option.getOrUndefined(Named(event.params))?.requestId;
      if (request === undefined) return undefined;
      const key = keyOf(event.sessionId, request);
      drop(key);
      const stream: Stream = { isAsked: Deferred.makeUnsafe<void>(), pieces: [], early: undefined, size: 0 };
      streams.set(key, stream);
      return ask(request, event.sessionId).pipe(
        Effect.match({
          onFailure: () => drop(key),
          onSuccess: (answer) => {
            const early = Option.map(Buffered(answer), ({ bufferedData }) => bytesIn(bufferedData));
            if (Option.isNone(early)) drop(key);
            else if (keeps(key, stream, early.value)) stream.early = early.value;
          },
        }),
        Effect.ensuring(Deferred.succeed(stream.isAsked, undefined)),
      );
    },
    see: (event) => {
      const piece = Option.getOrUndefined(Arrived(event.params));
      const key = piece === undefined ? "" : keyOf(event.sessionId, piece.requestId);
      const stream = streams.get(key);
      if (piece === undefined || stream === undefined) return;
      const bytes = bytesIn(piece.data);
      if (keeps(key, stream, bytes)) stream.pieces.push(bytes);
    },
    whole: (session, request, size) =>
      Effect.gen(function* () {
        const key = keyOf(session, request);
        const stream = streams.get(key);
        if (stream === undefined) return undefined;
        yield* Deferred.await(stream.isAsked);
        const bytes = joined(streams.get(key));
        drop(key);
        return bytes?.length === size ? bytes : undefined;
      }),
    soFar: (session, request) => joined(streams.get(keyOf(session, request))),
    used: () => used,
    stop: () => {
      streams.clear();
      used = 0;
    },
  };
};
