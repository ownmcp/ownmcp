import { describe, expect, test } from "bun:test";
import type { Connection } from "@ownmcp.dev/bridge-sdk/connect";
import { ChatError } from "@ownmcp.dev/bridge-sdk";
import type { WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { AccountPaused, type Host, type HostedExecutor } from "@ownmcp.dev/core/executor";
import { Admitted } from "@ownmcp.dev/core/journal";
import { Context, Effect, Result, type Schema, Stream } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import { chatPort, portOver } from "../../test/bridge/port.ts";
import { BridgeConnections, bridgeLease } from "./host.ts";

const account = "account-a";

const claim = "claim-1";

const hostOf = ({ host }: HostedExecutor): Host => {
  if (host === undefined) throw new Error("The lease of a bridge gives no host.");
  return host;
};

const reading = (host: Host, operation: string, input: Schema.Json, unpaused: Parameters<Host["read"]>[0]["unpaused"] = Effect.void) => Effect.result(host.read({ operation, input, account, unpaused }));

const writing = (host: Host, operation: string, input: Schema.Json, notAfter = Number.MAX_SAFE_INTEGER) => Effect.result(host.write({ operation, input, account, notAfter }).pipe(Effect.provideService(Admitted, { claim, account })));

const overChat = <A>(use: (host: Host, chat: Effect.Success<ReturnType<typeof chatPort>>) => Effect.Effect<A>, network?: Parameters<typeof chatPort>[1]) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const chat = yield* chatPort([account], network);
        return yield* use(hostOf(yield* bridgeLease(chatBridge, chat.port, account).acquire("bridge:chat", { unpaused: Effect.void })), chat);
      }),
    ).pipe(Effect.orDie),
  );

const over = <A>(connection: Partial<Connection>, use: (host: Host) => Effect.Effect<A>, capabilities = chatBridge.capabilities) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(bridgeLease({ capabilities }, portOver(new Map([[account, { events: Stream.empty, ...connection }]])).port, account).acquire("bridge:chat", { unpaused: Effect.void }), (executor) => use(hostOf(executor)))).pipe(Effect.orDie));

const message = (id: string) => ({ chat: "room", id, at: "2026-12-01T10:00:00.000Z", from: "ada", text: `Hello ${id}` });

const page = { thread: "room", direction: "backward", limit: 2 };

const post = { thread: "room", content: { text: "Hello" } };

describe("the port of the connections", () => {
  test("gives no connection until a worker fills it", async () => {
    const port = Context.get(Context.empty(), BridgeConnections);
    const seen = await Effect.runPromise(Effect.scoped(Effect.result(bridgeLease(chatBridge, port, account).acquire("bridge:chat", { unpaused: Effect.void }))));
    expect(Result.isFailure(seen) && seen.failure).toMatchObject({ _tag: "SessionUnavailable", account });
    expect(port.busy(account)).toBeUndefined();
    expect(await Effect.runPromise(port.health(account))).toBeUndefined();
  });

  test("gets each connection back at the end of the call", async () => {
    const { port, given, open } = portOver(new Map([[account, { events: Stream.empty }]]));
    const during = await Effect.runPromise(Effect.scoped(Effect.map(bridgeLease(chatBridge, port, account).acquire("bridge:chat", { unpaused: Effect.void }), open)));
    expect({ during, after: open(), given: given() }).toEqual({ during: 1, after: 0, given: 1 });
  });

  test("a bridge answers no request of a website", async () => {
    const { port } = portOver(new Map([[account, { events: Stream.empty }]]));
    const request = { account, operation: "history", method: "GET", url: "https://chat.invented.example" };
    const ends = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(bridgeLease(chatBridge, port, account).acquire("bridge:chat", { unpaused: Effect.void }), ({ prepare, read, write }) =>
          Effect.all([Effect.flip(prepare(request)), Effect.flip(read(request)), Effect.flip(write(request).pipe(Effect.provideService(Admitted, { claim, account })))]),
        ),
      ).pipe(Effect.orDie),
    );
    expect(ends.map(({ _tag }) => _tag)).toEqual(["OriginDenied", "OriginDenied", "OriginDenied"]);
  });
});

