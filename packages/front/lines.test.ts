import { describe, expect, test } from "bun:test";
import { Effect, Result, Stream } from "effect";
import { lines, maxLineBytes } from "./lines.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const limit = 8;

const read = <E>(bytes: Stream.Stream<Uint8Array, E>, at = limit) =>
  Effect.runPromise(Effect.result(Stream.runCollect(lines(bytes, at)).pipe(Effect.map((found) => found.map((line) => decoder.decode(line))), Effect.timeout("1 second"))));

const tooLong = (at = limit) => ({ _tag: "Failure", failure: { _tag: "LineTooLong", limit: at } });

const filled = (size: number) => {
  const line = new Uint8Array(size).fill(0x61);
  line[size - 1] = 0x0a;
  return line;
};

describe("the inbound lines", () => {
  test("end at one chunk longer than the limit", async () => {
    expect(await read(Stream.make(new Uint8Array(limit + 1).fill(0x20)))).toMatchObject(tooLong());
  });

  test("end at the chunk without a line feed that passes the limit while the input goes on", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          pulled += 1;
          if (pulled > 100) return new Promise<void>(() => undefined);
          controller.enqueue(encoder.encode("abc"));
        },
      },
      { highWaterMark: 0 },
    );
    expect(await read(Stream.fromReadableStream({ evaluate: () => endless, onError: (error) => error }))).toMatchObject(tooLong());
    expect(pulled).toBe(3);
  });

  test("pass a line of exactly the limit with its line feed", async () => {
    expect(await read(Stream.make(encoder.encode('{"a":1}\n')))).toEqual(Result.succeed(['{"a":1}\n']));
  });

  test("keep a multibyte character split across two chunks intact", async () => {
    const bytes = encoder.encode("ä€\n");
    expect(await read(Stream.make(bytes.subarray(0, 1), bytes.subarray(1, 4), bytes.subarray(4)))).toEqual(Result.succeed(["ä€\n"]));
  });

  test("keep a CRLF ending split between its two bytes intact", async () => {
    expect(await read(Stream.make(encoder.encode("ab\r"), encoder.encode("\ncd\n")))).toEqual(Result.succeed(["ab\r\n", "cd\n"]));
  });

  test("hold back an unfinished last line", async () => {
    expect(await read(Stream.make(encoder.encode("ab\ncd")))).toEqual(Result.succeed(["ab\n"]));
  });

  test("skip a line of white space", async () => {
    expect(await read(Stream.make(encoder.encode(" \t\r\nab\n")))).toEqual(Result.succeed(["ab\n"]));
  });

  test("hand out the records of one chunk one at a time, as far as the consumer takes them", async () => {
    const records = Array.from({ length: 1000 }, (_, index) => `{"n":${index}}\n`);
    const handedOut = await Effect.runPromise(lines(Stream.make(encoder.encode(records.join("")))).pipe(Stream.chunks, Stream.take(1), Stream.runCollect));
    expect(handedOut.map((batch) => batch.map((line) => decoder.decode(line)))).toEqual([['{"n":0}\n']]);
  });

  test("join a record that arrives in 200,000 chunks of one byte", async () => {
    const pieces = Array.from(filled(200_000), (byte) => Uint8Array.of(byte));
    const found = await Effect.runPromise(Stream.runCollect(lines(Stream.fromIterable(pieces), maxLineBytes)));
    expect(found.map((line) => line.length)).toEqual([200_000]);
  });

  test("pass a line of 10 MiB with its line feed and end at one byte more", async () => {
    expect(maxLineBytes).toBe(10 * 1024 * 1024);
    const exact = await Effect.runPromise(Stream.runCollect(lines(Stream.make(filled(maxLineBytes)))));
    const over = await Effect.runPromise(Effect.result(Stream.runCollect(lines(Stream.make(filled(maxLineBytes + 1))))));
    expect({ exact: exact.map((line) => line.length), over }).toMatchObject({ exact: [maxLineBytes], over: tooLong(maxLineBytes) });
  });
});
