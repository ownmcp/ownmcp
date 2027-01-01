import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatError } from "@ownmcp.dev/bridge-sdk";
import type { Connection } from "@ownmcp.dev/bridge-sdk/connect";
import { MessageId, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { DateTime, Duration, Effect, Exit, Layer, Result, Schema, Scope, SubscriptionRef } from "effect";
import type { Happening } from "../../../../fixtures/chat/happening.ts";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import type { Enrolled } from "../../src/accounts.ts";
import { BridgeConnections } from "../../src/bridge/host.ts";
import { type BridgeIntegration, type BridgeWriteTool, layerBridges } from "../../src/bridge/provider.ts";
import { actionOver, enrolmentOf, fixtureSite, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "../platform-engine.ts";
import { chat, chatWith, postToRoom, room } from "./chat.ts";
import { chatPort } from "./port.ts";

const account = "c";

const text = "Hello";

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
});

const inRoom: Enrolled = { account, integration: chat, connection: 1, paused: false, bindings: [], folder: undefined };

const editInRoom: BridgeWriteTool = {
  ...postToRoom,
  definition: { ...postToRoom.definition, name: "edit_in_room" },
  write: { operation: "edit", input: (content) => ({ thread: content["room"] ?? null, messageId: "m-1", content: { text: content["text"] ?? null } }) },
};

const finding = (capabilities = chatBridge.capabilities): BridgeIntegration => {
  const held = chatWith([postToRoom, editInRoom], { capabilities });
  return { ...held, costs: { ...held.costs, edit: { class: "message", route: "send", weight: 1 } } };
};

const { descriptor } = chatBridge.capabilities;

const withoutFinding = { ...chatBridge.capabilities, descriptor: { ...descriptor, capabilities: descriptor.capabilities.filter((name) => name !== "findPost") } };

const started = async (held = finding(), answering: (connection: Connection, joined: number) => Connection = (connection) => connection) => {
  const root = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-bridge-check-"));
  closers.push(async () => rmSync(root, { recursive: true, force: true }));
  const scope = Effect.runSync(Scope.make());
  closers.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const { service, port, fill } = await Effect.runPromise(Scope.provide(chatPort([account]), scope));
  await seedAccounts(root, [account]);
  const source = sourceWith([inRoom]);
  const joined = Effect.map(SubscriptionRef.get(source), ([row]) => row?.connection ?? 0);
  const connections: BridgeConnections = { ...port, connection: (named) => Effect.zipWith(port.connection(named), joined, answering) };
  const target = testEndpoint(root);
  const lease = scriptedLease(() => Effect.succeed(fixtureSite().executor)).lease;
  const bridges = layerBridges([held]).pipe(Layer.provide(Layer.succeed(BridgeConnections)(connections)));
  const daemon = runDaemon(platformAt(root).place, target, undefined, Layer.merge(enrolmentOf(source, lease), bridges));
  await daemon.announced;
  closers.push(() => daemon.stop());
  const answered = async (name: string, input: unknown) => {
    const answer = await actionOver(target, name, input);
    return Result.isSuccess(answer) ? answer.success : answer.failure._tag;
  };
  const write = (intentId: string, { definition }: BridgeWriteTool = postToRoom) => ({ tool: definition.name, account, intentId });
  return {
    fill: () => fill(account, { until: Date.now() + 60_000, untilOrigin: "core" }),
    play: (...happenings: ReadonlyArray<Happening>) => Effect.runPromise(Effect.forEach(happenings, (happening) => service.play(happening), { discard: true })),
    send: (intentId: string, tool?: BridgeWriteTool) => answered("tool call", { ...write(intentId, tool), input: { room, text } }),
    check: (intentId: string, tool?: BridgeWriteTool) => answered("attempt check", write(intentId, tool)),
    show: (intentId: string) => answered("attempt show", write(intentId)),
    signInAgain: () => Effect.runPromise(SubscriptionRef.set(source, [{ ...inRoom, connection: 2 }])),
    counts: () => ({ looked: service.count("/post"), sent: service.count("/send") }),
  };
};

const at = (second: number) => `2026-12-01T12:00:0${second}.000Z`;

const maybe = expect.objectContaining({ state: "maybe_committed", retry: "check_first" });

const committed = (id: string, timestamp: string) => expect.objectContaining({ state: "committed", value: { request: expect.any(String), id, thread: { platform: "invented", account, id: room }, timestamp } });

