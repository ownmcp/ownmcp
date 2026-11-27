import { describe, expect, test } from "bun:test";
import { Effect, Result, Stream } from "effect";
import { lines, maxLineBytes } from "./lines.ts";

const encoder = new TextEncoder();
const limit = 8;

const read = <E>(bytes: Stream.Stream<Uint8Array, E>) => Effect.runPromise(Effect.result(Stream.runCollect(lines(bytes, limit)).pipe(Effect.timeout("1 second"))));

const tooLong = { _tag: "Failure", failure: { _tag: "FrameInvalid", reason: `A frame is longer than ${limit} bytes.` } };

describe("the inbound lines", () => {
  test("end at one chunk longer than the limit", async () => {
    expect(await read(Stream.make(new Uint8Array(limit + 1).fill(0x20)))).toMatchObject(tooLong);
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
    expect(await read(Stream.fromReadableStream({ evaluate: () => endless, onError: (error) => error }))).toMatchObject(tooLong);
    expect(pulled).toBe(3);
  });

  test("pass a frame of exactly the limit", async () => {
    expect(await read(Stream.make(encoder.encode('{"a":1}\n')))).toEqual(Result.succeed(['{"a":1}']));
  });

  test("keep a CRLF line and a multibyte character split across two chunks intact", async () => {
    const bytes = encoder.encode("ä€\r\n");
    expect(await read(Stream.make(bytes.subarray(0, 3), bytes.subarray(3)))).toEqual(Result.succeed(["ä€"]));
  });

  test("allow 10 MiB per line", async () => {
    expect(maxLineBytes).toBe(10 * 1024 * 1024);
    const line = new Uint8Array(2 * 1024 * 1024).fill(0x61);
    line[line.length - 1] = 0x0a;
    const passed = await Effect.runPromise(Stream.runCollect(lines(Stream.make(line))));
    expect(passed.map((text) => text.length)).toEqual([line.length - 1]);
  });
});
