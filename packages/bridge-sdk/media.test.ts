import { expect, test } from "bun:test";
import { Effect, Exit, Stream } from "effect";
import { bounded } from "./media.ts";

const bytes = (...sizes: ReadonlyArray<number>) => Stream.fromIterable(sizes.map((size) => new Uint8Array(size)), { chunkSize: 1 });

const read = (source: Stream.Stream<Uint8Array>, maxBytes: number, size?: number, rest: { readonly from?: number; readonly size?: number } = {}) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const seen: Array<number> = [];
      const attachment = { id: "file-1", ...(size === undefined ? {} : { size }) };
      const exit = yield* Effect.exit(Stream.runForEach(bounded({ maxBytes, attachment, ...rest })(source), (chunk) => Effect.sync(() => seen.push(chunk.byteLength))));
      return { seen, ended: Exit.isSuccess(exit) ? "whole" : String(Exit.findErrorOption(exit).pipe((found) => (found._tag === "Some" ? found.value.reason : "no reason"))) };
    }),
  );

test("a download passes up to its limit, and stops before the chunk that goes over it", async () => {
  expect(await read(bytes(4, 4), 8)).toEqual({ seen: [4, 4], ended: "whole" });
  expect(await read(bytes(4, 4, 1), 8)).toEqual({ seen: [4, 4], ended: "limit" });
});

test("a download that is shorter or longer than its announced size counts as interrupted", async () => {
  expect(await read(bytes(4, 4), 100, 8)).toEqual({ seen: [4, 4], ended: "whole" });
  expect(await read(bytes(4), 100, 8)).toEqual({ seen: [4], ended: "interrupted" });
  expect(await read(bytes(4, 8), 100, 8)).toEqual({ seen: [4, 8], ended: "interrupted" });
});

test("a download from the middle counts from there, for its limit and for its size", async () => {
  expect(await read(bytes(4), 8, 8, { from: 4 })).toEqual({ seen: [4], ended: "whole" });
  expect(await read(bytes(3), 8, 8, { from: 4 })).toEqual({ seen: [3], ended: "interrupted" });
  expect(await read(bytes(4, 4), 100, 8, { from: 4 })).toEqual({ seen: [4, 4], ended: "interrupted" });
  expect(await read(bytes(4, 4), 8, undefined, { from: 4 })).toEqual({ seen: [4], ended: "limit" });
});

test("the size that the provider states with the bytes goes before the one in the message", async () => {
  expect(await read(bytes(4, 4, 4), 100, 8, { size: 12 })).toEqual({ seen: [4, 4, 4], ended: "whole" });
  expect(await read(bytes(4, 4), 100, 8, { size: 12 })).toEqual({ seen: [4, 4], ended: "interrupted" });
});

test("two reads of one bounded download count apart", async () => {
  const twice = bounded({ maxBytes: 4, attachment: { id: "file-1" } })(bytes(4));
  expect(await Effect.runPromise(Effect.all([Stream.runCount(twice), Stream.runCount(twice)]))).toEqual([1, 1]);
});
