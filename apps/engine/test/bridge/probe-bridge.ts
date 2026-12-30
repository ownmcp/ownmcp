import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import type { BridgeEvent, BridgeFailure, Change } from "@ownmcp.dev/bridge-sdk/connect";
import { MessageId, PersonId, Position, RouteId, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import type { Message } from "@ownmcp.dev/bridge-sdk/message";
import { WriteOutcome } from "@ownmcp.dev/bridge-sdk/post";
import { Cause, DateTime, Effect, Option, Queue, Schema, Stream } from "effect";
import { ChatError } from "effect/chat";
import { limits } from "../../src/bridge/limits.ts";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";

const Flood = Schema.decodeUnknownSync(Schema.Struct({ events: Schema.Int, bytes: Schema.Int, limited: Schema.optionalKey(Schema.Boolean) }));
const Kept = Schema.decodeUnknownSync(Schema.Struct({ key: Schema.String, add: Schema.String, size: Schema.optionalKey(Schema.Int) }));

const Texts = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const at = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

export const readingRoute = RouteId.make("reading");

export const probeBridge = (mark: string): Bridge => {
  const noted = (line: string) => {
    if (mark !== "") appendFileSync(mark, `${line}\n`);
  };
  return {
    ...chatBridge,
    capabilities: { ...chatBridge.capabilities, routes: [...chatBridge.capabilities.routes, { ...chatBridge.capabilities.routes[0], id: readingRoute }], messaging: [...chatBridge.capabilities.messaging, { capability: "messaging.read", route: readingRoute, self: null }] },
    state: {
      migrate: ({ from, to }, held) => {
        noted(`step ${from} ${to}`);
        const plant = text(held.get("plant") ?? new Uint8Array());
        const isLast = to === 3;
        if (plant === "throws") throw new Error("canary-of-an-exception");
        if (plant === "loops") for (;;);
        if (plant === "kills" && isLast && readFileSync(mark, "utf8").split("\n").filter((line) => line === `step ${from} ${to}`).length === 1) process.kill(process.pid, "SIGKILL");
        if (plant === "empties") return new Map();
        return new Map([...held, ["session", new TextEncoder().encode(`${text(held.get("session") ?? new Uint8Array())} ${to}`)]]);
      },
      opens: (held) => text(held.get("plant") ?? new Uint8Array()) !== "unreadable",
    },
    connect: ({ binding, store, directory }) =>
      Effect.gen(function* () {
        noted(`start ${binding.account}`);
        if (existsSync(path.join(directory, "crash"))) process.exit(4);
        if (existsSync(path.join(directory, "signed-out"))) return yield* new ChatError.ChatError({ platform: "probe", op: "connect", reason: new ChatError.Unauthenticated({}) });
        if (existsSync(path.join(directory, "slow-start"))) yield* Effect.sleep("2 seconds");
        if (existsSync(path.join(directory, "renews"))) {
          const renewed = Effect.gen(function* () {
            noted("renewal sent");
            yield* Effect.sleep(existsSync(path.join(directory, "slow-renewal")) ? "4 seconds" : "500 millis");
            yield* store.transact(["token"], () => ({ set: new Map([["token", new TextEncoder().encode("new")]]), result: null }));
          });
          yield* Effect.uninterruptible(Effect.orDie(renewed));
        }
        const events = yield* Queue.unbounded<BridgeEvent, BridgeFailure | Cause.Done>();
        const batch = (number: number, bytes: number): BridgeEvent => ({
          _tag: "Batch",
          source: "live",
          changes: [{ _tag: "MessageDeleted", thread: { platform: "probe", account: binding.account, id: ThreadId.make("x".repeat(Math.max(1, bytes))) }, messageId: MessageId.make(String(number)) }],
        });
        const message = (id: string, inThread: string, size: number, said = "canary-of-a-message"): Message => ({ id: MessageId.make(id), thread: { platform: "probe", account: binding.account, id: inThread as ThreadId }, timestamp: at, contentState: "normal", author: { id: PersonId.make("p"), isSelf: false }, text: said, mentions: [], attachments: [{ id: "f", size }] });
        const created = (...given: Parameters<typeof message>): Change => ({ _tag: "MessageCreated", message: message(...given) });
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
          events: Stream.concat(existsSync(path.join(directory, "speaks-first")) ? Stream.make<BridgeEvent[]>(batch(1, 1), { _tag: "Health", state: "rate_limited", until: at }) : Stream.empty, Stream.fromEffectRepeat(Queue.take(events))),
          download: ({ maxBytes }) => Effect.succeed({ from: 0, size: maxBytes, content: Stream.map(Stream.rechunk(Stream.range(1, Math.ceil(maxBytes / 524_288)), 1), () => new Uint8Array(524_288).fill(7)).pipe(Stream.ensuring(Effect.sync(() => noted("download over")))) }),
          history: () =>
            Effect.sync(() => {
              noted("history read");
              return { _tag: "Page", rows: [message("1", "t", 1), message("2", "t", 2 ** 53), message("3", "t", 3)], reached: Position.make("p"), more: "yes" };
            }),
          post: ({ id, content }) => {
            if (content.text === "throws") throw new Error("canary-of-an-exception");
            return Effect.gen(function* () {
              for (const file of content.files ?? []) for (const reading of ["first", "second"]) noted(`${reading} file ${text(yield* Stream.runFold(Stream.orDie(file.content), () => new Uint8Array(0), (sum, part) => new Uint8Array(Buffer.concat([sum, part]))))}`);
              noted(`sent ${content.text}`);
              if (content.text === "exit") process.exit(3);
              if (content.text === "hang") return yield* Effect.never;
              return WriteOutcome.cases.Submitted.make({ request: id });
            });
          },
          operations: {
            echo: { effect: "read", run: Effect.succeed },
            slow: { effect: "read", run: (input) => Effect.delay(Effect.succeed(input), "1500 millis") },
            hang: { effect: "read", run: () => Effect.never },
            exit: { effect: "read", run: () => Effect.sync(() => process.exit(3)) },
            loop: { effect: "read", run: () => Effect.sync(() => { for (;;); }) },
            throws: { effect: "read", run: () => Effect.sync(() => { throw new Error("canary-of-an-exception"); }) },
            throwsAtOnce: { effect: "read", run: () => { throw new Error("canary-of-an-exception"); } },
            interrupts: { effect: "read", run: () => Effect.interrupt },
            large: { effect: "read", run: () => Effect.sync(() => "a".repeat(limits.messageBytes)) },
            steady: {
              effect: "read",
              run: () =>
                Effect.sync(() => {
                  const until = performance.now() + 8_000;
                  const next = (number: number) => {
                    Queue.offerUnsafe(events, batch(number, 1));
                    if (performance.now() < until) setImmediate(next, number + 1);
                  };
                  next(1);
                  return null;
                }),
            },
            sizes: { effect: "read", run: () => Effect.flatMap(store.keys(""), (keys) => store.transact(keys, (held) => ({ result: [...held.values()].map(({ length }) => length) }))) },
            oddFiles: {
              effect: "read",
              run: () =>
                Effect.sync(() => {
                  Queue.offerUnsafe(events, { _tag: "Batch", source: "live", changes: [created("1", "t", 1), created("2", "t", 2 ** 53), created("3", "t", 3), created("4", "", 4)], checkpoint: { scope: "account", epoch: "e", after: null, value: "c" } });
                  return null;
                }),
            },
            oddTexts: {
              effect: "read",
              run: (input) =>
                Effect.sync(() => {
                  Queue.offerUnsafe(events, { _tag: "Batch", source: "live", changes: Texts(input).map((said, index) => created(String(index), "t", 1, said)) });
                  return input;
                }),
            },
            brings: {
              effect: "read",
              run: (count) =>
                Effect.sync(() => {
                  for (let number = 1; number <= Number(count); number += 1) Queue.offerUnsafe(events, batch(number, 1));
                  return count;
                }),
            },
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
            empty: { effect: "read", run: () => Effect.flatMap(store.keys(""), (keys) => store.transact(keys, () => ({ remove: keys, result: null }))) },
          },
        };
      }),
  };
};
