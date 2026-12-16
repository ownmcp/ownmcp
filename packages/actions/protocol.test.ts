import { expect, test } from "bun:test";
import { Effect, Fiber, Queue } from "effect";
import { RpcClient, type RpcMessage, RpcSerialization } from "effect/rpc";

test("a reply whose write started before the client ran reaches the client", async () => {
  const reply: RpcMessage.ResponseExitEncoded = { _tag: "Exit", requestId: 0, exit: { _tag: "Success", value: null } };
  const received = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let write: (clientId: number, response: RpcMessage.FromServerEncoded) => Effect.Effect<void> = () => Effect.void;
        const protocol = yield* RpcClient.Protocol.make((write_) => {
          write = write_;
          return Effect.succeed({ send: () => Effect.void, supportsAck: false, supportsTransferables: false, codecFor: RpcSerialization.ndjson.codecFor });
        });
        const received = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
        const pending = write(0, reply);
        yield* Effect.forkScoped(protocol.run(0, (message) => Queue.offer(received, message)), { startImmediately: true });
        yield* pending;
        return yield* Queue.clear(received);
      }),
    ),
  );
  expect(received).toEqual([reply]);
});
