import { describe, expect, test } from "bun:test";
import { DateTime, Duration, Effect, Option, Semaphore, Stream } from "effect";
import { digestOf, engineWith, firstOf } from "../apps/engine/test/bridge/harness.ts";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { Candidate } from "../fixtures/chat/case.ts";
import type { Connection } from "../packages/bridge-sdk/connect.ts";
import { MessageId, PersonId } from "../packages/bridge-sdk/identity.ts";
import { type Bridge, ChatError } from "../packages/bridge-sdk/index.ts";
import { type PostRequest, WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { probeReport } from "./bridge-conformance.ts";
import { lookupProbes } from "./bridge-conformance-lookup.ts";

const briefly = Duration.seconds(10);

const places = Semaphore.makeUnsafe(16);

const candidateWith = (parts: Partial<Bridge>): Candidate => ({ ...defaultCandidate, bridge: { ...chatBridge, ...parts } });

type Lookup = Required<Pick<Connection, "post" | "findPost">>;

const looking = (change: (lookup: Lookup) => Partial<Lookup>) =>
  candidateWith({ connect: (host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({ ...connection, ...(connection.post === undefined || connection.findPost === undefined ? {} : change({ post: connection.post, findPost: connection.findPost })) })) });

const reportOf = (candidate: Candidate, name?: string, longest = briefly) =>
  Effect.runPromise(Semaphore.withPermit(places, probeReport(candidate, "linked", { longest }, name === undefined ? lookupProbes : lookupProbes.filter((probe) => probe.name === name))));

const failing = (name: string, ...problems: ReadonlyArray<string>) => ({ lines: problems.map((problem) => `FAIL Every platform, route linked, probe ${name}: ${problem}`), failures: problems.length });

const right = { lines: [], failures: 0 };

const addressed = (id: string, minute: string) => JSON.stringify({ id, thread: { platform: "invented", account: "account-1", id: "chat-1" }, timestamp: `2026-12-01T10:${minute}:00.000Z`, authorId: "person-1", contentState: "normal" });

const nullBeforeReady = `a post whose answer was lost, right after the next connect: findPost answered null, and only a failure or ${addressed("message-5", "20")} is right`;

const sendingAgain = looking(({ post, findPost }) => {
  const sent = new Map<WriteRequestId, PostRequest>();
  return {
    post: (request) => Effect.andThen(Effect.sync(() => sent.set(request.id, request)), post(request)),
    findPost: (id) => {
      const request = sent.get(id);
      return request === undefined ? findPost(id) : Effect.andThen(post(request), findPost(id));
    },
  };
});

const overItsSocket = (readies: number, before: "fails" | "says null" = "fails") =>
  candidateWith({
    connect: (host, checkpoints) =>
      Effect.map(chatBridge.connect(host, checkpoints), (connection) => {
        let isOpen = false;
        const opened = Effect.andThen(Effect.sleep("300 millis"), Effect.sync(() => void (isOpen = true)));
        const events = Stream.flatMap(connection.events, (event) => (event._tag === "Health" && event.state === "ready" ? Stream.fromIterableEffect(Effect.as(opened, Array.from({ length: readies }, () => event))) : Stream.make(event)));
        const closed = new ChatError.ChatError({ platform: "invented", op: "findPost", reason: new ChatError.PlatformUnavailable({ retry: "retry" }) });
        return { ...connection, events, findPost: (id) => Effect.suspend(() => (isOpen && connection.findPost !== undefined ? connection.findPost(id) : before === "fails" ? Effect.fail(closed) : Effect.succeed(null))) };
      }),
  });

describe.concurrent("the lookup of a post", () => {
  test("answers an accepted post with its id, thread and time", async () => {
    const name = "lookup-of-an-accepted-post";
    const blind = looking(() => ({ findPost: () => Effect.succeed(null) }));
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(await reportOf(blind, name)).toEqual(failing(name, `an accepted post: findPost answered null, and only ${addressed("message-5", "20")} is right`));
  });

  test("finds a post whose answer was lost, and sends nothing", async () => {
    const name = "lookup-after-a-lost-answer";
    const at = "a post whose answer was lost";
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    const { lines, failures } = await reportOf(sendingAgain, name);
    expect(failures).toBe(3);
    expect(lines.slice(1)).toEqual(failing(name, `${at}: findPost sent 1 writes, and it only reads`, `${at}: the service has 2 messages, and only 1 is right`).lines);
  });

  test("finds a post of an earlier connection", async () => {
    const name = "lookup-in-the-next-connection";
    const forgetful = looking(({ post, findPost }) => {
      const sent = new Set<WriteRequestId>();
      return { post: (request) => Effect.andThen(Effect.sync(() => sent.add(request.id)), post(request)), findPost: (id) => (sent.has(id) ? findPost(id) : Effect.succeed(null)) };
    });
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(await reportOf(forgetful, name)).toEqual(failing(name, nullBeforeReady, `a post whose answer was lost, in the next connection: findPost answered null, and only ${addressed("message-5", "20")} is right`));
  });

  test("waits for ready in the next connection, and a failure before it is right", async () => {
    const name = "lookup-in-the-next-connection";
    let connections = 0;
    const silentLater = candidateWith({
      connect: (host, checkpoints) =>
        Effect.map(chatBridge.connect(host, checkpoints), (connection) => {
          connections += 1;
          return connections === 1 ? connection : { ...connection, events: Stream.map(connection.events, (event) => (event._tag === "Health" ? { ...event, state: "disconnected" as const } : event)) };
        }),
    });
    expect(await reportOf(overItsSocket(1), name)).toEqual(right);
    expect(await reportOf(silentLater, name, Duration.seconds(2))).toEqual(failing(name, "the next connection reported no ready within 2 s"));
  });

  test("fails before ready if it cannot ask, and null is wrong there", async () => {
    const name = "lookup-in-the-next-connection";
    expect(await reportOf(overItsSocket(1, "says null"), name)).toEqual(failing(name, nullBeforeReady));
  });

  test("takes ready from the next connection, and an old ready is none", async () => {
    expect(await reportOf(overItsSocket(2), "lookup-in-the-next-connection")).toEqual(right);
  });

  test("tells two posts with one text apart", async () => {
    const name = "lookup-of-equal-texts";
    const byText = looking(({ post, findPost }) => {
      const sent: Array<PostRequest> = [];
      const textOf = (id: WriteRequestId) => sent.find((request) => request.id === id)?.content.text;
      return {
        post: (request) => Effect.andThen(Effect.sync(() => void sent.push(request)), post(request)),
        findPost: (id) => findPost(sent.findLast(({ content }) => content.text === textOf(id))?.id ?? id),
      };
    });
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(await reportOf(byText, name)).toEqual(failing(name, `the first of two posts with one text: findPost answered ${addressed("message-5", "20")}, and only ${addressed("message-4", "15")} is right`));
  });

  test("answers null for an id that was never sent, and a failure is wrong there", async () => {
    const name = "lookup-of-an-unknown-id";
    const strict = looking(({ findPost }) => ({ findPost: (id) => Effect.flatMap(findPost(id), (found) => (found === null ? Effect.die("nothing is there") : Effect.succeed(found))) }));
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(await reportOf(strict, name)).toEqual(failing(name, 'an id that was never sent: findPost answered {"refused":"nothing is there"}, and only null is right'));
  });

  test("fails after a failed answer, and null is wrong there", async () => {
    const name = "lookup-that-fails";
    const calm = looking(({ post, findPost }) => {
      const accepted = new Set<WriteRequestId>();
      return {
        post: (request) => Effect.tap(post(request), ({ _tag }) => Effect.sync(() => void (_tag === "Submitted" && accepted.add(request.id)))),
        findPost: (id) => (accepted.has(id) ? findPost(id) : Effect.catch(findPost(id), () => Effect.succeed(null))),
      };
    });
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(await reportOf(calm, name)).toEqual(failing(name, ...["the status 502", "a cut connection", "an answer that nobody can read"].map((when) => `${when}: findPost answered null, and only a failure is right`)));
  });

  test("finds the end of a post that expires", async () => {
    const name = "lookup-of-an-expiring-post";
    const lasting = looking(({ findPost }) => ({ findPost: (id) => Effect.map(findPost(id), (found) => (found === null ? null : { ...found, contentState: "normal" as const })) }));
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect((await reportOf(lasting, name)).failures).toBe(1);
  });

  test("fails for a post without a time, and the clock of the device is wrong there", async () => {
    const name = "lookup-without-a-time";
    const clocked = looking(({ post, findPost }) => {
      const sent = new Map<WriteRequestId, PostRequest>();
      return {
        post: (request) => Effect.andThen(Effect.sync(() => sent.set(request.id, request)), post(request)),
        findPost: (id) =>
          Effect.catch(findPost(id), (failure) => {
            const request = sent.get(id);
            return request === undefined ? Effect.fail(failure) : Effect.succeed({ id: MessageId.make("message-5"), thread: request.thread, timestamp: DateTime.nowUnsafe(), authorId: PersonId.make("person-1"), contentState: "normal" as const });
          }),
      };
    });
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect((await reportOf(clocked, name)).lines.join("\n")).toMatch(/a post without a time: findPost answered \{.*\}, and only a failure is right$/u);
  });

  test.each([
    ["author", { authorId: PersonId.make("person-2") }],
    ["state", { contentState: "expiring" }],
  ] as const)("fails with another %s than the service has", async (_, wrong) => {
    const name = "lookup-of-an-accepted-post";
    const changed = looking(({ findPost }) => ({ findPost: (id) => Effect.map(findPost(id), (found) => (found === null ? null : { ...found, ...wrong })) }));
    expect((await reportOf(changed, name)).failures).toBe(1);
  });

  test("is named in the report if the file of a bridge leaves it out", async () => {
    const { capabilities } = chatBridge;
    const { descriptor } = capabilities;
    const without = candidateWith({ capabilities: { ...capabilities, descriptor: { ...descriptor, capabilities: descriptor.capabilities.filter((operation) => operation !== "findPost") } } });
    expect(await reportOf(without)).toEqual({ lines: lookupProbes.map(({ name }) => `not declared: Every platform, route linked, probe ${name}: capabilities.json leaves out findPost`), failures: 0 });
  });
});

test("a post that ends during its upload stays unknown to the invented bridge, and its lookup finds none", async () => {
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const stage = yield* defaultCandidate.stage({ self: "person-1", starts: "linked", route: "linked" });
      const engine = yield* engineWith({ bridge: chatBridge, account: "account-1", route: "linked", reach: stage.reach, session: stage.session });
      yield* engine.connect;
      yield* firstOf(engine);
      const id = WriteRequestId.make("write-1");
      const bytes = new Uint8Array([1, 2, 3]);
      const posting = (content: Stream.Stream<Uint8Array>) => engine.post({ id, thread: engine.address("chat-1"), content: { text: "An invented text", files: [{ name: "invented.bin", contentType: "application/octet-stream", size: 3, sha256: digestOf(bytes), content }] } });
      const first = yield* Effect.timeoutOption(posting(Stream.concat(Stream.make(bytes), Stream.never)), "500 millis");
      return { isEnded: Option.isNone(first), second: yield* posting(Stream.make(bytes)), found: yield* engine.findPost(id), writes: stage.count("writes") };
    }).pipe(Effect.scoped),
  );
  expect(seen).toEqual({ isEnded: true, second: { json: { _tag: "Unknown", request: "write-1" } }, found: { json: null }, writes: 0 });
});

test("a time that nobody can read is a failed lookup of the invented bridge", async () => {
  const found = await Effect.runPromise(
    Effect.gen(function* () {
      const stage = yield* defaultCandidate.stage({ self: "person-1", starts: "linked", route: "linked" });
      const engine = yield* engineWith({ bridge: chatBridge, account: "account-1", route: "linked", reach: stage.reach, session: stage.session });
      yield* engine.connect;
      yield* stage.play({ _tag: "NextWrite", ends: "accepted", id: "message-5", at: "soon" });
      yield* engine.post({ id: WriteRequestId.make("write-1"), thread: engine.address("chat-1"), content: { text: "An invented text" } });
      return yield* engine.findPost(WriteRequestId.make("write-1"));
    }).pipe(Effect.scoped),
  );
  expect(found).toEqual({ refused: "InvalidResponse" });
});
