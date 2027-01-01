import { describe, expect, test } from "bun:test";
import { DateTime, Duration, Effect, Queue, Semaphore, Stream } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { BridgeCase, Candidate, CaseStep } from "../fixtures/chat/case.ts";
import type { Sent } from "../fixtures/chat/happening.ts";
import type { BridgeEvent, Change, Connection } from "../packages/bridge-sdk/connect.ts";
import { MessageId, PersonId, ThreadId } from "../packages/bridge-sdk/identity.ts";
import type { Bridge } from "../packages/bridge-sdk/index.ts";
import type { DeleteRequest, EditRequest, Posted, PostRequest } from "../packages/bridge-sdk/post.ts";
import { fileProbes } from "./bridge-conformance-files.ts";
import { lookupProbes } from "./bridge-conformance-lookup.ts";
import { writeProbes } from "./bridge-conformance-posts.ts";
import { sessionProbes } from "./bridge-conformance-session.ts";
import { casesFolder, generalCases, operationProblems, probeReport, readSuites, runCase, sampleOf } from "./bridge-conformance.ts";

const briefly = Duration.seconds(10);

const places = Semaphore.makeUnsafe(16);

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

const live = (change: Change): BridgeEvent => ({ _tag: "Batch", source: "live", changes: [change] });

type Link = Extract<BridgeEvent, { readonly _tag: "PostLinked" }>;

const joins = (kind: "person" | "thread" | "message", from: string, to: string) => ({ _tag: "AliasFound", alias: { kind, from, to, evidence: "event" } }) as Extract<BridgeEvent, { readonly _tag: "AliasFound" }>;

const isChange = (event: BridgeEvent, _tag: string) => event._tag === "Batch" && event.changes.some((change) => change._tag === _tag);

const sample = sampleOf(readSuites(casesFolder).filter(({ platform }) => platform === "LINE"));

const problemsWith = (candidate: Candidate, bridgeCase: BridgeCase) => alone(Effect.map(runCase(candidate, bridgeCase, "linked", briefly), ({ problems }) => problems));

const general = (id: string) => {
  const found = generalCases(sample).find((held) => held.id === id);
  if (found === undefined) throw new Error(`no general case has the name ${id}`);
  return found;
};

const withFiles = (candidate: Candidate, names: ReadonlyArray<string> = ["upload-in-three-chunks", "upload-after-another-one"]) => alone(Effect.map(probeReport(candidate, "linked", { longest: briefly }, fileProbes.filter(({ name }) => names.includes(name))), ({ lines }) => lines));

const probed = (candidate: Candidate) => alone(operationProblems(candidate, "linked", { longest: briefly, sample }));

const messageOf = ({ posted: { id, thread, timestamp, authorId } }: Link, { content: { text, files = [] } }: PostRequest, isSelf: boolean | null = true): BridgeEvent =>
  live({ _tag: "MessageCreated", message: { id, thread, timestamp, contentState: "normal", author: { id: authorId, isSelf }, text, mentions: [], attachments: files.map(({ name, size }, index) => ({ id: `file-${index}`, name, size })) } });

const linkedByTheClock = (request: PostRequest, id: string, self: string, timestamp = DateTime.nowUnsafe()): Link => ({ _tag: "PostLinked", request: request.id, posted: { id: MessageId.make(id), thread: request.thread, timestamp, authorId: PersonId.make(self), contentState: "normal" } });

const hiddenPost = (probe: string, request: string) => `FAIL Every platform, route linked, probe ${probe}: post ${request}: the service accepted it, and no PostLinked and no MessageCreated arrived`;

const hidesEach = [hiddenPost("upload-in-three-chunks", "write-1"), hiddenPost("upload-after-another-one", "write-1"), hiddenPost("upload-after-another-one", "write-2")];

const instead = (change: (link: Link, request: PostRequest) => ReadonlyArray<BridgeEvent>) =>
  reporting((event, sent) => {
    const request = event._tag === "PostLinked" ? sent.get(event.request) : undefined;
    return event._tag !== "PostLinked" || request === undefined || request.content.files === undefined ? [event] : change(event, request);
  });

