import { Stream } from "effect";
import { FrameTooLarge } from "./errors.ts";

export const frameBudget = 16 * 1024 * 1024;

const joined = (parts: ReadonlyArray<Uint8Array>) => {
  const whole = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    whole.set(part, offset);
    offset += part.length;
  }
  return whole;
};

export const nulFrames =
  (budget: number) =>
  <E, R>(bytes: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E | FrameTooLarge, R> =>
    Stream.suspend(() => {
      let held: Array<Uint8Array> = [];
      let size = 0;
      return Stream.flatMap(bytes, (chunk) => {
        const frames: Array<Uint8Array> = [];
        let start = 0;
        for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
          if (size + end - start > budget) return Stream.concat(Stream.fromIterable(frames), Stream.fail(new FrameTooLarge({ budget })));
          frames.push(joined([...held, chunk.subarray(start, end)]));
          held = [];
          size = 0;
          start = end + 1;
        }
        const rest = chunk.slice(start);
        size += rest.length;
        if (size > budget) return Stream.concat(Stream.fromIterable(frames), Stream.fail(new FrameTooLarge({ budget })));
        if (rest.length > 0) held.push(rest);
        return Stream.fromIterable(frames);
      });
    });

export const nulFrame = (message: unknown) => new TextEncoder().encode(`${JSON.stringify(message)}\0`);
