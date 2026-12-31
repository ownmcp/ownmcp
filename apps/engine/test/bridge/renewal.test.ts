import { describe, expect, test } from "bun:test";
import { HistoryRequestId } from "@ownmcp.dev/bridge-sdk/history";
import { MessageId } from "@ownmcp.dev/bridge-sdk/identity";
import { WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { Effect, Fiber, Queue, References, type Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { chatBridge, savedSession } from "../../../../fixtures/chat/bridge.ts";
import { type Service, startService } from "../../../../fixtures/chat/service.ts";
import { type Answered, digestOf, type Engine, engineWith } from "./harness.ts";

const at = "2026-12-01T10:00:00.000Z";

const file = { id: "file-1", name: "invented.txt" };

const bytes = new TextEncoder().encode("An invented file");

const text = "An invented text";

const isSoon = (isDone: () => boolean) =>
  Effect.promise(async () => {
    for (const from = performance.now(); !isDone() && performance.now() - from < 3000; ) await Bun.sleep(1);
    return isDone();
  });

const soon = (isDone: () => boolean, what: string) => Effect.flatMap(isSoon(isDone), (isIt) => (isIt ? Effect.void : Effect.die(new Error(`${what} did not happen`))));

const decoder = new TextDecoder();

interface Slow {
  readonly answer?: true;
  readonly save?: number;
  readonly mark?: number;
}

const connected = ({ answer, save = 0, mark = 0 }: Slow = {}) =>
  Effect.gen(function* () {
    const service = yield* startService({ token: "token-1" });
    const answered = Promise.withResolvers<void>();
    if (answer === undefined) answered.resolve();
    let arrived = 0;
    let saves = 0;
    let marks = 0;
    const bridge: typeof chatBridge = {
      ...chatBridge,
      connect: (host, checkpoints) =>
        chatBridge.connect(
          {
            ...host,
            fetch: async (address, options = {}) => {
              const response = await host.fetch(address, options);
              if (!String(address).endsWith("/renew")) return response;
              arrived += 1;
              await Promise.race([answered.promise, new Promise((_, reject) => options.signal?.addEventListener("abort", () => reject(new Error("aborted"))))]);
              return response;
            },
            store: {
              ...host.store,
              transact: (reads, merge) => {
                if (!reads.includes("session")) {
                  marks += 1;
                  return Effect.andThen(mark === 0 ? Effect.void : Effect.sleep(mark), host.store.transact(reads, merge));
                }
                saves += 1;
                return Effect.andThen(Effect.sleep(save), host.store.transact(reads, merge));
              },
            },
          },
          checkpoints,
        ),
    };
    const engine = yield* engineWith({ bridge, account: "account-1", route: "linked", reach: service.reach, session: savedSession({ token: "token-1", person: "person-1" }) });
    expect(yield* engine.connect).toBeUndefined();
    yield* whileTicking(Queue.take(engine.events));
    const held = () => {
      const session = engine.session.get("session");
      return { token: session === undefined ? undefined : JSON.parse(decoder.decode(session)).token, isMarked: engine.session.has("renewal") };
    };
    const asked = soon(() => arrived > 0, "the renewal");
    return { service, engine, held, asked, saves: () => saves, marks: () => marks, renewals: () => service.count("/renew"), answers: Effect.sync(() => answered.resolve()) };
  });

const played = <A>(run: Effect.Effect<A, never, Scope.Scope>) => Effect.runPromise(run.pipe(Effect.scoped, Effect.provide(TestClock.layer())));

const tokenEnds = (service: Service, next = "token-2") => Effect.forkScoped(service.play({ _tag: "TokenEnds", next, answer: "given" }));

const expired = (service: Service, next = "token-2") => service.play({ _tag: "TokenEnds", next, answer: "given", unsaid: true });

const isOver = (fiber: Fiber.Fiber<unknown, unknown>) => fiber.pollUnsafe() !== undefined;

const stopped = ({ engine, service }: { readonly engine: Engine; readonly service: Service }) =>
  Effect.gen(function* () {
    const stopping = yield* Effect.forkScoped(engine.stop);
    yield* soon(() => service.open() === 0, "the end of the socket");
    return stopping;
  });

const whileTicking = <A>(waiting: Effect.Effect<A>) => Effect.raceFirst(waiting, Effect.forever(Effect.andThen(TestClock.adjust(20), Effect.promise(() => Bun.sleep(5)))));

const rooms = (engine: Engine) => engine.run("list_rooms", {});

const roomsHeld = (service: Service) => service.play({ _tag: "AnswerHeld", operation: "list_rooms", answer: ["room-1"] });

const renewed = { token: "token-2", isMarked: false };

const unanswered = { token: "token-1", isMarked: true };

describe.concurrent("a renewal at the end of its connection", () => {
  test("saves the new token if the answer comes 300 ms after the end began", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const open = yield* connected({ answer: true });
        yield* tokenEnds(open.service);
        yield* open.asked;
        yield* TestClock.adjust(50);
        const stopping = yield* stopped(open);
        yield* TestClock.adjust(300);
        yield* open.answers;
        yield* Fiber.join(stopping);
        return { ...open.held(), renewals: open.renewals() };
      }),
    );
    expect(seen).toEqual({ ...renewed, renewals: 1 });
  });

  test("ends 3 s after the end began without an answer, and leaves the mark", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const open = yield* connected({ answer: true });
        yield* tokenEnds(open.service);
        yield* open.asked;
        yield* TestClock.adjust("10 seconds");
        const stopping = yield* stopped(open);
        yield* TestClock.adjust(2999);
        const early = isOver(stopping);
        yield* TestClock.adjust(1);
        const late = yield* isSoon(() => isOver(stopping));
        const held = open.held();
        yield* open.answers;
        return { early, late, ...held };
      }),
    );
    expect(seen).toEqual({ early: false, late: true, ...unanswered });
  });

  test("saves an answer that comes 2.9 s after the end began, although the save takes 400 ms", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const open = yield* connected({ answer: true, save: 400 });
        yield* tokenEnds(open.service);
        yield* open.asked;
        const stopping = yield* stopped(open);
        yield* TestClock.adjust(2900);
        yield* open.answers;
        yield* soon(() => open.saves() > 0, "the save");
        yield* TestClock.adjust(399);
        const early = isOver(stopping);
        yield* TestClock.adjust(1);
        const late = yield* isSoon(() => isOver(stopping));
        return { early, late, ...open.held() };
      }),
    );
    expect(seen).toEqual({ early: false, late: true, ...renewed });
  });

  test("removes its mark and sends nothing if the end began during the save of the mark", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const open = yield* connected({ mark: 200 });
        const { engine, service } = open;
        yield* expired(service);
        const before = open.marks();
        yield* Effect.forkScoped(rooms(engine));
        yield* soon(() => open.marks() > before, "the save of the mark");
        const stopping = yield* stopped(open);
        yield* whileTicking(Fiber.join(stopping));
        const after = { ...open.held(), renewals: open.renewals() };
        yield* Queue.clear(engine.events);
        const refusal = yield* engine.connect;
        return { after, refusal, next: yield* whileTicking(Queue.take(engine.events)) };
      }),
    );
    expect(seen).toEqual({ after: { token: "token-1", isMarked: false, renewals: 0 }, refusal: undefined, next: { json: { _tag: "Health", state: "ready" } } });
  });

  test("saves nothing after a disconnect by the person", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const open = yield* connected({ answer: true });
        yield* tokenEnds(open.service);
        yield* open.asked;
        const leaving = yield* Effect.forkScoped(open.engine.disconnect);
        yield* soon(() => open.service.open() === 0, "the end of the socket");
        yield* open.answers;
        yield* Fiber.join(leaving);
        return open.held();
      }),
    );
    expect(seen).toEqual(unanswered);
  });
});