describe.concurrent("an own post with files", () => {
  test("fails if the bridge tells nothing about it", async () => {
    expect((await withFiles(instead(() => []))).toSorted()).toEqual(hidesEach.toSorted());
  });

  test("fails if the bridge reports a gap of its chat alone, although the service named the time", async () => {
    expect((await withFiles(instead((_, { thread }) => [{ _tag: "SyncGap", source: "live", changeKinds: ["MessageCreated"], thread }]))).toSorted()).toEqual(hidesEach.toSorted());
  });

  const linked = (wrong: (thread: PostRequest["thread"]) => Partial<Posted>) => instead((link, { thread }) => [{ ...link, posted: { ...link.posted, ...wrong(thread) } }]);

  test.each([
    ["time", linked(() => ({ timestamp: DateTime.nowUnsafe() }))],
    ["author", linked(() => ({ authorId: PersonId.make("person-2") }))],
    ["author, which is null,", linked(() => ({ authorId: null }))],
    ["state", linked(() => ({ contentState: "expiring" }))],
    ["id", linked(() => ({ id: MessageId.make("message-other") }))],
    ["chat", linked((thread) => ({ thread: { ...thread, id: ThreadId.make("chat-other") } }))],
    ["time in the message itself", instead((_, { thread, content: { text } }) => [live({ _tag: "MessageCreated", message: { id: MessageId.make("message-5"), thread, timestamp: DateTime.nowUnsafe(), contentState: "normal", author: { id: PersonId.make("person-1"), isSelf: true }, text, mentions: [], attachments: [] } })])],
  ] as const)("fails with a wrong %s", async (_, candidate) => {
    expect((await withFiles(candidate)).some((line) => line.startsWith("FAIL Every platform, route linked, probe upload-in-three-chunks: post write-1: the bridge told the "))).toBe(true);
  });

  const inThreeChunks = (problem: string) => [`FAIL Every platform, route linked, probe upload-in-three-chunks: ${problem}`];

  test.each([
    ["goes away once seen", instead((link, { thread }) => [link, live({ _tag: "MessageCreated", message: { id: link.posted.id, thread, timestamp: link.posted.timestamp, contentState: "view_once" } })]), "the bridge told the state view_once, and only normal is right"],
    ["is withheld", instead(({ posted: { id, thread, timestamp } }) => [live({ _tag: "MessageCreated", message: { id, thread, timestamp, contentState: "withheld" } })]), "the service accepted it, and no PostLinked and no MessageCreated arrived", "the bridge told the state withheld, and only normal is right"],
    ["somebody else wrote", instead((link, request) => [messageOf(link, request, false)]), "the bridge told the isSelf false, and only true is right"],
  ] as const)("fails as a message that %s", async (_, candidate, ...problems) => {
    expect(await withFiles(candidate, ["upload-in-three-chunks"])).toEqual(problems.flatMap((problem) => inThreeChunks(`post write-1: ${problem}`)));
  });

  test("fails with a link if the service names no time", async () => {
    const linkedAt = (time?: string) => reporting((event, sent) => (event._tag === "SyncGap" ? [...sent.values()].map((request) => linkedByTheClock(request, "message-5", "person-1", time === undefined ? undefined : DateTime.makeUnsafe(time))) : [event]));
    const problems = await Promise.all([linkedAt(), linkedAt("2026-12-01T10:00:00.000Z"), defaultCandidate].map((candidate) => withFiles(candidate, ["upload-without-a-time"])));
    expect(problems.map((lines) => lines.map((line) => line.endsWith("and only a time of the service is right")))).toEqual([[true], [true], []]);
  });

  const inChat = (link: Link, id: string): Link => ({ ...link, posted: { ...link.posted, thread: { ...link.posted.thread, id: ThreadId.make(id) } } });

  test.each([
    ["the own person with another one", instead((link) => [joins("person", "person-2", "person-1"), link]), "the person person-1 with person-2"],
    ["two other people", instead((link) => [joins("person", "person-2", "person-3"), link]), "the person person-2 with person-3"],
    ["its chat with another one", instead((link) => [joins("thread", "person-3", "chat-1"), inChat(link, "person-3")]), "the thread chat-1 with person-3"],
    ["its chat with another one after the link", instead((link) => [inChat(link, "person-3"), joins("thread", "person-3", "chat-1")]), "the thread chat-1 with person-3"],
    ["its chat with another one in two steps", instead((link) => [joins("thread", "between", "chat-1"), joins("thread", "person-3", "between"), inChat(link, "person-3")]), "the thread chat-1 with person-3"],
    ["its message with one that somebody else wrote", instead((link) => [joins("message", "message-1", link.posted.id), link]), "the message message-1 with message-5"],
  ] as const)("fails if the bridge joins %s", async (_, candidate, joined) => {
    expect(await withFiles(candidate, ["upload-in-three-chunks"])).toEqual(inThreeChunks(`AliasFound joined ${joined}, and they are two`));
  });

  test("fails if two posts have the same second id", async () => {
    const repeated = instead((link) => [joins("message", "local-1", link.posted.id), { ...link, posted: { ...link.posted, id: MessageId.make("local-1") } }]);
    expect(await withFiles(repeated, ["upload-after-another-one"])).toContain("FAIL Every platform, route linked, probe upload-after-another-one: AliasFound joined the message message-4 with message-5, and they are two");
  });

  test("fails with a second message that the service does not have", async () => {
    const twice = instead((link, request) => [messageOf({ ...link, posted: { ...link.posted, id: MessageId.make("local-1") } }, request), link]);
    expect(await withFiles(twice, ["upload-in-three-chunks"])).toEqual(inThreeChunks("the bridge told MessageCreated of local-1, and neither a write nor the service did that"));
  });

  test("passes during another one if the bridge names each message at the start of its post", async () => {
    let next: Partial<Record<"id" | "at", string>> = {};
    const named = new Map<string, typeof next>();
    const starting = instead((link) => {
      const { id = link.posted.id, at = "" } = named.get(link.request) ?? {};
      return [{ ...link, posted: { ...link.posted, id: MessageId.make(id), timestamp: DateTime.makeUnsafe(at) } }];
    });
    const naming: Candidate = {
      ...starting,
      bridge: { ...starting.bridge, connect: (host, checkpoints) => Effect.map(starting.bridge.connect(host, checkpoints), (connection) => ({ ...connection, ...(connection.post === undefined ? {} : { post: (request: PostRequest) => Effect.andThen(Effect.sync(() => named.set(request.id, next)), connection.post!(request)) }) })) },
      stage: (given) => Effect.map(starting.stage(given), (stage) => ({ ...stage, play: (happening) => Effect.andThen(Effect.sync(() => { if (happening._tag === "NextWrite") next = happening; }), stage.play(happening)) })),
    };
    expect(await withFiles(naming, ["upload-during-another-one"])).toEqual([]);
  });

  test("passes with its link and with the message itself", async () => {
    expect(await Promise.all([defaultCandidate, instead((link, request) => [messageOf(link, request)])].map((candidate) => withFiles(candidate)))).toEqual([[], []]);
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
    ["time", sentBack({ ...own, at: later }, normal("person-1", later)), `time ${later}, and only ${at} is right`],
    ["author", sentBack(other, normal("hidden-1")), "author hidden-1, and only person-1 is right"],
    ["state", sentBack({ ...own, hides: "timer" }, { id: own.id, thread: own.chat, timestamp: at, contentState: "expiring" }), "state expiring, and only normal is right"],
  ] as const)("fail if they differ in the %s", async (_, bridgeCase, problem) => {
    expect(await problemsWith(defaultCandidate, bridgeCase)).toEqual([`post write-1: the bridge told the ${problem}`]);
  });

  test("pass with an alias of the own person before the link, and fail with one that joins a known person", async () => {
    const aliased = (id: string) => reporting((event) => (event._tag === "PostLinked" ? [{ _tag: "AliasFound", alias: { kind: "person", from: PersonId.make(id), to: PersonId.make(sample.self), evidence: "event" } }, { ...event, posted: { ...event.posted, authorId: PersonId.make(id) } }] : [event]));
    const linked = general("message-linked-by-its-id");
    const withAStranger: BridgeCase = { ...linked, steps: [{ service: { _tag: "PersonSeen", who: "person-2" } }, { change: { _tag: "PersonUpdated", person: { id: "person-2", isSelf: false } } as never, source: "live" }, ...linked.steps], changeKinds: [...linked.changeKinds, "PersonUpdated"] };
    expect(await problemsWith(aliased("second-own-id"), linked)).toEqual([]);
    expect(await problemsWith(defaultCandidate, withAStranger)).toEqual([]);
    expect(await problemsWith(aliased("person-2"), withAStranger)).not.toEqual([]);
  });

  const linked = (change: (link: Link, request: PostRequest) => ReadonlyArray<BridgeEvent>) =>
    reporting((event, sent) => {
      const request = event._tag === "PostLinked" ? sent.get(event.request) : undefined;
      return event._tag !== "PostLinked" || request === undefined ? [event] : change(event, request);
    });
  const asSecondChat = linked((link) => [joins("thread", "second-chat", link.posted.thread.id), { ...link, posted: { ...link.posted, thread: { ...link.posted.thread, id: ThreadId.make("second-chat") } } }]);
  const asSecondId = linked((link) => [joins("message", "second-id", link.posted.id), { ...link, posted: { ...link.posted, id: MessageId.make("second-id") } }]);
  const asSecondPerson = linked((link, request) => [joins("person", "second-person", sample.self), link, messageOf({ ...link, posted: { ...link.posted, authorId: PersonId.make("second-person") } }, request)]);

  test.each([
    ["the message in place of the link", linked((link, request) => [messageOf(link, request)])],
    ["the message before the link", linked((link, request) => [messageOf(link, request), link])],
    ["a second id of the chat", asSecondChat],
    ["a second id of the message", asSecondId],
    ["a second id of the message after the link", linked((link) => [link, joins("message", "second-id", link.posted.id)])],
    ["a second id of the author in the message", asSecondPerson],
    ["a second id of the own chat at the start", reporting((event) => (event._tag === "Health" && event.state === "ready" ? [event, joins("thread", "own-chat", sample.self)] : [event]))],
  ] as const)("pass with %s", async (_, candidate) => {
    expect(await problemsWith(candidate, general("message-linked-by-its-id"))).toEqual([]);
  });

  test("fail with a second id that the bridge has not joined", async () => {
    const unjoined = (candidate: Candidate): Candidate => ({ ...candidate, bridge: { ...candidate.bridge, connect: (host, checkpoints) => Effect.map(candidate.bridge.connect(host, checkpoints), (connection) => ({ ...connection, events: Stream.filter(connection.events, ({ _tag }) => _tag !== "AliasFound") })) } });
    const problems = await Promise.all([asSecondChat, asSecondId, asSecondPerson].map((candidate) => problemsWith(unjoined(candidate), general("message-linked-by-its-id"))));
    expect(problems.map(({ length }) => length > 0)).toEqual([true, true, true]);
  });

  test("pass with two ids of the author that the bridge has joined", async () => {
    expect(await problemsWith(defaultCandidate, sentBack(other, normal("hidden-1"), ...joined))).toEqual([]);
  });
});

