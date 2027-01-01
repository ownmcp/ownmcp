import { describe, expect, test } from "bun:test";
import { LoginAttemptId } from "@ownmcp.dev/bridge-sdk/attempt";
import type { BridgeEvent } from "@ownmcp.dev/bridge-sdk/connect";
import { HistoryRequestId } from "@ownmcp.dev/bridge-sdk/history";
import { MessageId, RouteId, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { FileStopped } from "@ownmcp.dev/bridge-sdk/media";
import { WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { Duration, Effect, Fiber, Redacted, Schema, type Scope, Stream } from "effect";
import capabilities from "../../../../fixtures/chat/capabilities.json";
import { savedSession } from "../../../../fixtures/chat/bridge.ts";
import type { Happening } from "../../../../fixtures/chat/happening.ts";
import { type Service, startService } from "../../../../fixtures/chat/service.ts";
import { endsBefore, scratch } from "../../test/bridge/folder.ts";
import { digestOf, engineWith } from "../../test/bridge/harness.ts";
import { pooled } from "../../test/bridge/pooled.ts";
import { bridge as libraryBridge } from "../../test/bridge/library.ts";
import { savedAt } from "../../test/bridge/saved.ts";
import { settled } from "../../test/bridge/worker.ts";
import type { StepNews } from "../sign-in-steps.ts";
import type { BridgeAccount } from "./pool.ts";
import type { BridgeCalls } from "./remote.ts";

const at = "2026-12-01T10:00:00.000Z";
const session = savedSession({ token: "token-1", person: "person-1" });
const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);
const Token = Schema.fromJsonString(Schema.Struct({ token: Schema.String }));
const tokenIn = (saved: ReadonlyMap<string, Uint8Array>) => Schema.decodeUnknownSync(Token)(text(saved.get("session"))).token;

const held: readonly Happening[] = [
  { _tag: "HistoryHeld", chat: "chat-1", starts: "m-1", messages: [{ chat: "chat-1", id: "m-2", at, from: "person-2", text: "An invented answer", files: [{ id: "file-1", name: "a.txt" }] }, { chat: "chat-1", id: "m-1", at, from: "person-1", text: "An invented text" }] },
  { _tag: "AnswerHeld", operation: "list_rooms", answer: ["room-1", { deep: [1, null] }] },
  { _tag: "FileHeld", id: "file-1", host: "one", content: "An invented file", version: "v1" },
];
const seen: readonly Happening[] = [
  { _tag: "MessageSent", message: { chat: "chat-1", id: "m-3", at, from: "person-2", text: "A later text" } },
  { _tag: "ChatSeen", chat: "chat-1", kind: "direct", name: "An invented chat" },
];

const played = <A, E>(run: (service: Service) => Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(Effect.flatMap(startService({ token: "token-1" }), run)));

const poolFor = (service: Service, takes: (event: BridgeEvent) => void = () => undefined, change: (account: BridgeAccount) => BridgeAccount = (account) => account) =>
  Effect.promise(() => pooled({ takes: (_, news) => Effect.sync(() => takes(news)) }, change, { bridge: "chat", service: new URL(service.reach(new URL("https://chat.invented.example/"))).host }, session));

const missing = (name: string) => Effect.die(new Error(`no ${name}`));

const content = new TextEncoder().encode("An invented upload");
const upload = () => ({ name: "b.txt", contentType: "text/plain", size: content.length, sha256: digestOf(content), content: Stream.succeed(content) });

describe("the invented chat bridge in a worker", () => {
  test("answers each operation as it does inside of the engine", async () => {
    const thread = { platform: capabilities.descriptor.platform, account: "a", id: ThreadId.make("chat-1") };
    const requests = {
      history: { id: HistoryRequestId.make("h-1"), thread, direction: "backward" as const, limit: 5 },
      post: (id: string) => ({ id: WriteRequestId.make(id), thread, content: { text: "An invented post", files: [upload()] } }),
      edit: { id: WriteRequestId.make("w-2"), thread, messageId: MessageId.make("m-1"), content: { text: "Changed" } },
      delete: { id: WriteRequestId.make("w-3"), thread, messageId: MessageId.make("m-1"), authorId: null, isSelf: null, scope: "everyone" as const },
      download: { source: { thread, messageId: MessageId.make("m-2") }, attachment: { id: "file-1" }, maxBytes: 1000 },
    };
    const worker = await played((service) =>
      Effect.gen(function* () {
        const { use } = yield* poolFor(service);
        yield* Effect.forEach(held, service.play);
        const calls = (connection: BridgeCalls) =>
          Effect.gen(function* () {
            yield* Effect.forEach(seen, service.play);
            const room = connection.operations?.["list_rooms"];
            return {
              history: yield* connection.history?.(requests.history) ?? missing("history"),
              post: yield* connection.post?.(requests.post("w-1")) ?? missing("post"),
              sentFiles: service.lastWrite()?.files,
              findPost: yield* connection.findPost?.(WriteRequestId.make("w-1")) ?? missing("findPost"),
              edit: yield* connection.edit?.(requests.edit) ?? missing("edit"),
              delete: yield* connection.delete?.(requests.delete) ?? missing("delete"),
              fetchMessage: yield* connection.fetchMessage?.(thread, MessageId.make("m-3")) ?? missing("fetchMessage"),
              getThread: yield* connection.getThread?.(thread) ?? missing("getThread"),
              rooms: yield* room?.effect === "read" ? room.run({}) : missing("list_rooms"),
              file: yield* Effect.scoped(Effect.flatMap(connection.download?.(requests.download) ?? missing("download"), ({ content: file, ...head }) => Effect.map(Stream.runFold(file, () => "", (sum, part) => sum + text(part)), (body) => ({ ...head, body })))),
            };
          });
        return yield* use("a", calls);
      }),
    );
    const inside = await played((service) =>
      Effect.gen(function* () {
        const { chatBridge } = yield* Effect.promise(() => import("../../../../fixtures/chat/bridge.ts"));
        const engine = yield* engineWith({ bridge: chatBridge, account: "a", route: "linked", reach: service.reach, session });
        yield* engine.connect;
        yield* Effect.forEach(held, service.play);
        yield* Effect.forEach(seen, service.play);
        const file = yield* engine.fetchFile(requests.download);
        return {
          history: yield* engine.history(requests.history),
          post: yield* engine.post(requests.post("w-1")),
          sentFiles: service.lastWrite()?.files,
          findPost: yield* engine.findPost(WriteRequestId.make("w-1")),
          edit: yield* engine.edit(requests.edit),
          delete: yield* engine.delete(requests.delete),
          fetchMessage: yield* engine.fetchMessage("chat-1", MessageId.make("m-3")),
          getThread: yield* engine.getThread("chat-1"),
          rooms: yield* engine.run("list_rooms", {}),
          file: "arrival" in file ? { ...file.arrival, file: undefined, body: text(file.arrival.file) } : file,
        };
      }),
    );
    const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
    const unwrapped = Object.fromEntries(Object.entries(inside).map(([name, value]) => [name, typeof value === "object" && value !== null && "json" in value ? value.json : value]));
    expect(plain(worker)).toEqual(plain(unwrapped));
    expect(worker.sentFiles).toEqual([{ name: "b.txt", contentType: "text/plain", size: content.length, sha256: digestOf(content) }]);
  }, 60_000);

  test("signs in through a renewed code, a scan and a PIN, and then connects with the new session", async () => {
    const seen = await played((service) =>
      Effect.gen(function* () {
        const { pool, use, directoryOf, keeperOf, sessionOf } = yield* poolFor(service);
        const steps = yield* Effect.scoped(
          Effect.gen(function* () {
            const signIn = yield* pool.signIn("a", LoginAttemptId.make("attempt-1"), { bridge: libraryBridge, route: RouteId.make("r"), folders: { directory: directoryOf("a"), assets: directoryOf("assets") }, keeper: keeperOf("a") });
            const after = (happening: Happening, handled?: StepNews) => Effect.andThen(service.play(happening), signIn.next(handled));
            const first = yield* after({ _tag: "CodeShown", scan: "code-1" });
            if (first._tag !== "Offer") return [first];
            const second = yield* after({ _tag: "CodeShown", scan: "code-2" }, first);
            if (second._tag !== "Offer") return [first, second];
            const used = yield* after({ _tag: "CodeUsed" }, second);
            if (used._tag !== "Withdrawn") return [first, second, used];
            const asked = yield* after({ _tag: "SecretAsked", secret: "pin", accepts: "1234" }, used);
            if (asked._tag !== "Offer") return [first, second, used, asked];
            yield* signIn.answer(asked.offer, { _tag: "Values", values: { pin: Redacted.make("1234") } });
            return [first, second, used, asked, yield* after({ _tag: "SignedIn", space: "space-1", who: "person-1", token: "token-2" }, asked)];
          }),
        );
        return { steps: steps.map((step) => (step._tag === "Offer" ? step.offer : step)), token: tokenIn(sessionOf("a")), connects: yield* use("a", () => Effect.succeed(true)) };
      }),
    );
    expect(seen).toEqual({ steps: [0, 1, { _tag: "Withdrawn", offer: 1 }, 2, { _tag: "Proven", identity: { authority: "space-1", subject: "person-1" } }], token: "token-2", connects: true });
  }, 60_000);

  test("sends no message after a file that stops", async () => {
    const outcome = await played((service) =>
      Effect.gen(function* () {
        const { use } = yield* poolFor(service);
        const file = { ...upload(), content: Stream.concat(Stream.succeed(content.subarray(0, 4)), Stream.fail(new FileStopped())) };
        const sent = yield* use("a", ({ post }) => post?.({ id: WriteRequestId.make("w-1"), thread: { platform: capabilities.descriptor.platform, account: "a", id: ThreadId.make("chat-1") }, content: { text: "An invented post", files: [file] } }) ?? missing("post"));
        return { sent: sent._tag, writes: service.count("/send"), parts: service.count("/part") };
      }),
    );
    expect(outcome).toEqual({ sent: "Rejected", writes: 0, parts: 1 });
  }, 60_000);

  test("hands over live events in their order, and the health of a pause", async () => {
    const outcome = await played((service) =>
      Effect.gen(function* () {
        const taken: string[] = [];
        const { use, healthOf } = yield* poolFor(service, (event) => void taken.push(event._tag === "Batch" ? event.changes.map(({ _tag }) => _tag).join() : event._tag));
        yield* use("a", () => Effect.forEach([...seen, { _tag: "SameAs", kind: "person", old: "p-1", now: "p-2", learned: "event" }, { _tag: "Paused" }] satisfies Happening[], service.play));
        yield* Effect.promise(() => settled(() => taken.length === 3));
        yield* Effect.promise(() => Bun.sleep(50));
        return { taken, health: yield* Effect.promise(() => healthOf("a")) };
      }),
    );
    expect(outcome).toEqual({ taken: ["MessageCreated", "ThreadUpdated", "AliasFound"], health: { state: "rate_limited", isDue: false } });
  }, 60_000);

  const lateAnswer = (service: Service) => service.play({ _tag: "TokenEnds", next: "token-2", answer: "late" });

  test("keeps a token that was renewed while its worker ended, and connects with it", async () => {
    const outcome = await played((service) =>
      Effect.gen(function* () {
        const { pool, use, sessionOf } = yield* poolFor(service);
        yield* use("a", () => lateAnswer(service));
        yield* Effect.promise(() => settled(() => service.count("/renew") === 1));
        const ending = yield* Effect.forkChild(pool.renew(["a"]), { startImmediately: true });
        yield* Effect.sleep(Duration.millis(300));
        yield* service.play({ _tag: "RenewalAnswered" });
        yield* Fiber.join(ending);
        const kept = { token: tokenIn(sessionOf("a")), keys: [...sessionOf("a").keys()] };
        yield* service.play({ _tag: "AnswerHeld", operation: "list_rooms", answer: ["room-1"] });
        const next = yield* use("a", ({ operations }) => {
          const room = operations?.["list_rooms"];
          return room?.effect === "read" ? room.run({}) : missing("list_rooms");
        });
        const isReady = yield* Effect.promise(() => settled(() => Effect.runSync(pool.health("a")).state === "ready"));
        return { kept, next, renewals: service.count("/renew"), isReady };
      }),
    );
    expect(outcome).toEqual({ kept: { token: "token-2", keys: ["session"] }, next: ["room-1"], renewals: 1, isReady: true });
  }, 60_000);

  test("renews a token once for two workers one after the other, with a slow disk between them", async () => {
    const root = scratch("chat-saved");
    const saved = await savedAt(root);
    endsBefore(root, saved.close);
    await saved.plant("a", { format: 2, keys: { session: text(session.get("session")) } });
    const disk = saved.keeperOf("a");
    const outcome = await played((service) =>
      Effect.gen(function* () {
        const keeper = { ...disk, save: (...change: Parameters<typeof disk.save>) => Effect.delay(disk.save(...change), "1 second") };
        const { pool, use } = yield* poolFor(service, undefined, (account) => ({ ...account, keeper }));
        yield* use("a", () => lateAnswer(service));
        yield* Effect.promise(() => settled(() => service.count("/renew") === 1));
        const ending = yield* Effect.forkChild(pool.renew(["a"]), { startImmediately: true });
        yield* Effect.sleep(Duration.millis(300));
        yield* service.play({ _tag: "RenewalAnswered" });
        yield* Fiber.join(ending);
        const kept = yield* Effect.promise(() => saved.sessionOf("a"));
        yield* use("a", () => Effect.void);
        const isReady = yield* Effect.promise(() => settled(() => Effect.runSync(pool.health("a")).state === "ready"));
        return { token: tokenIn(new Map([["session", new TextEncoder().encode(String(kept.keys["session"]))]])), names: Object.keys(kept.keys), format: kept.format, renewals: service.count("/renew"), isReady };
      }),
    );
    expect(outcome).toEqual({ token: "token-2", names: ["session"], format: 2, renewals: 1, isReady: true });
  }, 60_000);

  test("saves no token after a disconnect", async () => {
    const outcome = await played((service) =>
      Effect.gen(function* () {
        const { pool, use, sessionOf } = yield* poolFor(service);
        yield* use("a", () => lateAnswer(service));
        yield* Effect.promise(() => settled(() => service.count("/renew") === 1));
        const ending = yield* Effect.forkChild(pool.retire("a"), { startImmediately: true });
        yield* Effect.sleep(Duration.millis(300));
        yield* service.play({ _tag: "RenewalAnswered" });
        yield* Fiber.join(ending);
        return { token: tokenIn(sessionOf("a")), isMarked: sessionOf("a").has("renewal") };
      }),
    );
    expect(outcome).toEqual({ token: "token-1", isMarked: true });
  }, 60_000);
});
