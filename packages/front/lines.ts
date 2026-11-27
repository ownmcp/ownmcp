import { Effect, Schema, Stream } from "effect";

export const maxLineBytes = 10 * 1024 * 1024;

export class LineTooLong extends Schema.TaggedError<LineTooLong>()("LineTooLong", { limit: Schema.Number }) {
  override get message() {
    return `A line is longer than ${this.limit} bytes.`;
  }
}

const lineFeed = 0x0a;

const join = (parts: readonly Uint8Array[], size: number) => {
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

type Unfinished = { readonly parts: Uint8Array[]; readonly size: number };

const isBlank = (line: Uint8Array) => line.every((byte) => byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === lineFeed);

const segments = (chunk: Uint8Array): Stream.Stream<Uint8Array> =>
  Stream.unfold(0, (start) => {
    if (start === chunk.length) return Effect.undefined;
    const end = chunk.indexOf(lineFeed, start) + 1 || chunk.length;
    return Effect.succeed([chunk.subarray(start, end), end] as const);
  });

const take =
  (limit: number) =>
  ({ parts, size }: Unfinished, segment: Uint8Array): Effect.Effect<readonly [Unfinished, readonly Uint8Array[]], LineTooLong> => {
    const length = size + segment.length;
    if (length > limit) return Effect.fail(new LineTooLong({ limit }));
    const ended = segment[segment.length - 1] === lineFeed;
    parts.push(ended ? segment : segment.slice());
    if (!ended) return Effect.succeed([{ parts, size: length }, []]);
    const line = join(parts, length);
    return Effect.succeed([{ parts: [], size: 0 }, isBlank(line) ? [] : [line]]);
  };

export const lines = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>, limit = maxLineBytes): Stream.Stream<Uint8Array, E | LineTooLong, R> =>
  bytes.pipe(
    Stream.flatMap(segments),
    Stream.mapAccumEffect((): Unfinished => ({ parts: [], size: 0 }), take(limit)),
  );