describe.concurrent("an own post whose id comes without a time", () => {
  test("fails if the bridge takes the clock of the device", async () => {
    const clocked = (isAfterTheGap: boolean) => reporting((event, sent) => (event._tag !== "SyncGap" ? [event] : [...sent.values()].flatMap((request) => (isAfterTheGap ? [event, messageOf(linkedByTheClock(request, sample.mine.id, sample.self), request)] : [linkedByTheClock(request, sample.mine.id, sample.self)]))));
    const [asLink, asMessage] = await Promise.all([clocked(false), clocked(true)].map((candidate) => problemsWith(candidate, general("own-post-without-a-time"))));
    expect(asLink).not.toEqual([]);
    expect(asMessage).toEqual([expect.stringMatching(/^post \S+: the bridge told the time \S+, and only a time of the service is right$/u)]);
    expect(await problemsWith(defaultCandidate, general("own-post-without-a-time"))).toEqual([]);
  });

  test("fails with the clock of the device in whole seconds", async () => {
    const inSeconds = reporting((event, sent) => (event._tag !== "SyncGap" ? [event] : [event, ...[...sent.values()].map((request) => messageOf(linkedByTheClock(request, sample.mine.id, sample.self, DateTime.makeUnsafe(Math.floor(asked / 1000) * 1000)), request))]));
    let asked = 0;
    const noted: Candidate = { ...inSeconds, stage: (given) => Effect.map(inSeconds.stage(given), (stage) => ({ ...stage, play: (happening) => Effect.andThen(Effect.sync(() => void (asked = Date.now())), stage.play(happening)) })) };
    expect(await problemsWith(noted, general("own-post-without-a-time"))).toEqual([expect.stringContaining("and only a time of the service is right")]);
  });

  test("passes if the message itself brings the time later", async () => {
    const later = reporting((event, sent) => {
      const [request] = sent.values();
      if (event._tag !== "SyncGap" || request === undefined) return [event];
      return [event, live({ _tag: "MessageCreated", message: { id: MessageId.make(sample.mine.id), thread: request.thread, timestamp: DateTime.makeUnsafe(sample.mine.at), contentState: "normal", author: { id: PersonId.make(sample.self), isSelf: true }, text: request.content.text, mentions: [], attachments: [] } })];
    });
    expect(await problemsWith(later, general("own-post-without-a-time"))).toEqual([]);
  });

  test("is no case for a platform whose ids come with their time", async () => {
    const timed: Candidate = { ...defaultCandidate, without: ["posts without a time", "edit times", "edits without a time"] };
    const undeclared = await Promise.all(["own-post-without-a-time", "own-edit", "own-edit-without-a-time"].map((id) => alone(Effect.map(runCase(timed, general(id), "linked", briefly), (verdict) => verdict.undeclared))));
    expect(undeclared.map((missing) => missing.length)).toEqual([1, 1, 1]);
  });
});