describe.concurrent("a renewal in an open connection", () => {
  test("saves the new token of an answer after 5 s", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const open = yield* connected({ answer: true });
        const taking = yield* tokenEnds(open.service);
        yield* open.asked;
        yield* TestClock.adjust("5 seconds");
        yield* open.answers;
        yield* Fiber.join(taking);
        return open.held();
      }),
    );
    expect(seen).toEqual(renewed);
  });

  test("ends after 30 s without an answer, leaves the mark, and is not repeated", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const open = yield* connected({ answer: true });
        const taking = yield* tokenEnds(open.service);
        yield* open.asked;
        yield* TestClock.adjust(29_999);
        const early = isOver(taking);
        yield* TestClock.adjust(1);
        const late = yield* isSoon(() => isOver(taking));
        const held = open.held();
        yield* open.answers;
        yield* Fiber.join(yield* tokenEnds(open.service, "token-3"));
        return { early, late, ...held, renewals: open.renewals() };
      }),
    );
    expect(seen).toEqual({ early: false, late: true, ...unanswered, renewals: 1 });
  });

  test("answers two calls with an old token from one request, and is a new one the next time", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const open = yield* connected({ answer: true });
        const { engine, service } = open;
        yield* roomsHeld(service);
        yield* expired(service);
        const both = yield* Effect.forkScoped(Effect.all([rooms(engine), rooms(engine)], { concurrency: "unbounded" }));
        yield* open.asked;
        yield* soon(() => service.count("/ask") === 2, "the second call");
        yield* open.answers;
        const answers = yield* Fiber.join(both);
        const once = { ...open.held(), renewals: open.renewals(), saves: open.saves() };
        yield* expired(service, "token-3");
        return { answers, once, third: yield* rooms(engine), twice: { ...open.held(), renewals: open.renewals(), saves: open.saves() } };
      }),
    );
    const answer = { json: ["room-1"] };
    expect(seen).toEqual({ answers: [answer, answer], once: { ...renewed, renewals: 1, saves: 1 }, third: answer, twice: { token: "token-3", isMarked: false, renewals: 2, saves: 2 } });
  });

  test.each([
    ["the first call", 1, [{ json: ["room-1"] }]],
    ["both calls", 2, []],
  ])("goes on after an interruption of %s", async (_, interrupted, answers) => {
    const seen = await played(
      Effect.gen(function* () {
        const open = yield* connected({ answer: true });
        const { engine, service } = open;
        yield* roomsHeld(service);
        yield* expired(service);
        const first = yield* Effect.forkScoped(rooms(engine));
        yield* open.asked;
        const second = yield* Effect.forkScoped(rooms(engine));
        yield* soon(() => service.count("/ask") === 2 && service.open() === 1, "the second call");
        const calls = [first, second];
        yield* Effect.forEach(calls.slice(0, interrupted), Fiber.interrupt);
        yield* open.answers;
        const answered = yield* Effect.forEach(calls.slice(interrupted), (call) => Fiber.join(call));
        yield* engine.stop;
        return { answered, ...open.held(), renewals: open.renewals() };
      }),
    );
    expect(seen).toEqual({ answered: answers, ...renewed, renewals: 1 });
  });

  test("is a new one after a renewal that a mark ended at once", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { engine, service, held, renewals } = yield* connected();
        yield* roomsHeld(service);
        yield* expired(service);
        engine.session.set("renewal", new Uint8Array([1]));
        const first = yield* rooms(engine);
        engine.session.delete("renewal");
        return { isRefused: isRefused(first), second: yield* rooms(engine), ...held(), renewals: renewals() };
      }),
    );
    expect(seen).toEqual({ isRefused: true, second: { json: ["room-1"] }, ...renewed, renewals: 1 });
  });

  test("keeps its mark while the provider still accepts the old token for a new socket", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const { engine, service, asked: _, held, renewals } = yield* connected();
        yield* service.play({ _tag: "TokenEnds", next: "token-2", answer: "held", unsaid: true });
        yield* Effect.forkScoped(rooms(engine));
        yield* soon(() => renewals() === 1, "the renewal");
        yield* service.play({ _tag: "ConnectionLost" });
        yield* whileTicking(service.play({ _tag: "ConnectionBack" }));
        const states = [yield* Queue.take(engine.events), yield* Queue.take(engine.events)];
        const during = held();
        yield* whileTicking(engine.stop);
        return { states, during, after: held() };
      }),
    );
    expect(seen).toEqual({ states: ["disconnected", "ready"].map((state) => ({ json: { _tag: "Health", state } })), during: unanswered, after: unanswered });
  });

  test("opens a new socket with the new token if the provider refuses the old one before the answer", async () => {
    const seen = await played(
      Effect.gen(function* () {
        const open = yield* connected({ answer: true });
        const { engine, service } = open;
        yield* expired(service);
        yield* Effect.forkScoped(rooms(engine));
        yield* open.asked;
        yield* service.play({ _tag: "ConnectionLost" });
        const back = yield* Effect.forkScoped(service.play({ _tag: "ConnectionBack" }));
        yield* whileTicking(soon(() => service.open() === 1 && service.count("/socket") > 1, "the second socket"));
        const during = open.held();
        yield* open.answers;
        yield* whileTicking(isSoon(() => isOver(back)));
        return { during, states: [yield* Queue.take(engine.events), yield* Queue.take(engine.events)], ...open.held() };
      }),
    );
    expect(seen).toEqual({ during: unanswered, states: ["disconnected", "ready"].map((state) => ({ json: { _tag: "Health", state } })), ...renewed });
  });
});

