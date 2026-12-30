import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import type { Connection } from "@ownmcp.dev/bridge-sdk/connect";
import { HistoryRequestId } from "@ownmcp.dev/bridge-sdk/history";
import { MessageId, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { FileStopped } from "@ownmcp.dev/bridge-sdk/media";
import { WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { Deferred, Effect, Exit, Fiber, Queue, Scope, Stream } from "effect";
import { scratch } from "../../test/harness.ts";
import { appOf, linesOf, placeOf, programWith, settled } from "../../test/bridge/worker.ts";
import { limits } from "./limits.ts";
import type { BridgeCalls, BridgeNews, Health } from "./remote.ts";
import { memoryKeeper } from "./session.ts";
import { startWorker, type WorkerOptions } from "./supervisor.ts";

const running = async (options: Partial<WorkerOptions> = {}, news: (event: BridgeNews) => Effect.Effect<void> = () => Effect.void) => {
  const scope = Scope.makeUnsafe();
  const place = await placeOf([appOf("export default () => null;")]);
  const folder = scratch("probe");
  const mark = path.join(folder, "mark");
  const { keeper, held } = memoryKeeper();
  const heard: Health[] = [];
  const starting = startWorker({ ...place.worker, folders: { directory: path.join(folder, "account"), assets: folder }, workingFolders: path.join(folder, "working"), program: programWith({ bridge: "probe", mark }), keeper, hears: (health) => void heard.push(health), takes: news, ...options });
  const worker = await Effect.runPromise(Scope.provide(Effect.flatMap(starting, (started) => Effect.map(started.ready, (connection) => ({ ...started, connection }))), scope));
  return { worker, heard, session: held, notes: () => linesOf(mark).filter((note) => !note.startsWith("start ")), close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
};

let opened: Awaited<ReturnType<typeof running>>[] = [];
const probe = async (...given: Parameters<typeof running>) => {
  const started = await running(...given);
  opened.push(started);
  return started;
};
afterEach(async () => {
  const closing = opened;
  opened = [];
  await Promise.all(closing.map(({ close }) => close()));
});

const thread = { platform: "probe", account: "a", id: ThreadId.make("t") };
const ownRead = ({ operations }: BridgeCalls, name: string, input: Parameters<Extract<NonNullable<Connection["operations"]>[string], { readonly effect: "read" }>["run"]>[0] = null) => {
  const own = operations?.[name];
  return own?.effect === "read" ? own.run(input) : Effect.die(new Error(`no read ${name}`));
};
const post = ({ post: send }: BridgeCalls, text: string, files?: Parameters<NonNullable<Connection["post"]>>[0]["content"]["files"]) =>
  send === undefined ? Effect.die(new Error("no post")) : send({ id: WriteRequestId.make(text), thread, content: { text, ...(files === undefined ? {} : { files }) } });
const history = ({ history: read }: BridgeCalls) => read?.({ id: HistoryRequestId.make("h"), thread, direction: "backward", limit: 3 }) ?? Effect.die(new Error("no history"));
const download = ({ download: open }: BridgeCalls, maxBytes: number) => open?.({ source: { thread, messageId: MessageId.make("m") }, attachment: { id: "f", name: "f" }, maxBytes }) ?? Effect.die(new Error("no download"));
const reasonOf = (call: Effect.Effect<unknown, { readonly _tag: string }>) => Effect.match(call, { onSuccess: () => "answered", onFailure: (failure) => ("reason" in failure && typeof failure.reason === "object" && failure.reason !== null && "_tag" in failure.reason ? failure.reason._tag : failure._tag) });

describe("the calls of a worker", () => {
  test("name what the bridge offers, and answer side by side", async () => {
    const { worker: { connection } } = await probe();
    expect(Object.keys(connection).toSorted()).toEqual(["download", "history", "operations", "post"]);
    const answers = await Effect.runPromise(Effect.all([1, 2, 3].map((value) => ownRead(connection, "echo", { value })), { concurrency: "unbounded" }));
    expect(answers).toEqual([{ value: 1 }, { value: 2 }, { value: 3 }]);
  });

  test("carry an input and an answer above the size of a frame", async () => {
    const { worker: { connection } } = await probe();
    const large = "a".repeat(5 * 1024 * 1024);
    expect((await Effect.runPromise(ownRead(connection, "echo", large))) === large).toBe(true);
  });

  test("hand over the bytes of a file, from the start for each reading", async () => {
    const { worker: { connection }, notes } = await probe();
    const file = (content: Stream.Stream<Uint8Array, FileStopped>) => ({ name: "a.txt", contentType: "text/plain", size: 4, sha256: "0".repeat(64), content });
    const sent = await Effect.runPromise(post(connection, "with files", [file(Stream.make(new TextEncoder().encode("two "), new TextEncoder().encode("parts"))), file(Stream.make(new TextEncoder().encode("second")))]));
    expect({ sent: sent._tag, notes: notes() }).toEqual({ sent: "Submitted", notes: ["first file two parts", "second file two parts", "first file second", "second file second", "sent with files"] });
  });

  test("bring a download whole, and end it when nobody reads on", async () => {
    const { worker: { connection }, notes } = await probe();
    const size = 6 * 1024 * 1024;
    const read = await Effect.runPromise(Effect.scoped(Effect.flatMap(download(connection, size), ({ content, size: stated }) => Effect.map(Stream.runFold(content, () => 0, (sum, part) => sum + part.length), (sum) => ({ sum, stated })))));
    expect(read).toEqual({ sum: size, stated: size });
    const left = await Effect.runPromise(Effect.scoped(Effect.flatMap(download(connection, 1024 ** 3), ({ content }) => Stream.runHead(content))));
    const after = await Effect.runPromise(ownRead(connection, "echo", "after"));
    await settled(() => notes().length === 2);
    expect({ left: left._tag, after, notes: notes() }).toEqual({ left: "Some", after: "after", notes: ["download over", "download over"] });
  });

  test.each(["throws", "throwsAtOnce", "interrupts", "large"])("give a fixed failure for a read of the library that %s, and the worker goes on", async (name) => {
    const { worker: { connection } } = await probe();
    const failure = await Effect.runPromise(Effect.flip(ownRead(connection, name)));
    expect({ text: JSON.stringify(failure).includes("canary"), reason: await Effect.runPromise(reasonOf(Effect.fail(failure))), after: await Effect.runPromise(ownRead(connection, "echo", 1)) }).toEqual({ text: false, reason: "InvalidResponse", after: 1 });
  });

  test("leave a write of the library that throws unknown", async () => {
    const { worker: { connection } } = await probe();
    expect((await Effect.runPromise(post(connection, "throws")))._tag).toBe("Unknown");
  });
});

describe("a worker that ends during its calls", () => {
  test("loses its reads, and leaves a write that has gone out unknown", async () => {
    const { worker: { connection, end }, notes } = await probe();
    const [read, written] = await Effect.runPromise(Effect.all([reasonOf(ownRead(connection, "hang")), post(connection, "exit")], { concurrency: "unbounded" }));
    expect({ read, written: written._tag, end: await Effect.runPromise(end), notes: notes().filter((note) => note.startsWith("sent")) }).toEqual({ read: "Transport", written: "Unknown", end: "exited", notes: ["sent exit"] });
    const late = await Effect.runPromise(post(connection, "late"));
    expect(late).toMatchObject({ _tag: "Rejected", reason: { _tag: "Transport", retry: "retry" } });
  });

  test("never sends a write whose call was interrupted before it left", async () => {
    const { worker: { connection }, notes } = await probe();
    const program = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(post(connection, "interrupted"), { startImmediately: true });
      yield* Fiber.interrupt(fiber);
      yield* post(connection, "next");
    });
    await Effect.runPromise(program);
    expect(notes()).toEqual(["sent next"]);
  });

  test("is full at its limit of calls, and answers again after that", async () => {
    const { worker: { connection, isFull } } = await probe();
    const program = Effect.gen(function* () {
      const hanging = yield* Effect.forEach(Array.from({ length: 32 }), () => Effect.forkChild(ownRead(connection, "hang"), { startImmediately: true }));
      const during = { isFull: isFull(), read: yield* reasonOf(ownRead(connection, "echo", 1)), write: (yield* post(connection, "refused"))._tag };
      yield* Fiber.interruptAll(hanging);
      return { during, isFull: isFull(), after: yield* ownRead(connection, "echo", 2) };
    });
    expect(await Effect.runPromise(program)).toEqual({ during: { isFull: true, read: "Transport", write: "Rejected" }, isFull: false, after: 2 });
  });

  test("is full while as many downloads are open, and answers again once they end", async () => {
    const { worker: { connection, isFull } } = await probe();
    const program = Effect.gen(function* () {
      const during = yield* Effect.scoped(Effect.andThen(Effect.forEach(Array.from({ length: 32 }), () => download(connection, 1024 ** 3), { concurrency: "unbounded" }), Effect.map(reasonOf(Effect.scoped(download(connection, 1))), (one) => ({ isFull: isFull(), one }))));
      return { during, isFull: isFull(), after: yield* ownRead(connection, "echo", 2) };
    });
    expect(await Effect.runPromise(program)).toEqual({ during: { isFull: true, one: "Transport" }, isFull: false, after: 2 });
  });

  test("is full at its limit of bytes", async () => {
    const { worker: { connection, isFull } } = await probe();
    const program = Effect.gen(function* () {
      const hanging = yield* Effect.forEach(Array.from({ length: 2 }), () => Effect.forkChild(ownRead(connection, "hang", "a".repeat(4 * 1024 * 1024)), { startImmediately: true }));
      const during = isFull();
      yield* Fiber.interruptAll(hanging);
      return { during, after: isFull() };
    });
    expect(await Effect.runPromise(program)).toEqual({ during: true, after: false });
  });
});

describe("the events of a worker", () => {
  test("arrive before the answer that follows them, a pause of the service too", async () => {
    let taken = 0;
    const { worker: { connection }, heard } = await probe({}, () => Effect.sync(() => void (taken += 1)));
    const lost = await Effect.runPromise(reasonOf(ownRead(connection, "flood", { events: 64, bytes: 10, limited: true })));
    expect({ lost, heard: heard.map(({ state }) => state), taken }).toEqual({ lost: "Transport", heard: ["rate_limited"], taken: 64 });
  });

  test("arrive whole when they are large, and hold back no later call", async () => {
    const sizes: number[] = [];
    const { worker: { connection } } = await probe({}, (event) => Effect.sync(() => void sizes.push(JSON.stringify(event).length)));
    expect(await Effect.runPromise(ownRead(connection, "flood", { events: 3, bytes: 5 * 1024 * 1024 }))).toBe(3);
    expect({ sizes: sizes.map((size) => size > 5 * 1024 * 1024), after: await Effect.runPromise(ownRead(connection, "echo", 1)) }).toEqual({ sizes: [true, true, true], after: 1 });
  });

  test("arrive with the answer behind them while two downloads wait for a reader", async () => {
    let taken = 0;
    const { worker: { connection } } = await probe({}, () => Effect.sync(() => void (taken += 1)));
    const program = Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.all([download(connection, 1024 ** 3), download(connection, 1024 ** 3)]);
        yield* Effect.sleep("300 millis");
        return { answer: yield* Effect.timeoutOrElse(ownRead(connection, "flood", { events: 1, bytes: 10 }), { duration: "5 seconds", orElse: () => Effect.succeed("late") }), taken };
      }),
    );
    expect(await Effect.runPromise(program)).toEqual({ answer: 1, taken: 1 });
  });

  test("wait in the worker while the engine takes none, and all arrive afterwards", async () => {
    const gate = Deferred.makeUnsafe<void>();
    let taken = 0;
    const { worker: { connection }, notes } = await probe({}, () =>
      Effect.gen(function* () {
        yield* Deferred.await(gate);
        taken += 1;
      }),
    );
    const program = Effect.gen(function* () {
      const flooding = yield* Effect.forkChild(ownRead(connection, "flood", { events: 500, bytes: 10 }), { startImmediately: true });
      yield* Effect.promise(() => settled(() => notes().some((note) => note.startsWith("left"))));
      const before = notes().filter((note) => note.startsWith("left"));
      yield* Deferred.succeed(gate, undefined);
      const answer = yield* Fiber.join(flooding);
      yield* Effect.promise(() => settled(() => taken >= 500));
      return { before, answer, taken };
    });
    expect(await Effect.runPromise(program)).toEqual({ before: ["left 435"], answer: 500, taken: 500 });
  });

  test("show the health of the account while earlier ones wait", async () => {
    const { worker: { connection }, heard } = await probe({}, () => Effect.never);
    const program = Effect.gen(function* () {
      const flooding = yield* Effect.forkChild(Effect.exit(ownRead(connection, "flood", { events: 64, bytes: 10, limited: true })), { startImmediately: true });
      yield* Effect.promise(() => settled(() => heard.length > 0, 3_000));
      yield* Fiber.interrupt(flooding);
    });
    await Effect.runPromise(program);
    expect(heard.map(({ state }) => state)).toEqual(["rate_limited"]);
  });

  test("lose a message that nobody can write alone, and name the gap before the checkpoint", async () => {
    const taken: BridgeNews[] = [];
    const { worker: { connection } } = await probe({}, (event) => Effect.sync(() => void taken.push(event)));
    await Effect.runPromise(ownRead(connection, "oddFiles"));
    const gap = () => ({ _tag: "SyncGap", source: "live", changeKinds: ["MessageCreated"] });
    expect(taken).toMatchObject([
      { ...gap(), thread },
      gap(),
      { _tag: "Batch", changes: [{ message: { id: "1" } }, { message: { id: "3" } }], checkpoint: { value: "c" } },
    ]);
    expect(taken.slice(0, 2).map((event) => Object.keys(event).toSorted())).toEqual([["_tag", "changeKinds", "source", "thread"], ["_tag", "changeKinds", "source"]]);
    expect(await Effect.runPromise(ownRead(connection, "echo", 1))).toBe(1);
  });

  test("lose a row of a page that nobody can write, and name the gap before the page", async () => {
    const taken: BridgeNews[] = [];
    const { worker: { connection } } = await probe({}, (event) => Effect.sync(() => void taken.push(event)));
    const page = await Effect.runPromise(history(connection));
    expect({ page, taken: [...taken] }).toMatchObject({ page: { _tag: "Page", rows: [{ id: "1" }, { id: "3" }], reached: "p", more: "yes" }, taken: [{ _tag: "SyncGap", source: "history", thread, changeKinds: ["MessageCreated"] }] });
  });

  test("bring half of a surrogate pair as a replacement character, and each whole text unchanged", async () => {
    const taken: BridgeNews[] = [];
    const { worker: { connection } } = await probe({}, (event) => Effect.sync(() => void taken.push(event)));
    const answer = await Effect.runPromise(ownRead(connection, "oddTexts", ["cut \ud83d", "\ude00 cut", "whole 😀 👩‍💻 é \u0000"]));
    const texts = ["cut \ufffd", "\ufffd cut", "whole 😀 👩‍💻 é \u0000"];
    expect({ answer, taken }).toMatchObject({ answer: texts, taken: [{ _tag: "Batch", changes: texts.map((text) => ({ message: { text } })) }] });
  });

  test("hold back the answer behind them after the gap of a page has left", async () => {
    const turns = await Effect.runPromise(Queue.unbounded<null>());
    let taken = 0;
    const { worker: { connection }, notes } = await probe({}, () => Effect.map(Queue.take(turns), () => void (taken += 1)));
    const filling = Effect.runPromise(ownRead(connection, "flood", { events: 64, bytes: 10 }));
    await settled(() => notes().includes("left 0"));
    const reading = Effect.runPromise(history(connection));
    await settled(() => notes().includes("history read"));
    await Bun.sleep(300);
    let isAnswered = false;
    const flooding = Effect.runPromise(Effect.map(ownRead(connection, "flood", { events: 2, bytes: 10 }), () => void (isAnswered = true)));
    await settled(() => notes().includes("left 1"));
    Queue.offerUnsafe(turns, null);
    await settled(() => taken === 1);
    await Bun.sleep(300);
    Queue.offerAllUnsafe(turns, Array.from({ length: 64 }, () => null));
    await settled(() => taken === 65);
    await Bun.sleep(300);
    const before = isAnswered;
    Queue.offerAllUnsafe(turns, [null, null]);
    await Promise.all([filling, reading, flooding]);
    expect({ before, isAnswered, taken }).toEqual({ before: false, isAnswered: true, taken: 67 });
  });

  test("that a call brings are all taken before its answer", async () => {
    let taken = 0;
    const { worker: { connection } } = await probe({}, () => Effect.sync(() => void (taken += 1)));
    expect(await Effect.runPromise(Effect.map(ownRead(connection, "brings", 3), (brought) => ({ brought, taken })))).toEqual({ brought: 3, taken: 3 });
  });

  test("in a steady flow that the engine takes slowly let an answer overtake them after a second", async () => {
    const pause = 50;
    const atMost = { first: 1, inOneSecond: limits.settleMillis / pause, onTheirWay: limits.eventsAtOnce, afterAStall: limits.eventsAtOnce };
    let taken = 0;
    const { worker: { connection } } = await probe({}, () => Effect.andThen(Effect.sleep(pause), Effect.sync(() => void (taken += 1))));
    const before = await Effect.runPromise(Effect.map(ownRead(connection, "steady"), () => taken));
    expect(before).toBeLessThanOrEqual(atMost.first + atMost.inOneSecond + atMost.onTheirWay + atMost.afterAStall);
  });

  test("that the engine already holds are all taken at a clean end", async () => {
    let taken = 0;
    const { worker: { connection }, close } = await probe({}, () => Effect.andThen(Effect.sleep("10 millis"), Effect.sync(() => void (taken += 1))));
    const flooding = Effect.runFork(ownRead(connection, "flood", { events: 60, bytes: 1 }));
    await settled(() => taken > 2);
    await Effect.runPromise(Fiber.interrupt(flooding));
    await close();
    expect(taken).toBe(60);
  });

  test("that nobody takes stop no write", async () => {
    const { worker: { connection } } = await probe();
    const program = Effect.forEach(Array.from({ length: 100 }), (_, index) => Effect.andThen(ownRead(connection, "flood", { events: 5, bytes: 10 }), Effect.map(post(connection, `write ${index}`), ({ _tag }) => _tag)));
    expect(new Set(await Effect.runPromise(program))).toEqual(new Set(["Submitted"]));
  });
});