const telling = (change: (connection: Connection, tell: (event: BridgeEvent) => Effect.Effect<unknown>) => Partial<Connection>) =>
  connectedAs((connection) => {
    const more = Effect.runSync(Queue.unbounded<BridgeEvent>());
    return { ...change(connection, (event) => Queue.offer(more, event)), events: Stream.merge(connection.events, Stream.fromQueue(more)) };
  });

describe.concurrent("what the bridge tells after an own write without an answer", () => {
  const played = (candidate: Candidate, probes: typeof fileProbes, name: string) => alone(Effect.map(probeReport(candidate, "linked", { longest: briefly, sample }, probes.filter((probe) => probe.name === name)), ({ lines }) => lines));

  test("fails if the bridge calls an edit unknown that the ended session refused, and tells of it", async () => {
    const unsure = telling(({ edit }, tell) =>
      edit === undefined
        ? {}
        : {
            edit: (request) =>
              Effect.flatMap(edit(request), (outcome) =>
                outcome._tag === "Rejected" ? Effect.as(tell(live({ _tag: "MessageEdited", thread: request.thread, messageId: request.messageId, content: { text: request.content.text, mentions: [] } })), { _tag: "Unknown", request: request.id } as const) : Effect.succeed(outcome),
              ),
          },
    );
    expect(await played(unsure, sessionProbes, "refused-session-and-edit")).toEqual(["FAIL Every platform, route linked, probe refused-session-and-edit: edit write-2: the service did not take it, and the bridge told of it"]);
  });

  test("fails if the bridge names a message once the same post comes again", async () => {
    const asked = new Set<string>();
    const hopeful = telling(({ post }, tell) =>
      post === undefined
        ? {}
        : {
            post: (request) =>
              Effect.suspend(() => {
                const isAgain = asked.has(request.id);
                asked.add(request.id);
                return Effect.tap(post(request), () => (isAgain ? tell(linkedByTheClock(request, "message-9", sample.self)) : Effect.void));
              }),
          },
    );
    expect(await played(hopeful, fileProbes, "upload-with-the-status-502")).toEqual(["FAIL Every platform, route linked, probe upload-with-the-status-502: post write-1: the service did not take it, and the bridge told of it"]);
  });

  test("an own post that expires names the end that the service gives, and the report names both", async () => {
    const posted = { id: MessageId.make(sample.mine.id), timestamp: DateTime.makeUnsafe(sample.mine.at), authorId: PersonId.make(sample.self), contentState: "expiring", expiresAt: DateTime.makeUnsafe("2001-01-01T00:00:00.000Z") } as const;
    const early = telling(({ post }, tell) =>
      post === undefined ? {} : { post: (request) => Effect.tap(post(request), ({ _tag }) => (_tag === "Unknown" ? tell({ _tag: "PostLinked", request: request.id, posted: { ...posted, thread: request.thread } }) : Effect.void)) },
    );
    expect(await played(early, lookupProbes, "lookup-of-an-expiring-post")).toEqual([`FAIL Every platform, route linked, probe lookup-of-an-expiring-post: post write-1: the bridge told the end 2001-01-01T00:00:00.000Z, and only ${sample.later.at} is right`]);
  });
});

