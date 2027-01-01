import { describe, expect, test } from "bun:test";
import { DateTime, Duration, Effect, Semaphore, Stream } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { BridgeCase, Candidate, CaseStep } from "../fixtures/chat/case.ts";
import type { Sent } from "../fixtures/chat/happening.ts";
import type { BridgeEvent, Connection } from "../packages/bridge-sdk/connect.ts";
import { MessageId, PersonId, ThreadId } from "../packages/bridge-sdk/identity.ts";
import type { PostRequest } from "../packages/bridge-sdk/post.ts";
import { fileProbes } from "./bridge-conformance-files.ts";
import { casesFolder, generalCases, operationProblems, probeReport, readSuites, runCase, sampleOf } from "./bridge-conformance.ts";

const briefly = Duration.seconds(10);

const places = Semaphore.makeUnsafe(6);

const alone = <A>(run: Effect.Effect<A>) => Effect.runPromise(Semaphore.withPermit(places, run));

const connectedAs = (change: (connection: Connection) => Partial<Connection>): Candidate => ({
  ...defaultCandidate,
  bridge: { ...chatBridge, connect: (host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({ ...connection, ...change(connection) })) },
});

const reporting = (change: (event: BridgeEvent, sent: ReadonlyMap<string, PostRequest>) => ReadonlyArray<BridgeEvent>) =>
  connectedAs(({ events, post }) => {
    const sent = new Map<string, PostRequest>();
    return {
      events: Stream.flatMap(events, (event) => Stream.fromIterable(change(event, sent))),
      ...(post === undefined ? {} : { post: (request: PostRequest) => Effect.andThen(Effect.sync(() => sent.set(request.id, request)), post(request)) }),
    };
  });

const isChange = (event: BridgeEvent, _tag: string) => event._tag === "Batch" && event.changes.some((change) => change._tag === _tag);

const sample = sampleOf(readSuites(casesFolder).filter(({ platform }) => platform === "LINE"));

const problemsWith = (candidate: Candidate, bridgeCase: BridgeCase) => alone(Effect.map(runCase(candidate, bridgeCase, "linked", briefly), ({ problems }) => problems));

const general = (id: string) => {
  const found = generalCases(sample).find((held) => held.id === id);
  if (found === undefined) throw new Error(`no general case has the name ${id}`);
  return found;
};

const withFiles = (candidate: Candidate) => alone(Effect.map(probeReport(candidate, "linked", { longest: briefly }, fileProbes.filter(({ name }) => ["upload-in-three-chunks", "upload-after-another-one"].includes(name))), ({ lines }) => lines));

const hiddenPost = (probe: string, request: string) => `FAIL Every platform, route linked, probe ${probe}: post ${request}: the service accepted it, and no PostLinked, no SyncGap of its chat and no MessageCreated arrived`;

const hidesEach = [hiddenPost("upload-in-three-chunks", "write-1"), hiddenPost("upload-after-another-one", "write-1"), hiddenPost("upload-after-another-one", "write-2")];

const instead = (change: (link: Extract<BridgeEvent, { readonly _tag: "PostLinked" }>, request: PostRequest) => ReadonlyArray<BridgeEvent>) =>
  reporting((event, sent) => {
    const request = event._tag === "PostLinked" ? sent.get(event.request) : undefined;
    return event._tag !== "PostLinked" || request === undefined || request.content.files === undefined ? [event] : change(event, request);
  });

describe.concurrent("an own post with files", () => {
  test("fails if the bridge tells nothing about it", async () => {
    expect((await withFiles(instead(() => []))).toSorted()).toEqual(hidesEach.toSorted());
  });

  test("fails if the bridge reports a gap of another kind or of another chat", async () => {
    expect(await withFiles(instead((_, { thread }) => [{ _tag: "SyncGap", source: "live", changeKinds: ["ReactionAdded"], thread }]))).toHaveLength(3);
    expect(await withFiles(instead((_, { thread }) => [{ _tag: "SyncGap", source: "live", changeKinds: ["MessageCreated"], thread: { ...thread, id: ThreadId.make("chat-other") } }]))).toHaveLength(3);
  });

  test("passes with its link, with a gap of its chat and with the message itself", async () => {
    const asMessage = instead(({ posted: { id, thread, timestamp } }, { content: { text } }) => [{ _tag: "Batch", source: "live", changes: [{ _tag: "MessageCreated", message: { id, thread, timestamp, contentState: "normal", author: { id: PersonId.make("person-1"), isSelf: true }, text, mentions: [], attachments: [] } }] }]);
    const asGap = instead((_, { thread }) => [{ _tag: "SyncGap", source: "live", changeKinds: ["MessageCreated"], thread }]);
    expect(await Promise.all([defaultCandidate, asMessage, asGap].map(withFiles))).toEqual([[], [], []]);
  });
});