describe("the saved session of a worker", () => {
  test("takes two changes of one value one after the other", async () => {
    const { worker: { connection }, session } = await probe();
    await Effect.runPromise(Effect.all([ownRead(connection, "add", { key: "k", add: "a" }), ownRead(connection, "add", { key: "k", add: "b" })], { concurrency: "unbounded" }));
    expect([...new TextDecoder().decode(session().get("k"))].toSorted()).toEqual(["a", "b"]);
    expect(await Effect.runPromise(ownRead(connection, "keys"))).toEqual(["k"]);
  });

  test("takes a change of 3 MiB whole", async () => {
    const { worker: { connection }, session } = await probe();
    await Effect.runPromise(ownRead(connection, "add", { key: "k", add: "a", size: 3 * 1024 * 1024 }));
    expect(session().get("k")?.length).toBe(3 * 1024 * 1024);
  });

  test("ends the worker for a change above the limit, and keeps the old value", async () => {
    const { worker: { connection, end }, session } = await probe();
    await Effect.runPromise(ownRead(connection, "add", { key: "k", add: "old" }));
    const lost = await Effect.runPromise(reasonOf(ownRead(connection, "add", { key: "k", add: "new", size: 69 * 1024 * 1024 })));
    expect({ lost, end: await Effect.runPromise(end), kept: new TextDecoder().decode(session().get("k")) }).toEqual({ lost: "Transport", end: "session", kept: "old" });
  });

  test("ends the worker that asks for more at once than the limit", async () => {
    const { keeper } = memoryKeeper(new Map(["a", "b"].map((key) => [key, new Uint8Array(40 * 1024 * 1024)])));
    const { worker: { connection, end } } = await probe({ keeper });
    expect({ lost: await Effect.runPromise(reasonOf(ownRead(connection, "sizes"))), end: await Effect.runPromise(end) }).toEqual({ lost: "Transport", end: "session" });
  });

  test("ends the worker when the engine cannot save", async () => {
    const { keeper } = memoryKeeper();
    const { worker: { connection, end } } = await probe({ keeper: { ...keeper, save: () => Effect.die(new Error("disk full")) } });
    expect({ lost: await Effect.runPromise(reasonOf(ownRead(connection, "add", { key: "k", add: "a" }))), end: await Effect.runPromise(end) }).toEqual({ lost: "Transport", end: "session" });
  });

  test("takes a change that only removes", async () => {
    const { keeper, held } = memoryKeeper(new Map([["k", new Uint8Array(3)]]));
    const { worker: { connection } } = await probe({ keeper });
    await Effect.runPromise(ownRead(connection, "empty"));
    expect([...held().keys()]).toEqual([]);
  });

  test("saves nothing for a change that changes nothing", async () => {
    const { keeper } = memoryKeeper(new Map([["k", new Uint8Array(3)]]));
    const { worker: { connection } } = await probe({ keeper: { ...keeper, save: () => Effect.die(new Error("disk full")) } });
    expect(await Effect.runPromise(ownRead(connection, "sizes"))).toEqual([3]);
  });

  test("takes a change during a clean end, and none of a retired worker", async () => {
    const [clean, retired] = await Promise.all([running(), running()]);
    await clean.close();
    await Effect.runPromise(retired.worker.retire);
    await retired.close();
    expect({ clean: { end: await Effect.runPromise(clean.worker.end), notes: clean.notes(), kept: clean.session().size }, retired: { notes: retired.notes(), kept: retired.session().size } }).toEqual({
      clean: { end: "ended", notes: ["end Success"], kept: 1 },
      retired: { notes: ["end Failure"], kept: 0 },
    });
  });
});