describe("a check of a post to a chat", () => {
  test.each(["lost", "cut"] as const)("finds the message of a post whose reply was %s, with one lookup and without a second post", async (ends) => {
    const { play, send, check, show, counts } = await started();
    await play({ _tag: "NextWrite", ends, id: "m-1", at: at(1) });
    const seen = { sent: await send("i-1"), checked: await check("i-1"), shown: await show("i-1"), again: await check("i-1"), resent: await send("i-1"), counts: counts() };
    const end = committed("m-1", at(1));
    expect(seen).toEqual({ sent: "OutcomeUnknown", checked: end, shown: end, again: end, resent: { result: { duplicateOf: expect.any(String), outcome: "committed" } }, counts: { looked: 1, sent: 1 } });
  });

  test("finds its own message beside another one with the same text, after an echo of both", async () => {
    const { play, send, check, counts } = await started();
    await play({ _tag: "NextWrite", ends: "accepted", id: "m-1", at: at(1) });
    await send("i-1");
    await play({ _tag: "NextWrite", ends: "lost", id: "m-2", at: at(2) });
    const sent = await send("i-2");
    await play(...[1, 2].map((number): Happening => ({ _tag: "MessageSent", message: { chat: room, id: `m-${number}`, at: at(number), from: "me", text } })));
    expect({ sent, checked: await check("i-2"), counts: counts() }).toEqual({ sent: "OutcomeUnknown", checked: committed("m-2", at(2)), counts: { looked: 1, sent: 2 } });
  });

  test("leaves a post unclear that never reached the chat", async () => {
    const { play, send, check, show, counts } = await started();
    await play({ _tag: "NextWrite", ends: "unavailable" });
    expect({ sent: await send("i-1"), checked: await check("i-1"), shown: await show("i-1"), counts: counts() }).toEqual({ sent: "OutcomeUnknown", checked: maybe, shown: maybe, counts: { looked: 1, sent: 1 } });
  });

  test.each(["lost", "unavailable", "cut"] as const)("leaves a post unclear when its lookup ends as %s, and the next one finds the message", async (ends) => {
    const { play, send, check, show, counts } = await started();
    await play({ _tag: "NextWrite", ends: "lost", id: "m-1", at: at(1) }, { _tag: "NextLookup", ends });
    await send("i-1");
    expect({ failed: await check("i-1"), between: await show("i-1"), next: await check("i-1"), counts: counts() }).toEqual({ failed: maybe, between: maybe, next: committed("m-1", at(1)), counts: { looked: 2, sent: 1 } });
  });

  test("leaves a post unclear when the bridge names a message of another account", async () => {
    const posted = { id: MessageId.make("m-1"), thread: { platform: "invented", account: "d", id: ThreadId.make(room) }, timestamp: DateTime.makeUnsafe(at(1)), authorId: null, contentState: "normal" as const };
    const { play, send, check, show } = await started(finding(), (connection) => ({ ...connection, findPost: () => Effect.succeed(posted) }));
    await play({ _tag: "NextWrite", ends: "lost", id: "m-1", at: at(1) });
    expect({ sent: await send("i-1"), checked: await check("i-1"), shown: await show("i-1") }).toEqual({ sent: "OutcomeUnknown", checked: maybe, shown: maybe });
  });

  test("asks the connection of the newest sign-in, and leaves a post unclear that it does not know", async () => {
    const asked: Array<number> = [];
    const { play, send, check, signInAgain } = await started(finding(), (connection, joined) => ({ ...connection, findPost: () => Effect.sync(() => (asked.push(joined), null)) }));
    await play({ _tag: "NextWrite", ends: "lost", id: "m-1", at: at(1) });
    await send("i-1");
    const before = await check("i-1");
    await signInAgain();
    expect({ before, after: await check("i-1"), asked }).toEqual({ before: maybe, after: maybe, asked: [1, 2] });
  });

  test.each([
    ["Cooldown", new ChatError.RateLimited({ retryAfter: Duration.minutes(5) })],
    ["SignedOut", new ChatError.Unauthenticated({})],
  ] as const)("answers %s when the lookup ends so, because the person can act on it or wait", async (error, reason) => {
    const { play, send, check, show } = await started(finding(), (connection) => ({ ...connection, findPost: () => Effect.fail(new ChatError.ChatError({ platform: "invented", op: "findPost", reason })) }));
    await play({ _tag: "NextWrite", ends: "lost", id: "m-1", at: at(1) });
    await send("i-1");
    expect({ checked: await check("i-1"), shown: await show("i-1") }).toEqual({ checked: error, shown: maybe });
  });

  test("stores the found message under the receipt of the write", async () => {
    const { play, send, check } = await started();
    await play({ _tag: "NextWrite", ends: "lost", id: "m-1", at: at(1) });
    await send("i-1");
    const { receipt, value } = Schema.decodeUnknownSync(Schema.Struct({ receipt: Schema.String, value: Schema.Struct({ request: Schema.String }) }))(await check("i-1"));
    expect(value.request).toBe(receipt);
  });

  test("looks up no edit, because the lookup finds posts", async () => {
    const { play, send, check, counts } = await started();
    await play({ _tag: "NextWrite", ends: "lost", id: "m-1", at: at(1) });
    expect({ sent: await send("i-1", editInRoom), checked: await check("i-1", editInRoom), looked: counts().looked }).toEqual({ sent: "OutcomeUnknown", checked: maybe, looked: 0 });
  });

  test("asks nothing while the queue of the account is full", async () => {
    const { play, send, check, show, counts, fill } = await started();
    await play({ _tag: "NextWrite", ends: "lost", id: "m-1", at: at(1) });
    await send("i-1");
    fill();
    expect({ checked: await check("i-1"), shown: await show("i-1"), looked: counts().looked }).toEqual({ checked: maybe, shown: maybe, looked: 0 });
  });

  test("asks nothing of a bridge that declares no lookup", async () => {
    const { play, send, check, counts } = await started(finding(withoutFinding));
    await play({ _tag: "NextWrite", ends: "lost", id: "m-1", at: at(1) });
    await send("i-1");
    expect({ checked: await check("i-1"), counts: counts() }).toEqual({ checked: maybe, counts: { looked: 0, sent: 1 } });
  });
});