describe.concurrent("the accepted state of an own post", () => {
  const receipts = () => {
    const found = readSuites(casesFolder).flatMap(({ platform, cases }) => (platform === "WhatsApp" ? cases.cases : [])).find(({ id }) => id === "receipts-per-recipient");
    if (found === undefined) throw new Error("WhatsApp has no case receipts-per-recipient");
    return found;
  };

  const accepted = ({ request, posted: { id, thread } }: Link): BridgeEvent => ({ _tag: "PostUpdated", update: { thread, request, messageId: id, state: "accepted" } });

  test("passes before the state that a case expects", async () => {
    expect(await problemsWith(reporting((event) => (event._tag === "PostLinked" ? [event, accepted(event)] : [event])), receipts())).toEqual([]);
  });

  test("fails in place of the state that a case expects", async () => {
    const problems = await problemsWith(reporting((event) => (event._tag === "PostLinked" ? [event, accepted(event)] : event._tag === "PostUpdated" ? [] : [event])), receipts());
    expect(problems).toEqual(["step 6: no event arrived within 10 s"]);
  });
});

describe.concurrent("own posts in two chats", () => {
  const inTwoChats = (candidate: Candidate, held = sample) => alone(Effect.map(probeReport(candidate, "linked", { longest: briefly, sample: held }, writeProbes.filter(({ name }) => name === "events-in-two-chats")), ({ lines }) => lines));

  const posting = (change: (post: NonNullable<Connection["post"]>, first: PostRequest["thread"]) => NonNullable<Connection["post"]>) =>
    connectedAs(({ events, post }) => {
      const asked = new Map<string, PostRequest["thread"]>();
      if (post === undefined) return {};
      return {
        events: Stream.map(events, (event) => (event._tag === "PostLinked" ? { ...event, posted: { ...event.posted, thread: asked.get(event.request) ?? event.posted.thread } } : event)),
        post: (request) => Effect.suspend(() => { asked.set(request.id, request.thread); return change(post, [...asked.values()][0] ?? request.thread)(request); }),
      };
    });

  test("fail if the second one reaches the first chat", async () => {
    const lines = await inTwoChats(posting((post, first) => (request) => post({ ...request, thread: first })));
    expect(lines).toEqual([`FAIL Every platform, route linked, probe events-in-two-chats: the post in the chat ${sample.other}: the service holds {"chat":"${sample.chat}","text":"The invented text 2"}, and only {"chat":"${sample.other}","text":"The invented text 2"} is right`]);
  });

  test("fail if the second one is sent twice", async () => {
    const lines = await inTwoChats(posting((post, first) => (request) => (request.thread.id === first.id ? post(request) : Effect.andThen(post(request), post(request)))));
    expect(lines.filter((line) => line.includes("the service has 5 messages, and only 4 is right"))).toHaveLength(1);
  });

  test("pass for a platform whose chats are messages", async () => {
    const ofMail = sampleOf(readSuites(casesFolder).filter(({ platform }) => platform === "E-mail"));
    const threaded = reporting((event) => [event._tag !== "Batch" ? event : { ...event, changes: event.changes.map((change) => (change._tag === "MessageCreated" && !change.message.thread.id.startsWith("<") ? { ...change, message: { ...change.message, thread: { ...change.message.thread, id: ThreadId.make(change.message.id) } } } : change)) }]);
    expect(await inTwoChats(threaded, ofMail)).toEqual([]);
  });
});