const calls: ReadonlyArray<readonly [string, (engine: Engine, id: string) => Effect.Effect<Answered>]> = [
  ["history", (engine) => engine.history({ id: HistoryRequestId.make("history-1"), thread: engine.address("chat-1"), direction: "backward", limit: 1 })],
  ["fetchMessage", (engine) => engine.fetchMessage("chat-1", MessageId.make("message-1"))],
  ["getThread", (engine) => engine.getThread("chat-1")],
  ["findPost", (engine) => engine.findPost(WriteRequestId.make("write-0"))],
  ["list_rooms", rooms],
  ["download", (engine) => engine.download({ source: { thread: engine.address("chat-1"), messageId: MessageId.make("message-1") }, attachment: file, maxBytes: 100 })],
  ["post", (engine, id) => engine.post({ ...writeOf(engine, id), content: { text } })],
  ["post with a file", (engine, id) => engine.post({ ...writeOf(engine, id), content: { text, files: [{ name: file.name, contentType: "text/plain", size: bytes.byteLength, sha256: digestOf(bytes), content: Stream.make(bytes) }] } })],
  ["edit", (engine, id) => engine.edit({ ...writeOf(engine, id), messageId: MessageId.make("message-1"), content: { text } })],
  ["delete", (engine, id) => engine.delete({ ...writeOf(engine, id), messageId: MessageId.make("message-1"), authorId: null, isSelf: true, scope: "everyone" })],
];

