import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { type Duplex, SessionTransport, writeGrace } from "./session.ts";

const settle = Effect.promise(async () => {
  for (let round = 0; round < 20; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
});

describe("the write grace of a session", () => {
  test("keeps a held write pending at 59,999 ms and destroys the transport once at 60,000 ms, with no write after it", async () => {
    const seen = await Effect.gen(function* () {
      const counts = { writes: 0, destroyed: 0, afterDestroy: 0 };
      const duplex: Duplex = {
        readable: new ReadableStream(),
        write: () => {
          counts.writes += 1;
          if (counts.destroyed > 0) counts.afterDestroy += 1;
          return new Promise<void>(() => undefined);
        },
        destroy: () => {
          counts.destroyed += 1;
        },
      };
      const session = yield* SessionTransport.use((transport) => transport.open(duplex));
      let state = "pending";
      session.streams.writable
        .getWriter()
        .write(new Uint8Array(64 * 1024))
        .then(
          () => (state = "written"),
          () => (state = "failed"),
        );
      yield* settle;
      yield* TestClock.adjust(writeGrace - 1);
      yield* settle;
      const before = { state, ...counts };
      yield* TestClock.adjust(1);
      yield* settle;
      return { before, after: { state, ...counts } };
    }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(SessionTransport.native(writeGrace), TestClock.layer())), Effect.runPromise);
    expect(seen).toEqual({
      before: { state: "pending", writes: 1, destroyed: 0, afterDestroy: 0 },
      after: { state: "failed", writes: 1, destroyed: 1, afterDestroy: 0 },
    });
  });

  test("destroys the transport once when the peer ends after the write grace", async () => {
    const destroyed = await Effect.gen(function* () {
      let count = 0;
      const peer = Promise.withResolvers<void>();
      const duplex: Duplex = {
        readable: new ReadableStream({ start: (controller) => void peer.promise.then(() => controller.close()) }),
        write: () => new Promise<void>(() => undefined),
        destroy: () => {
          count += 1;
        },
      };
      const session = yield* SessionTransport.use((transport) => transport.open(duplex));
      session.streams.writable
        .getWriter()
        .write(Uint8Array.of(65))
        .catch(() => undefined);
      yield* settle;
      yield* TestClock.adjust(writeGrace);
      yield* settle;
      peer.resolve();
      yield* settle;
      return count;
    }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(SessionTransport.native(writeGrace), TestClock.layer())), Effect.runPromise);
    expect(destroyed).toBe(1);
  });
});
