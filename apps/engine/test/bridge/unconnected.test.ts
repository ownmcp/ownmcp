import { expect, test } from "bun:test";
import { type Network, NotConnected } from "@ownmcp.dev/bridge-sdk";
import type { Connection, HealthState } from "@ownmcp.dev/bridge-sdk/connect";
import { ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { Duration, Effect, Exit, Scope, Stream } from "effect";
import capabilities from "../../../../fixtures/chat/capabilities.json";
import { startService } from "../../../../fixtures/chat/service.ts";
import { connected } from "./port.ts";

const unreachable = (address: string | URL | Request) => Promise.reject(new NotConnected({ origin: new URL(address instanceof Request ? address.url : address).origin, code: "ENOTFOUND" }));

const connection = (network: (inner: Network) => Network) => Effect.flatMap(startService({ token: "token-1" }), (service) => connected(service, "a", network));

const healthOf = ({ events }: Connection, state: HealthState) => events.pipe(Stream.filter((event) => event._tag === "Health" && event.state === state), Stream.take(1), Stream.runDrain, Effect.timeout("5 seconds"));

const writing = (id: string) => ({ id: WriteRequestId.make(id), thread: { platform: capabilities.descriptor.platform, account: "a", id: ThreadId.make("chat-1") }, content: { text: "An invented text" } });

test("the invented bridge rejects a write that found no way to its provider, and knows nothing of one that broke", async () => {
  const outcomes = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let fetch: Network["fetch"] = unreachable;
        const open = yield* connection((inner) => ({ ...inner, fetch: (...asked) => fetch(...asked) }));
        yield* healthOf(open, "ready");
        const unsent = yield* open.post?.(writing("w-1")) ?? Effect.die("no post");
        fetch = () => Promise.reject(new TypeError("The connection broke."));
        return [unsent, yield* open.post?.(writing("w-2")) ?? Effect.die("no post")];
      }),
    ),
  );
  expect(outcomes).toMatchObject([{ _tag: "Rejected", reason: { _tag: "Transport", retry: "retry" } }, { _tag: "Unknown" }]);
});

test("the invented bridge connects once its provider can be found again", async () => {
  let asked = 0;
  const open = connection((inner) => ({ ...inner, webSocket: (address, options) => ((asked += 1) === 1 ? unreachable(address) : inner.webSocket(address, options)) }));
  await Effect.runPromise(Effect.scoped(Effect.flatMap(open, (held) => healthOf(held, "ready"))));
  expect(asked).toBe(2);
});

test("the invented bridge ends at once while its socket still waits for an address", async () => {
  const waiting = Promise.withResolvers<AbortSignal | null | undefined>();
  const took = await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const open = yield* Scope.provide(
        connection((inner) => ({
          ...inner,
          webSocket: (_, { signal } = {}) => {
            waiting.resolve(signal);
            return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
          },
        })),
        scope,
      );
      yield* Effect.forkIn(Stream.runDrain(open.events), scope, { startImmediately: true });
      yield* Effect.promise(() => waiting.promise);
      return yield* Effect.timed(Scope.close(scope, Exit.void)).pipe(Effect.timeout("5 seconds"));
    }),
  );
  expect(Duration.toMillis(took[0])).toBeLessThan(1_000);
  expect((await waiting.promise)?.aborted).toBe(true);
});