const writeOf = (engine: Engine, id: string) => ({ id: WriteRequestId.make(id), thread: engine.address("chat-1") });

const filled = (service: Service) =>
  Effect.gen(function* () {
    const message = { chat: "chat-1", id: "message-1", at, from: "person-2", mine: false, text };
    yield* roomsHeld(service);
    yield* service.play({ _tag: "HistoryHeld", chat: "chat-1", messages: [message] });
    yield* service.play({ _tag: "FileHeld", id: file.id, host: "media-1", content: "An invented file" });
    yield* service.play({ _tag: "MessageSent", message });
    yield* service.play({ _tag: "ChatSeen", chat: "chat-1", kind: "direct" });
  });

const statesIn = (engine: Engine) => Effect.map(Queue.clear(engine.events), (events) => events.flatMap((seen) => ("json" in seen && typeof seen.json === "object" && seen.json !== null && "state" in seen.json ? [seen.json["state"]] : [])));

const isRefused = (answer: Answered) => JSON.stringify(answer).includes("Unauthenticated");

describe.concurrent("every call with an old token", () => {
  test.each(calls)("%s renews it once and then answers", async (_, call) => {
    const seen = await played(
      Effect.gen(function* () {
        const { engine, service, held, renewals } = yield* connected();
        yield* filled(service);
        const before = yield* call(engine, "write-1");
        yield* expired(service);
        yield* Queue.clear(engine.events);
        const after = yield* call(engine, "write-2");
        return { isRefused: isRefused(before), isSame: JSON.stringify(after).replaceAll("write-2", "write-1") === JSON.stringify(before), ...held(), renewals: renewals(), states: yield* statesIn(engine) };
      }),
    );
    expect(seen).toEqual({ isRefused: false, isSame: true, ...renewed, renewals: 1, states: [] });
  });

  test.each(calls)("%s reports signed_out once after a lost renewal, and renews nothing", async (_, call) => {
    const seen = await played(
      Effect.gen(function* () {
        const { engine, service, held, renewals } = yield* connected();
        yield* filled(service);
        yield* service.play({ _tag: "TokenEnds", next: "token-2", answer: "kept" });
        yield* Queue.clear(engine.events);
        const answers = yield* Effect.forEach(["write-1", "write-2", "write-3"], (id) => call(engine, id));
        return { areRefused: answers.map(isRefused), ...held(), renewals: renewals(), states: yield* statesIn(engine) };
      }),
    );
    expect(seen).toEqual({ areRefused: [true, true, true], ...unanswered, renewals: 1, states: ["signed_out"] });
  });
});