describe("what a bridge reads", () => {
  test("a page of history, a message, a thread and an operation of its own", async () => {
    const answers = await overChat((host, { service }) =>
      Effect.gen(function* () {
        yield* service.play({ _tag: "HistoryHeld", chat: "room", messages: [message("m-3"), message("m-2"), message("m-1")] });
        yield* service.play({ _tag: "MessageSent", message: message("m-4") });
        yield* service.play({ _tag: "ChatSeen", chat: "room", kind: "channel", name: "Room" });
        yield* service.play({ _tag: "AnswerHeld", operation: "list_rooms", answer: { rooms: ["room"] } });
        return yield* Effect.all([reading(host, "history", page), reading(host, "fetchMessage", { thread: "room", messageId: "m-4" }), reading(host, "getThread", { thread: "room" }), reading(host, "list_rooms", {})]);
      }),
    );
    expect(answers.map(Result.getOrThrow)).toMatchObject([{ rows: [{ id: "m-3", text: "Hello m-3", thread: { platform: "invented", account, id: "room" } }, { id: "m-2" }], more: "yes", reached: "m-2" }, { id: "m-4", timestamp: "2026-12-01T10:00:00.000Z" }, { kind: "channel", name: "Room" }, { rooms: ["room"] }]);
  });

  test("a history that comes later is an answer without rows and without the id of its request", async () => {
    const answer = await overChat((host, { service }) => Effect.andThen(service.play({ _tag: "HistoryHeld", chat: "room", messages: [], later: true }), reading(host, "history", page)));
    expect(Result.getOrThrow(answer)).toEqual({ rows: [], later: true });
  });

  test("nothing once the account is paused", async () => {
    const seen = await overChat((host, { service }) => Effect.map(reading(host, "history", page, Effect.fail(new AccountPaused({ account }))), (answer) => ({ answer, calls: service.count("/older") })));
    expect(Result.isFailure(seen.answer) && seen.answer.failure._tag).toBe("AccountPaused");
    expect(seen.calls).toBe(0);
  });

  test.each([
    ["is no history", { history: () => Effect.succeed({ rows: 1 } as never) }],
    ["is missing", { history: () => undefined as never }],
    ["never comes, since the bridge throws", { history: () => { throw new Error("broken"); } }],
    ["never comes, since the bridge stops itself", { history: () => Effect.interrupt }],
  ] as const)("an answer that %s", async (_, connection) => {
    const answer = await over(connection, (host) => reading(host, "history", page));
    expect(Result.isFailure(answer) && answer.failure._tag).toBe("UpstreamChanged");
  });
});

