import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import candidate from "../../../../fixtures/chat/candidate.ts";
import { Hello, Welcome } from "../../../../fixtures/chat/service.ts";
import { engineWith } from "./harness.ts";

const refusals = 6;

const welcome = JSON.stringify(Schema.encodeSync(Welcome)({ welcome: true, numbering: "n1" }));

const attempts = Effect.gen(function* () {
  const at: Array<number> = [];
  const enough = Promise.withResolvers<void>();
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request, listening) => {
          at.push(performance.now());
          if (at.length === refusals + 2) enough.resolve();
          return at.length === refusals + 1 && listening.upgrade(request) ? undefined : new Response(null, { status: 503 });
        },
        websocket: {
          message: (socket, text) => {
            if (!Schema.is(Hello)(JSON.parse(String(text)))) return;
            socket.send(welcome);
            socket.close();
          },
        },
      }),
    ),
    (listening) => Effect.promise(() => listening.stop(true)),
  );
  const { session } = yield* candidate.stage({ self: "person-1", starts: "linked", route: "linked" });
  const engine = yield* engineWith({ bridge: chatBridge, account: "account-1", route: "linked", reach: ({ pathname }) => `ws://127.0.0.1:${server.port}${pathname}`, session });
  yield* engine.connect;
  yield* Effect.promise(() => enough.promise);
  return at;
}).pipe(Effect.scoped);

test("the invented bridge waits longer after each refused socket, and starts over after a welcome", async () => {
  const at = await Effect.runPromise(attempts);
  const pauses = at.slice(1).map((time, index) => time - (at[index] ?? 0));
  const [longest = 0, afterTheWelcome = Infinity] = pauses.slice(-2);
  expect((at[refusals] ?? 0) - (at[0] ?? 0)).toBeGreaterThanOrEqual(20 + 40 + 80 + 160 + 320 + 640 - 10);
  expect(afterTheWelcome).toBeLessThan(longest);
});