test("a refused write that waits for its renewal was never sent if the connection ends", async () => {
  const seen = await played(
    Effect.gen(function* () {
      const open = yield* connected({ answer: true });
      yield* expired(open.service);
      const posting = yield* Effect.forkScoped(open.engine.post({ ...writeOf(open.engine, "write-1"), content: { text } }));
      yield* open.asked;
      const stopping = yield* stopped(open);
      const answer = yield* Fiber.join(posting);
      yield* open.answers;
      yield* Fiber.join(stopping);
      return { answer, ...open.held(), sent: open.service.count("/send") };
    }),
  );
  expect(seen).toEqual({ answer: { json: { _tag: "Rejected", request: "write-1", reason: { _tag: "Transport", retry: "retry" } } }, ...renewed, sent: 1 });
});

test("the removal of an old mark leaves the mark of a renewal that began before it was saved", async () => {
  const seen = await played(
    Effect.gen(function* () {
      const service = yield* startService({ token: "token-1" });
      let transactions = 0;
      const late: typeof chatBridge = {
        ...chatBridge,
        connect: (host, checkpoints) =>
          chatBridge.connect({ ...host, store: { ...host.store, transact: (reads, merge) => Effect.andThen(Effect.suspend(() => ((transactions += 1) === 1 ? Effect.sleep(300) : Effect.void)), host.store.transact(reads, merge)) } }, checkpoints),
      };
      const engine = yield* engineWith({ bridge: late, account: "account-1", route: "linked", reach: service.reach, session: savedSession({ token: "token-1", person: "person-1" }) });
      yield* engine.connect;
      yield* soon(() => transactions === 1, "the removal of the mark");
      yield* service.play({ _tag: "TokenEnds", next: "token-2", answer: "held", unsaid: true });
      yield* Effect.forkScoped(rooms(engine));
      yield* soon(() => service.count("/renew") === 1, "the renewal");
      const before = engine.session.has("renewal");
      yield* TestClock.adjust(300);
      const ready = yield* Queue.take(engine.events);
      const after = engine.session.has("renewal");
      yield* whileTicking(engine.stop);
      return { before, ready, after };
    }),
  );
  expect(seen).toEqual({ before: true, ready: { json: { _tag: "Health", state: "ready" } }, after: true });
});

test("a renewal that reaches the provider only after a restart ends in signed_out once, and in no third renewal", async () => {
  const seen = await played(
    Effect.gen(function* () {
      const service = yield* startService({ token: "token-1" });
      let deliver: (() => Promise<Response>) | undefined;
      const delayed: typeof chatBridge = {
        ...chatBridge,
        connect: (host, checkpoints) =>
          chatBridge.connect(
            {
              ...host,
              fetch: (address, options = {}) => {
                if (deliver !== undefined || !String(address).endsWith("/renew")) return host.fetch(address, options);
                const { signal, ...sent } = options;
                deliver = () => host.fetch(address, sent);
                return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
              },
            },
            checkpoints,
          ),
      };
      const engine = yield* engineWith({ bridge: delayed, account: "account-1", route: "linked", reach: service.reach, session: savedSession({ token: "token-1", person: "person-1" }) });
      yield* engine.connect;
      yield* Queue.take(engine.events);
      yield* roomsHeld(service);
      yield* tokenEnds(service);
      yield* soon(() => deliver !== undefined, "the first renewal");
      yield* whileTicking(engine.stop);
      const isMarked = engine.session.has("renewal");
      yield* engine.connect;
      const restarted = yield* Queue.take(engine.events);
      const first = yield* rooms(engine);
      yield* Effect.promise(async () => deliver?.());
      const asked = service.count("/ask");
      const answers = yield* Effect.forEach([1, 2, 3], () => rooms(engine));
      return { isMarked, restarted, first, areRefused: answers.map(isRefused), states: yield* statesIn(engine), renewals: service.count("/renew"), calls: service.count("/ask") - asked };
    }),
  );
  expect(seen).toEqual({ isMarked: true, restarted: { json: { _tag: "Health", state: "ready" } }, first: { json: ["room-1"] }, areRefused: [true, true, true], states: ["signed_out"], renewals: 2, calls: 3 });
});