describe("what a bridge writes", () => {
  test("carries the id of the attempt and the address of the account", async () => {
    const seen: Array<unknown> = [];
    const taken = (request: { readonly id: string }) => Effect.sync((): WriteOutcome => (seen.push(request), { _tag: "Submitted", request: request.id as never, reference: "r-1" }));
    const answers = await over({ post: taken, edit: taken, delete: taken }, (host) =>
      Effect.all([writing(host, "post", post), writing(host, "edit", { ...post, messageId: "m-1" }), writing(host, "delete", { thread: "room", messageId: "m-1", authorId: null, isSelf: true, scope: "everyone" })]),
    );
    expect(answers.map(Result.getOrThrow)).toEqual([1, 2, 3].map(() => ({ request: claim, reference: "r-1" })));
    const thread = { platform: "invented", account, id: "room" };
    expect(seen).toEqual([
      { id: claim, thread, content: { text: "Hello" } },
      { id: claim, thread, messageId: "m-1", content: { text: "Hello" } },
      { id: claim, thread, messageId: "m-1", authorId: null, isSelf: true, scope: "everyone" },
    ]);
  });

  test("reaches a connection that keeps its functions on its class", async () => {
    class Kept implements Connection {
      readonly events = Stream.empty;
      sent = 0;
      post({ id }: { readonly id: WriteOutcome["request"] }) {
        return Effect.sync((): WriteOutcome => ((this.sent += 1), { _tag: "Submitted", request: id }));
      }
    }
    const connection = new Kept();
    const { port } = portOver(new Map([[account, connection]]));
    const answer = await Effect.runPromise(Effect.scoped(Effect.flatMap(bridgeLease(chatBridge, port, account).acquire("bridge:chat", { unpaused: Effect.void }), (executor) => writing(hostOf(executor), "post", post))).pipe(Effect.orDie));
    expect({ answer: Result.getOrThrow(answer), sent: connection.sent }).toEqual({ answer: { request: claim }, sent: 1 });
  });

  test("stays without a known end when the service answers with 400", async () => {
    let sent = 0;
    const refusing: Parameters<typeof chatPort>[1] = (inner) => ({ ...inner, fetch: (input, init) => (String(input).endsWith("/send") ? ((sent += 1), Promise.resolve(new Response("", { status: 400 }))) : inner.fetch(input, init)) });
    const answer = await overChat((host) => writing(host, "post", post), refusing);
    expect(Result.isFailure(answer) && answer.failure._tag).toBe("ReplyLost");
    expect(sent).toBe(1);
  });

  const cutOff = () => {
    let isFirst = true;
    const body = new ReadableStream<Uint8Array>({ pull: (controller) => (isFirst ? ((isFirst = false), controller.enqueue(new TextEncoder().encode('{"id":'))) : controller.error(new Error("The connection was cut."))) });
    return new Response(body, { status: 200 });
  };
  const brokenAnswers = [
    ["500", () => new Response("", { status: 500 })],
    ["502", () => new Response("", { status: 502 })],
    ["503", () => new Response("", { status: 503 })],
    ["half an answer", cutOff],
  ] as const;

  test.each(brokenAnswers)("stays without a known end when the service answers with %s", async (_, answered) => {
    let sent = 0;
    const breaking: Parameters<typeof chatPort>[1] = (inner) => ({ ...inner, fetch: (input, init) => (String(input).endsWith("/send") ? ((sent += 1), Promise.resolve(answered())) : inner.fetch(input, init)) });
    const answer = await overChat((host) => writing(host, "post", post), breaking);
    expect({ failure: Result.isFailure(answer) && answer.failure._tag, sent }).toEqual({ failure: "ReplyLost", sent: 1 });
  });

  test.each(brokenAnswers)("stays without a known end when the service answers with %s and the bridge reports it as a refusal, like a failed read", async (_, answered) => {
    let sent = 0;
    const away = new ChatError.PlatformUnavailable({ retry: "retry" });
    const careless = ({ id }: { readonly id: WriteRequestId }) =>
      Effect.tryPromise(async () => {
        sent += 1;
        const response = answered();
        if (!response.ok) throw new Error(String(response.status));
        await response.json();
      }).pipe(
        Effect.as<WriteOutcome>({ _tag: "Submitted", request: id }),
        Effect.catch(() => Effect.succeed<WriteOutcome>({ _tag: "Rejected", request: id, reason: away })),
      );
    const answer = await over({ post: careless }, (host) => writing(host, "post", post));
    expect({ failure: Result.isFailure(answer) && answer.failure._tag, sent }).toEqual({ failure: "ReplyLost", sent: 1 });
  });

  test.each([
    ["answers nothing", () => undefined as never],
    ["throws", () => { throw new Error("broken"); }],
    ["dies", () => Effect.die(new Error("broken"))],
    ["stops itself", () => Effect.interrupt],
    ["fails", () => Effect.fail(new ChatError.ChatError({ platform: "invented", op: "post", reason: new ChatError.Forbidden({}) })) as never],
  ] as const)("has no known end when the bridge %s", async (_, ending) => {
    const answer = await over({ post: ending }, (host) => writing(host, "post", post));
    expect(Result.isFailure(answer) && answer.failure._tag).toBe("ReplyLost");
  });

  test("is not sent past its deadline", async () => {
    let sent = 0;
    const answer = await over({ post: ({ id }) => Effect.sync((): WriteOutcome => ((sent += 1), { _tag: "Submitted", request: id })) }, (host) => writing(host, "post", post, Date.now() - 1));
    expect(Result.isFailure(answer) && answer.failure._tag).toBe("ReplyLost");
    expect(sent).toBe(0);
  });
});