describe.concurrent("an own post and the message that the service sends back", () => {
  const at = "2026-12-01T10:00:00.000Z";
  const text = "An invented text";
  const own = { chat: "chat-1", id: "message-9", at, from: "person-1", mine: true, text } satisfies Sent;
  const normal = (id: string, timestamp = at) => ({ id: own.id, thread: own.chat, timestamp, contentState: "normal", author: { id, isSelf: true }, text, mentions: [], attachments: [] });
  const sentBack = (echo: Sent, message: { readonly [field: string]: unknown }, ...between: ReadonlyArray<CaseStep>): BridgeCase => ({
    id: "invented",
    rule: "Every message has its `thread`, in every state.",
    self: "person-1",
    starts: "linked",
    changeKinds: ["MessageCreated"],
    steps: [
      { service: { _tag: "NextWrite", ends: "accepted", id: own.id, at } },
      { engine: { _tag: "Post", id: "write-1", chat: own.chat, text } },
      { answer: { _tag: "Submitted", request: "write-1" } },
      { event: { _tag: "PostLinked", request: "write-1", posted: { id: own.id, thread: own.chat, timestamp: at, authorId: "person-1", contentState: "normal" } } },
      ...between,
      { service: { _tag: "MessageSent", message: echo } },
      { change: { _tag: "MessageCreated", message } as never, source: "live" },
    ],
  });
  const later = "2026-12-01T10:00:01.000Z";
  const other = { ...own, from: "hidden-1" };
  const alias = { kind: "person", old: "hidden-1", now: "person-1", learned: "event" } as const;
  const joined: ReadonlyArray<CaseStep> = [{ service: { _tag: "SameAs", ...alias } }, { event: { _tag: "AliasFound", alias: { kind: "person", from: "hidden-1", to: "person-1", evidence: "event" } } }];

  test("pass if they agree", async () => {
    expect(await problemsWith(defaultCandidate, sentBack(own, normal("person-1")))).toEqual([]);
  });

  test.each([
    ["time", sentBack({ ...own, at: later }, normal("person-1", later)), `time ${at}, and MessageCreated of message-9 has ${later}`],
    ["author", sentBack(other, normal("hidden-1")), "author person-1, and MessageCreated of message-9 has hidden-1"],
    ["state", sentBack({ ...own, hides: "timer" }, { id: own.id, thread: own.chat, timestamp: at, contentState: "expiring" }), "state normal, and MessageCreated of message-9 has expiring"],
  ] as const)("fail if they differ in the %s", async (_, bridgeCase, problem) => {
    expect(await problemsWith(defaultCandidate, bridgeCase)).toEqual([`post write-1: PostLinked has the ${problem}`]);
  });

  test("pass with two ids of the author that the bridge has joined", async () => {
    expect(await problemsWith(defaultCandidate, sentBack(other, normal("hidden-1"), ...joined))).toEqual([]);
  });
});

describe.concurrent("an own post whose id comes without a time", () => {
  test("fails if the bridge takes the clock of the device", async () => {
    const clocked = reporting((event, sent) => {
      const [request] = sent.values();
      if (event._tag !== "SyncGap" || request === undefined) return [event];
      return [{ _tag: "PostLinked", request: request.id, posted: { id: MessageId.make(sample.mine.id), thread: request.thread, timestamp: DateTime.nowUnsafe(), authorId: PersonId.make(sample.self), contentState: "normal" } }];
    });
    expect(await problemsWith(clocked, general("own-post-without-a-time"))).not.toEqual([]);
    expect(await problemsWith(defaultCandidate, general("own-post-without-a-time"))).toEqual([]);
  });
});

describe.concurrent("an own edit and an own deletion", () => {
  const probed = (candidate: Candidate) => alone(operationProblems(candidate, "linked", { longest: briefly, sample }));

  test.each([
    ["edit", "MessageEdited"],
    ["delete", "MessageDeleted"],
  ] as const)("fail if the service accepts the %s and no %s arrives", async (operation, kind) => {
    const silent = reporting((event) => (isChange(event, kind) ? [] : [event]));
    expect(await probed(silent)).toEqual([`${operation} write-1: the service accepted it, and no ${kind} arrived`]);
  });

  test("fail with another message in the change", async () => {
    const astray = reporting((event) => (event._tag === "Batch" ? [{ ...event, changes: event.changes.map((change) => (change._tag === "MessageDeleted" ? { ...change, messageId: MessageId.make("message-other") } : change)) }] : [event]));
    expect(await probed(astray)).toHaveLength(1);
  });

  test("fail with the clock of the device as the time of an edit", async () => {
    const clocked = reporting((event) => (event._tag === "Batch" ? [{ ...event, changes: event.changes.map((change) => (change._tag === "MessageEdited" ? { ...change, timestamp: DateTime.nowUnsafe() } : change)) }] : [event]));
    expect((await problemsWith(clocked, general("own-edit"))).join("\n")).toMatch(/^step 4: arrived\.change\.timestamp: expected/u);
  });
});

test("a chat emptied of all but its starred messages fails without an occurrence", async () => {
  const at = "2026-12-01T10:00:00.000Z";
  const emptied = (event: { readonly event?: string }, occurrence: { readonly occurrence?: string }): BridgeCase => ({
    id: "invented",
    rule: "Every message has its `thread`, in every state.",
    self: "person-1",
    starts: "linked",
    changeKinds: ["ThreadCleared"],
    steps: [{ service: { _tag: "ChatEmptied", chat: "chat-1", at, keepsStarred: true, ...event } }, { change: { _tag: "ThreadCleared", thread: "chat-1", timestamp: at, keepsStarred: true, ...occurrence }, source: "live" }],
  });
  expect(await problemsWith(defaultCandidate, emptied({ event: "clear-1" }, { occurrence: "clear-1" }))).toEqual([]);
  expect(await problemsWith(defaultCandidate, emptied({}, {}))).toEqual(["step 2: ThreadCleared arrived with keepsStarred and without an occurrence, and OwnMCP then cannot see a repetition"]);
});