const stepwise = Effect.provideService(References.MaxOpsBeforeYield, 1);

const refusedWith = (answer: "given" | "kept", release: (refused: number) => Promise<void>) =>
  Effect.gen(function* () {
    const service = yield* startService({ token: "token-1" });
    let refused = 0;
    const bridge: typeof chatBridge = {
      ...chatBridge,
      connect: (host, checkpoints) =>
        chatBridge.connect(
          {
            ...host,
            fetch: async (address, options) => {
              const response = await host.fetch(address, options);
              if (response.status === 401) await release((refused += 1));
              if (String(address).endsWith("/renew")) await Bun.sleep(20);
              return response;
            },
          },
          checkpoints,
        ),
    };
    const engine = yield* engineWith({ bridge, account: "account-1", route: "linked", reach: service.reach, session: savedSession({ token: "token-1", person: "person-1" }) });
    yield* engine.connect;
    yield* Queue.take(engine.events);
    yield* roomsHeld(service);
    yield* service.play({ _tag: "TokenEnds", next: "token-2", answer, unsaid: true });
    const after = (answers: ReadonlyArray<Answered>) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.sleep(20));
        return { refused: answers.filter(isRefused).length, renewals: service.count("/renew"), isMarked: engine.session.has("renewal"), states: yield* statesIn(engine) };
      });
    return { engine, after };
  });

const atOnce = (count: number, answer: "given" | "kept") =>
  Effect.gen(function* () {
    const together = Promise.withResolvers<void>();
    const { engine, after } = yield* refusedWith(answer, (refused) => {
      if (refused === count) together.resolve();
      return together.promise;
    });
    return yield* after(yield* Effect.forEach(Array.from({ length: count }), () => stepwise(rooms(engine)), { concurrency: "unbounded" }));
  });

const interruptedAfter = (turns: number) =>
  Effect.gen(function* () {
    const [both, interrupted] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const { engine, after } = yield* refusedWith("given", (refused) => {
      if (refused === 2) both.resolve();
      return refused === 1 ? both.promise : interrupted.promise;
    });
    const calls = [yield* Effect.forkScoped(stepwise(rooms(engine))), yield* Effect.forkScoped(stepwise(rooms(engine)))];
    yield* Effect.promise(async () => {
      await both.promise;
      for (let turn = 0; turn < turns; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    });
    yield* Effect.forEach(calls.slice(0, 1), Fiber.interrupt);
    interrupted.resolve();
    return yield* after(yield* Effect.forEach(calls.slice(1), (call) => Fiber.join(call)));
  });

const shared = { refused: 0, renewals: 1, isMarked: false, states: [] };

describe.concurrent.each([2, 20])("%i calls at once with an old token that yield at every step", (count) => {
  test("share one renewal and report no signed_out", async () => {
    expect(await Effect.runPromise(Effect.scoped(atOnce(count, "given")))).toEqual(shared);
  });

  test("report signed_out once without an answer to the renewal", async () => {
    expect(await Effect.runPromise(Effect.scoped(atOnce(count, "kept")))).toEqual({ refused: count, renewals: 1, isMarked: true, states: ["signed_out"] });
  });

  test("do the same in a connection that yields at every step", async () => {
    expect(await Effect.runPromise(stepwise(Effect.scoped(atOnce(count, "given"))))).toEqual(shared);
  });
});

test("a call goes on after an interruption of the first one at any step of its renewal", async () => {
  const seen = await Promise.all(Array.from({ length: 20 }, (_, turns) => Effect.runPromise(Effect.scoped(interruptedAfter(turns)))));
  expect(seen).toEqual(seen.map(() => shared));
});

const sender = (service: Service, takes: (path: string, token: string | null) => Response | undefined) =>
  Effect.gen(function* () {
    let requests = 0;
    let taken = 0;
    const provider = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch: (request) => {
            requests += 1;
            const { pathname } = new URL(request.url);
            const refusal = takes(pathname, request.headers.get("authorization"));
            if (request.method === "POST" && refusal?.status !== 401) taken += 1;
            return refusal ?? Response.json({});
          },
        }),
      ),
      (listening) => Effect.promise(() => listening.stop(true)),
    );
    const isHere = (path: string) => ["/send", "/edit", "/delete", "/sent"].includes(path);
    const engine = yield* engineWith({ bridge: chatBridge, account: "account-1", route: "linked", reach: (address) => (isHere(address.pathname) ? `http://127.0.0.1:${provider.port}${address.pathname}` : service.reach(address)), session: savedSession({ token: "token-1", person: "person-1" }) });
    yield* engine.connect;
    yield* Queue.take(engine.events);
    yield* expired(service);
    return { engine, seen: () => ({ requests, taken, renewals: service.count("/renew") }) };
  });

