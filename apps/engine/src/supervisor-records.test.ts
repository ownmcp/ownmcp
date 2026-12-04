import { describe, expect, test } from "bun:test";
import { Effect, Result, Stream } from "effect";
import { supervisorRecords } from "./supervised.ts";

const encoder = new TextEncoder();

const read = async (...chunks: readonly string[]) => {
  const seen: string[] = [];
  const ended = await Effect.runPromise(
    Effect.result(
      Stream.runForEach(
        supervisorRecords(Stream.fromIterable(chunks.map((chunk) => encoder.encode(chunk)))),
        (record) => Effect.sync(() => void seen.push(record)),
      ),
    ),
  );
  return { lengths: seen.map((record) => record.length), seen, ended: Result.isFailure(ended) ? ended.failure._tag : "end of input" };
};

describe("the records the engine reads from its supervisor", () => {
  test("pass a record of 65,536 bytes with its line feed, and end at the first byte past the ceiling of an unfinished record", async () => {
    const { lengths, ended } = await read(`${"a".repeat(65_535)}\n`, "b".repeat(65_536), "c");
    expect({ lengths, ended }).toEqual({ lengths: [65_535], ended: "LineTooLong" });
  });

  test("drop the carriage return of a record and discard an unfinished record at the ceiling when the input ends", async () => {
    const { seen, ended } = await read("pi", "ng\r\n", "b".repeat(65_536));
    expect({ seen, ended }).toEqual({ seen: ["ping"], ended: "end of input" });
  });

  test("keep a byte order mark as a character, so a marked ping is no plain ping", async () => {
    const { seen } = await read("pong\n", "\u{FEFF}ping\n");
    expect(seen).toEqual(["pong", "\u{FEFF}ping"]);
  });
});
