import { describe, expect, test } from "bun:test";
import { Effect, Stream } from "effect";
import { nulFrames } from "./framing.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

const framesOf = (budget: number, chunks: ReadonlyArray<string>) =>
  Effect.runPromise(
    Stream.fromIterable(chunks.map(bytes)).pipe(
      nulFrames(budget),
      Stream.map((frame) => new TextDecoder().decode(frame)),
      Stream.runCollect,
      Effect.map((frames) => ({ frames: Array.from(frames) })),
      Effect.catchTag("FrameTooLarge", (failure) => Effect.succeed({ failed: failure.budget })),
    ),
  );

describe("NUL framing", () => {
  test("joins short reads into frames and keeps an unfinished tail for the next read", async () => {
    expect(await framesOf(16, ['{"id"', ':1}\0{"id":2}', "\0{"])).toEqual({ frames: ['{"id":1}', '{"id":2}'] });
  });

  test("a frame of exactly the budget passes and one byte more fails, also while it is still unfinished", async () => {
    expect(await Promise.all([framesOf(8, ["12345678\0"]), framesOf(8, ["123456789\0"]), framesOf(8, ["1234", "56789"])])).toEqual([{ frames: ["12345678"] }, { failed: 8 }, { failed: 8 }]);
  });
});