describe("a write that only this bridge has", () => {
  const { capabilities } = chatBridge;
  const declared = { ...capabilities, operations: [...capabilities.operations, { name: "leave_room", effect: "write" as const, input: { type: "object" } }] };
  const left = async (outcomeOf: (request: WriteRequestId) => WriteOutcome) => {
    const asked: Array<unknown> = [];
    const run = (input: Schema.Json, id: WriteRequestId) => Effect.sync(() => (asked.push([input, id]), outcomeOf(id)));
    return { answer: await over({ operations: { leave_room: { effect: "write", run } } }, (host) => writing(host, "leave_room", { room: "room" }), declared), asked };
  };

  test("runs once with its input and the id of the attempt", async () => {
    const { answer, asked } = await left((request) => ({ _tag: "Submitted", request }));
    expect({ answer: Result.isSuccess(answer) && answer.success, asked }).toEqual({ answer: { request: claim }, asked: [[{ room: "room" }, claim]] });
  });

  test.each([
    ["no known end", (request: WriteRequestId): WriteOutcome => ({ _tag: "Unknown", request })],
    ["a server error", (request: WriteRequestId): WriteOutcome => ({ _tag: "Rejected", request, reason: new ChatError.PlatformUnavailable({ retry: "retry" }) })],
  ])("runs once and stays unclear after %s", async (_, outcomeOf) => {
    const { answer, asked } = await left(outcomeOf);
    expect({ failure: Result.isFailure(answer) && answer.failure._tag, sent: asked.length }).toEqual({ failure: "ReplyLost", sent: 1 });
  });
});

describe("an operation that the bridge cannot run", () => {
  const { capabilities } = chatBridge;
  const without = (...left: ReadonlyArray<string>) => ({ ...capabilities, operations: [], messaging: [], descriptor: { ...capabilities.descriptor, capabilities: capabilities.descriptor.capabilities.filter((held) => !left.includes(held)) } });
  const cases = [
    ["is not declared", without("history", "post"), "history", page, "post", post],
    ["is not known", capabilities, "list_people", {}, "leave_room", {}],
    ["has another effect", capabilities, "post", post, "list_rooms", {}],
    ["gets another input", capabilities, "history", { ...page, id: "mine" }, "post", { ...post, content: { text: "Hello", files: [] } }],
    ["hands over a file", capabilities, "download", {}, "download", {}],
    ["cannot send on any route", { ...capabilities, messaging: [] }, "getRoom", {}, "post", post],
  ] as const;

  test.each(cases)("%s, so it ends as refused and reaches nothing", async (_, declared, read, asked, write, written) => {
    let reached = 0;
    const run = () => Effect.sync(() => ((reached += 1), undefined as never));
    const connection: Partial<Connection> = { history: run, post: run, download: run, operations: { list_rooms: { effect: "read", run }, list_people: { effect: "read", run }, leave_room: { effect: "write", run } } };
    const [reads, writes] = await over(connection, (host) => Effect.all([reading(host, read, asked), writing(host, write, written)]), declared);
    expect(Result.isFailure(reads) && reads.failure).toMatchObject({ _tag: "ProofFailed", failure: { _tag: "Rejected", error: "RequestDenied" } });
    expect(Result.isFailure(writes) && writes.failure).toMatchObject({ _tag: "Rejected", error: "RequestDenied" });
    expect(reached).toBe(0);
  });

  test("has no function in the connection, so it ends as refused", async () => {
    const [reads, writes] = await over({}, (host) => Effect.all([reading(host, "history", page), writing(host, "post", post)]));
    expect(Result.isFailure(reads) && reads.failure).toMatchObject({ _tag: "ProofFailed", failure: { error: "RequestDenied" } });
    expect(Result.isFailure(writes) && writes.failure).toMatchObject({ _tag: "Rejected", error: "RequestDenied" });
  });
});