const refused = () => new Response("", { status: 401 });

const redirected = (status: number) => new Response("", { status, headers: { location: "/sent" } });

const providers: ReadonlyArray<readonly [string, (path: string, token: string | null) => Response | undefined, string, { readonly requests: number; readonly taken: number; readonly renewals: number }]> = [
  ["a provider that checks the token first", (_, token) => (token === "token-1" ? refused() : undefined), "Submitted", { requests: 2, taken: 1, renewals: 1 }],
  ...[303, 307, 308].map((status) => [`a ${status}`, (path: string) => (path === "/sent" ? undefined : redirected(status)), "Unknown", { requests: 1, taken: 1, renewals: 0 }] as const),
  ...[400, 422].map((status) => [`a ${status}`, () => new Response("", { status }), "Unknown", { requests: 1, taken: 1, renewals: 0 }] as const),
  ["a 303 to an address that answers 401", (path, token) => (path !== "/sent" ? redirected(303) : token === "token-1" ? refused() : undefined), "Unknown", { requests: 1, taken: 1, renewals: 0 }],
];

describe.concurrent.each(providers)("a write to %s", (_, takes, outcome, counts) => {
  test.each(calls.filter(([name]) => ["post", "edit", "delete"].includes(name)))("is taken once as a %s", async (_, call) => {
    const seen = await played(
      Effect.gen(function* () {
        const { engine, seen } = yield* sender(yield* startService({ token: "token-1" }), takes);
        return { answer: yield* call(engine, "write-1"), ...seen() };
      }),
    );
    expect(seen).toEqual({ answer: { json: { _tag: outcome, request: "write-1" } }, ...counts });
  });
});

describe.concurrent("every call at the end of its connection", () => {
  const outcomes: Readonly<Record<string, Answered>> = {
    post: { json: { _tag: "Unknown", request: "write-1" } },
    "post with a file": { json: { _tag: "Rejected", request: "write-1", reason: { _tag: "Transport", retry: "retry" } } },
    edit: { json: { _tag: "Unknown", request: "write-1" } },
    delete: { json: { _tag: "Unknown", request: "write-1" } },
  };

  test.each(calls)("%s ends with it and asks for nothing more", async (name, call) => {
    let isHeld = false;
    let asked = 0;
    const silent: typeof chatBridge = {
      ...chatBridge,
      connect: (host, checkpoints) =>
        chatBridge.connect(
          {
            ...host,
            fetch: (address, options = {}) => {
              if (!isHeld) return host.fetch(address, options);
              asked += 1;
              return new Promise((_, reject) => options.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
            },
          },
          checkpoints,
        ),
    };
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* startService({ token: "token-1" });
        const engine = yield* engineWith({ bridge: silent, account: "account-1", route: "linked", reach: service.reach, session: savedSession({ token: "token-1", person: "person-1" }) });
        yield* engine.connect;
        yield* Queue.take(engine.events);
        isHeld = true;
        const calling = yield* Effect.forkScoped(call(engine, "write-1"));
        yield* soon(() => asked === 1, "the call");
        yield* engine.stop;
        yield* soon(() => isOver(calling), "the end of the call");
        return { answer: yield* Fiber.join(calling), asked };
      }).pipe(Effect.scoped),
    );
    expect(seen).toEqual({ answer: outcomes[name] ?? { refused: "PlatformUnavailable" }, asked: 1 });
  });
});
