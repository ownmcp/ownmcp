import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import type { BridgeEvent, BridgeFailure } from "@ownmcp.dev/bridge-sdk/connect";
import { MessageId, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { WriteOutcome } from "@ownmcp.dev/bridge-sdk/post";
import { Cause, DateTime, Effect, Option, Queue, Schema, Stream } from "effect";
import { ChatError } from "effect/chat";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";

const Flood = Schema.decodeUnknownSync(Schema.Struct({ events: Schema.Int, bytes: Schema.Int, limited: Schema.optionalKey(Schema.Boolean) }));
const Kept = Schema.decodeUnknownSync(Schema.Struct({ key: Schema.String, add: Schema.String, size: Schema.optionalKey(Schema.Int) }));

const at = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

export const probeBridge = (mark: string): Bridge => {
  const noted = (line: string) => {
    if (mark !== "") appendFileSync(mark, `${line}\n`);
  };
  return {
    ...chatBridge,
    connect: ({ binding, store, directory }) =>
      Effect.gen(function* () {
        noted(`start ${binding.account}`);
        if (existsSync(path.join(directory, "crash"))) process.exit(4);
        if (existsSync(path.join(directory, "signed-out"))) return yield* new ChatError.ChatError({ platform: "probe", op: "connect", reason: new ChatError.Unauthenticated({}) });
        const events = yield* Queue.unbounded<BridgeEvent, BridgeFailure | Cause.Done>();
        const batch = (number: number, bytes: number): BridgeEvent => ({
          _tag: "Batch",
          source: "live",
          changes: [{ _tag: "MessageDeleted", thread: { platform: "probe", account: binding.account, id: ThreadId.make("x".repeat(Math.max(1, bytes))) }, messageId: MessageId.make(String(number)) }],
        });
        const lost = new ChatError.ChatError({ platform: "probe", op: "flood", reason: new ChatError.Transport({ retry: "retry" }) });
        const added = (key: string, add: string, size: number) =>
          store.transact([key], (held) => {
            const next = `${Option.match(Option.fromUndefinedOr(held.get(key)), { onNone: () => "", onSome: text })}${add}`.padEnd(size, "-");
            return { set: new Map([[key, new TextEncoder().encode(next)]]), result: next.length };
          });
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Effect.sleep(existsSync(path.join(directory, "slow-end")) ? "3 seconds" : "200 millis");
            const saved = yield* Effect.result(added("end", "saved", 0));
            noted(`end ${saved._tag}`);
          }),
        );
        return {
          events: Stream.fromEffectRepeat(Queue.take(events)),
          download: ({ maxBytes }) => Effect.succeed({ from: 0, size: maxBytes, content: Stream.map(Stream.rechunk(Stream.range(1, Math.ceil(maxBytes / 524_288)), 1), () => new Uint8Array(524_288).fill(7)).pipe(Stream.ensuring(Effect.sync(() => noted("download over")))) }),
          post: ({ id, content }) =>
            Effect.gen(function* () {
              if (content.files !== undefined) for (const file of content.files) noted(`file ${text(yield* Stream.runFold(Stream.orDie(file.content), () => new Uint8Array(0), (sum, part) => new Uint8Array(Buffer.concat([sum, part]))))}`);
              noted(`sent ${content.text}`);
              if (content.text === "exit") process.exit(3);
              if (content.text === "hang") return yield* Effect.never;
              return WriteOutcome.cases.Submitted.make({ request: id });
            }),
          operations: {
            echo: { effect: "read", run: Effect.succeed },
            slow: { effect: "read", run: (input) => Effect.delay(Effect.succeed(input), "1500 millis") },
            hang: { effect: "read", run: () => Effect.never },
            exit: { effect: "read", run: () => Effect.sync(() => process.exit(3)) },
            loop: { effect: "read", run: () => Effect.sync(() => { for (;;); }) },
            throws: { effect: "read", run: () => Effect.sync(() => { throw new Error("canary-of-an-exception"); }) },
            flood: {
              effect: "read",
              run: (input) =>
                Effect.suspend(() => {
                  const { events: count, bytes, limited = false } = Flood(input);
                  for (let number = 1; number <= count; number += 1) Queue.offerUnsafe(events, batch(number, bytes));
                  if (!limited) return Effect.as(Effect.andThen(Effect.sleep("100 millis"), Effect.sync(() => noted(`left ${Queue.sizeUnsafe(events)}`))), count);
                  Queue.offerUnsafe(events, { _tag: "Health", state: "rate_limited", until: at });
                  return Effect.fail(lost);
                }),
            },
            add: {
              effect: "read",
              run: (input) => {
                const { key, add, size = 0 } = Kept(input);
                return added(key, add, size);
              },
            },
            keys: { effect: "read", run: () => store.keys("") },
          },
        };
      }),
  };
};