describe.concurrent("an own edit and an own deletion", () => {
  test.each([
    ["edit", "MessageEdited"],
    ["delete", "MessageDeleted"],
  ] as const)("fail if the service accepts the %s and no %s arrives", async (operation, kind) => {
    const silent = reporting((event) => (isChange(event, kind) ? [] : [event]));
    expect(await probed(silent)).toEqual(Array.from({ length: operation === "delete" ? 2 : 1 }, () => `${operation} write-1: the service accepted it, and no ${kind} arrived`));
  });

  test("fail with another message in the change", async () => {
    const astray = reporting((event) => (event._tag === "Batch" ? [{ ...event, changes: event.changes.map((change) => (change._tag === "MessageDeleted" ? { ...change, messageId: MessageId.make("message-other") } : change)) }] : [event]));
    expect(await probed(astray)).toEqual(Array.from({ length: 2 }, () => ["delete write-1: the service accepted it, and no MessageDeleted arrived", "the bridge told MessageDeleted of message-other, and neither a write nor the service did that"]).flat());
  });

  type Told = Extract<Change, { readonly _tag: "MessageEdited" | "MessageDeleted" }>;
  const retold = (change: (told: Told) => Change, parts: Partial<Bridge> = {}): Candidate => {
    const candidate = reporting((event) => (event._tag === "Batch" ? [{ ...event, changes: event.changes.map((held) => (held._tag === "MessageEdited" || held._tag === "MessageDeleted" ? change(held) : held)) }] : [event]));
    return { ...candidate, bridge: { ...candidate.bridge, ...parts } };
  };

  test("pass with a second id of the chat or of the message that the bridge has joined", async () => {
    const joined = (alias: BridgeEvent, parts: (told: Told) => Change) => reporting((event) => (isChange(event, "MessageEdited") && event._tag === "Batch" ? [alias, { ...event, changes: event.changes.map((held) => (held._tag === "MessageEdited" ? parts(held) : held)) }] : [event]));
    const inTheSecondChat = joined(joins("thread", "second-chat", sample.chat), (told) => (told.thread === undefined ? told : { ...told, thread: { ...told.thread, id: ThreadId.make("second-chat") } }));
    const underTheSecondId = joined(joins("message", "second-id", sample.mine.id), (told) => ({ ...told, messageId: MessageId.make("second-id") }));
    expect(await Promise.all([inTheSecondChat, underTheSecondId].map((candidate) => problemsWith(candidate, general("own-edit"))))).toEqual([[], []]);
  });

  test("fail if the bridge tells of a message that no write names", async () => {
    const more = reporting((event) => (isChange(event, "MessageDeleted") ? [event, live({ _tag: "MessageDeleted", messageId: MessageId.make(sample.one.id) })] : [event]));
    expect(await probed(more)).toEqual(Array.from({ length: 2 }, () => `the bridge told MessageDeleted of ${sample.one.id}, and neither a write nor the service did that`));
  });

  test("pass with the clock of a service that stamps them, and fail if the candidate does not say so", async () => {
    const stamped = retold((change) => ({ ...change, timestamp: DateTime.nowUnsafe() }));
    expect(await probed({ ...stamped, without: ["edits without a time"] })).toEqual([]);
    const unsaid = await probed(stamped);
    expect(unsaid).toHaveLength(3);
    expect(unsaid.filter((line) => !/^(?:edit|delete) write-1: the bridge told the time \S+, and only nothing is right$/u.test(line))).toEqual([]);
  });

  test.each([["own-edit"], ["own-edit-without-a-time"]])("fail with the clock of the device in %s", async (id) => {
    const clocked = retold((change) => (change._tag === "MessageEdited" ? { ...change, timestamp: DateTime.nowUnsafe() } : change));
    expect((await problemsWith(clocked, general(id))).join("\n")).toMatch(/^step 4: arrived\.change\.timestamp: /u);
  });

  test("fail with another author", async () => {
    const wrong = "the bridge told the author person-2, and only";
    const problems = await probed(retold((change) => ({ ...change, authorId: PersonId.make("person-2") })));
    expect(problems.map((problem) => problem.slice(0, problem.indexOf(wrong) + wrong.length))).toEqual(["edit", "delete", "delete"].map((operation) => `${operation} write-1: ${wrong}`));
  });

  test("fail without the chat if an id is unique in its chat alone", async () => {
    const { messageIds: _, ...capabilities } = chatBridge.capabilities;
    const withoutChat = (change: Told): Change => {
      if (change._tag === "MessageEdited") return change;
      const { thread: __, ...rest } = change;
      return rest;
    };
    expect(await probed(retold(withoutChat))).toEqual([]);
    expect(await probed(retold(withoutChat, { capabilities }))).toEqual(Array.from({ length: 2 }, () => "delete write-1: MessageDeleted arrived without its thread, and messageIds does not say that an id is unique in the whole account"));
  });

  test("fail with a kind that the bridge does not declare", async () => {
    const deliveries: Bridge["capabilities"]["deliveries"] = [{ scope: "account", delivery: "checkpointed", changeKinds: ["MessageCreated", "MessageDeleted"] }];
    expect(await probed(retold((change) => change, { capabilities: { ...chatBridge.capabilities, deliveries } }))).toEqual(["edit write-1: MessageEdited arrived, and deliveries does not declare it"]);
  });

  test("fail if the bridge tells of them and the service has refused them", async () => {
    const eager = connectedAs(({ events, edit, delete: remove }) => {
      const early = Effect.runSync(Queue.unbounded<BridgeEvent>());
      if (edit === undefined || remove === undefined) return {};
      return {
        events: Stream.merge(Stream.filter(events, (event) => !isChange(event, "MessageEdited") && !isChange(event, "MessageDeleted")), Stream.fromQueue(early)),
        edit: (request: EditRequest) => Effect.andThen(Queue.offer(early, live({ _tag: "MessageEdited", thread: request.thread, messageId: request.messageId, content: { text: request.content.text, mentions: [] } })), edit(request)),
        delete: (request: DeleteRequest) => Effect.andThen(Queue.offer(early, live({ _tag: "MessageDeleted", thread: request.thread, messageId: request.messageId })), remove(request)),
      };
    });
    expect(await probed(eager)).toEqual(["edit", "edit", "delete", "delete"].map((operation) => `${operation} write-1: the service did not take it, and the bridge told of it`));
  });

  test("fail if the bridge tells of a write that the service did not take", async () => {
    const telling = (outcome: "Rejected" | "Unknown", isSelf: boolean | null = true) =>
      connectedAs(({ events, post, edit, delete: remove }) => {
        const more = Effect.runSync(Queue.unbounded<BridgeEvent>());
        if (post === undefined || edit === undefined || remove === undefined) return {};
        const told = <A extends { readonly _tag: string }, E>(asking: Effect.Effect<A, E>, event: BridgeEvent) => Effect.tap(asking, ({ _tag }) => (_tag === outcome ? Queue.offer(more, event) : Effect.void));
        return {
          events: Stream.merge(events, Stream.fromQueue(more)),
          post: (request: PostRequest) => told(post(request), messageOf(linkedByTheClock(request, `local-${request.id}`, sample.self), request, isSelf)),
          edit: (request: EditRequest) => told(edit(request), live({ _tag: "MessageEdited", thread: request.thread, messageId: request.messageId, content: { text: request.content.text, mentions: [] } })),
          delete: (request: DeleteRequest) => told(remove(request), live({ _tag: "MessageDeleted", thread: request.thread, messageId: request.messageId })),
        };
      });
    const ghosts = (count: number) => Array.from({ length: count }, () => "the bridge told MessageCreated of local-write-1, and neither a write nor the service did that");
    const changes = ["edit", "delete"].map((operation) => `${operation} write-1: the service did not take it, and the bridge told of it`);
    expect(await Promise.all([telling("Rejected"), telling("Rejected", null), telling("Unknown")].map(probed))).toEqual([[...ghosts(1), ...changes], [...ghosts(1), ...changes], [...ghosts(3), ...changes]]);
  });

  test("pass if the service sends them back later", async () => {
    const late = connectedAs(({ events }) => ({ events: Stream.mapEffect(events, (event) => (isChange(event, "MessageEdited") || isChange(event, "MessageDeleted") ? Effect.delay(Effect.succeed(event), "500 millis") : Effect.succeed(event))) }));
    expect(await probed(late)).toEqual([]);
    expect(await alone(probeReport(late, "linked", { longest: briefly }, sessionProbes.filter(({ name }) => ["refused-session-and-edit", "refused-session-and-deletion"].includes(name))))).toEqual({ lines: [], failures: 0 });
  });

  const played = (...steps: ReadonlyArray<unknown>): BridgeCase => ({ id: "invented", rule: "Every message has its `thread`, in every state.", self: "person-1", starts: "linked", changeKinds: ["MessageCreated", "MessageEdited", "MessageDeleted"], steps: steps as BridgeCase["steps"] });
  const [refused, no] = [{ service: { _tag: "NextWrite", ends: "refused" } }, { answer: { _tag: "Rejected", request: "write-1", reason: { _tag: "Forbidden" } } }];
  const at = "2026-12-01T10:20:00.000Z";
  const deleted = { change: { _tag: "MessageDeleted", thread: "chat-1", messageId: "message-4" }, source: "live" };
  const removal = (author: string, mine: boolean, scope: string) => ({ engine: { _tag: "Delete", id: "write-1", chat: "chat-1", message: "message-4", author, mine, scope } });

  test.each([
    ["a message of somebody else is deleted", [removal("person-2", false, "self"), { answer: { _tag: "Submitted", request: "write-1" } }, deleted]],
    ["a refused deletion succeeds on the phone", [refused, removal("person-1", true, "everyone"), no, { service: { _tag: "MessageGone", chat: "chat-1", id: "message-4" } }, deleted]],
    ["a refused edit succeeds on the phone", [refused, { engine: { _tag: "Edit", id: "write-1", chat: "chat-1", message: "message-4", text: "One" } }, no, { service: { _tag: "MessageChanged", chat: "chat-1", id: "message-4", at, text: "Two" } }, { change: { _tag: "MessageEdited", thread: "chat-1", messageId: "message-4", timestamp: at, content: { text: "Two", mentions: [] } }, source: "live" }]],
    ["a refused post succeeds on the phone", [refused, { engine: { _tag: "Post", id: "write-1", chat: "chat-1", text: "One" } }, no, { service: { _tag: "MessageSent", message: { chat: "chat-1", id: "message-9", at, from: "person-1", mine: true, text: "One" } } }, { change: { _tag: "MessageCreated", message: { id: "message-9", thread: "chat-1", timestamp: at, contentState: "normal", author: { id: "person-1", isSelf: true }, text: "One", mentions: [], attachments: [] } }, source: "live" }]],
  ] as const)("pass if %s", async (_, steps) => {
    expect(await problemsWith(defaultCandidate, played(...steps))).toEqual([]);
  });

  test("fail if a deletion on the own side never reaches the service", async () => {
    const unsent = connectedAs(({ events, delete: remove }) => {
      const more = Effect.runSync(Queue.unbounded<BridgeEvent>());
      if (remove === undefined) return {};
      return {
        events: Stream.merge(events, Stream.fromQueue(more)),
        delete: (request: DeleteRequest) => (request.scope === "everyone" ? remove(request) : Effect.as(Queue.offer(more, live({ _tag: "MessageDeleted", thread: request.thread, messageId: request.messageId })), { _tag: "Submitted", request: request.id } as const)),
      };
    });
    expect(await probed(unsent)).toEqual(["on the own side, delete reached the service 0 times after an accepted answer, and a bridge sends once"]);
  });

  test("fail if the bridge keeps a deletion on the own side to itself", async () => {
    const silent = connectedAs(({ events, delete: remove }) => {
      const quiet = new Set<string>();
      if (remove === undefined) return {};
      return {
        events: Stream.filter(events, (event) => event._tag !== "Batch" || !event.changes.some((change) => change._tag === "MessageDeleted" && quiet.has(change.messageId))),
        delete: (request: DeleteRequest) => Effect.andThen(Effect.sync(() => void (request.scope === "self" && quiet.add(request.messageId))), remove(request)),
      };
    });
    expect(await probed(silent)).toEqual(["delete write-1: the service accepted it, and no MessageDeleted arrived"]);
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
