import { Schema, Stream } from "effect";
import type { Envelope } from "./parts.ts";

export class FrameTooLarge extends Schema.TaggedError<FrameTooLarge>()("FrameTooLarge", { limit: Schema.Int }) {}

export class FrameEmpty extends Schema.TaggedError<FrameEmpty>()("FrameEmpty", {}) {}

export class FrameCut extends Schema.TaggedError<FrameCut>()("FrameCut", {}) {}

const lengthBytes = 4;

export const frame = (envelope: Envelope): Uint8Array => {
  const payload = new TextEncoder().encode(JSON.stringify(envelope));
  const whole = new Uint8Array(lengthBytes + payload.length);
  whole.set(new Uint8Array(new Uint32Array([payload.length]).buffer));
  whole.set(payload, lengthBytes);
  return whole;
};

export const frames =
  (limit: number) =>
  <E, R>(bytes: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E | FrameTooLarge | FrameEmpty | FrameCut, R> =>
    Stream.suspend(() => {
      const prefix = new Uint8Array(lengthBytes);
      let payload: Uint8Array | undefined;
      let filled = 0;
      const read = (chunk: Uint8Array): Stream.Stream<Uint8Array, FrameTooLarge | FrameEmpty> => {
        const complete: Array<Uint8Array> = [];
        let start = 0;
        while (start < chunk.length) {
          const target: Uint8Array = payload ?? prefix;
          const piece = chunk.subarray(start, start + target.length - filled);
          target.set(piece, filled);
          filled += piece.length;
          start += piece.length;
          if (filled < target.length) break;
          filled = 0;
          if (payload !== undefined) {
            complete.push(payload);
            payload = undefined;
            continue;
          }
          const [length = 0] = new Uint32Array(prefix.buffer);
          if (length === 0) return Stream.concat(Stream.fromIterable(complete), Stream.fail(new FrameEmpty({})));
          if (length > limit) return Stream.concat(Stream.fromIterable(complete), Stream.fail(new FrameTooLarge({ limit })));
          payload = new Uint8Array(length);
        }
        return Stream.fromIterable(complete);
      };
      const end = Stream.suspend(() => (filled > 0 || payload !== undefined ? Stream.fail(new FrameCut({})) : Stream.empty));
      return Stream.concat(Stream.flatMap(bytes, read), end);
    });
