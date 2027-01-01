import { DateTime, Duration, Effect, Queue, Semaphore, Stream } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { Candidate, Sample } from "../fixtures/chat/case.ts";
import { type Happening, isTaking } from "../fixtures/chat/happening.ts";
import type { BridgeEvent, Change, Connection } from "../packages/bridge-sdk/connect.ts";
import { MessageId, PersonId, type ThreadAddress, ThreadId } from "../packages/bridge-sdk/identity.ts";
import type { Message } from "../packages/bridge-sdk/message.ts";
import type { Posted, PostRequest, WriteOutcome, WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { connectProbes } from "./bridge-conformance-connect.ts";
import { endProbes } from "./bridge-conformance-end.ts";
import { fileProbes } from "./bridge-conformance-files.ts";
import { lookupProbes } from "./bridge-conformance-lookup.ts";
import { sessionProbes } from "./bridge-conformance-session.ts";
import { casesFolder, generalCases, operationProblems, probeReport, readSuites, runCase, sampleOf } from "./bridge-conformance.ts";

type Operation = "post" | "edit" | "delete";

type Time = "before the write" | "during the write" | "after the write" | "a second after the write" | "during the lookup" | "after the lookup" | "in place of the right event";

interface Place {
  readonly name: string;
  readonly operation: Operation;
  readonly isTold: boolean;
  readonly isTaken: boolean;
  readonly isLookedUp: boolean;
  readonly isForeign: boolean;
  readonly first: string;
  readonly play: (candidate: Candidate) => Effect.Effect<ReadonlyArray<string>>;
}

interface Written {
  readonly request: string;
  readonly thread: ThreadAddress;
  readonly message: string;
  readonly at: string;
}

interface Mixup {
  readonly name: string;
  readonly time: Time;
  readonly says?: (write: Written) => BridgeEvent;
  readonly retells?: (event: BridgeEvent) => BridgeEvent | undefined;
  readonly finds?: (posted: Posted) => Posted;
  readonly fits: (place: Place) => boolean;
  readonly allowed?: (place: Place) => string | undefined;
}

interface Freedom {
  readonly name: string;
  readonly candidate: Candidate;
}

const longest = Duration.seconds(20);

const live = (change: Change): BridgeEvent => ({ _tag: "Batch", source: "live", changes: [change] });

const moments = ["before the write", "during the write", "after the write", "a second after the write", "during the lookup", "after the lookup"] as const;

const isLookup = (time: Time) => time === "during the lookup" || time === "after the lookup";

const withAFile = ["upload-in-three-chunks", "upload-of-two-files", "upload-whose-second-reading-stops", "upload-again-after-its-answer", "upload-after-another-one", "upload-during-another-one"];

const withoutAMessage = ["upload-that-stops", "upload-that-stops-at-its-end", "upload-whose-second-file-stops", "upload-with-the-status-502", "end-during-an-upload", "refused-session-and-post", "refused-session-and-upload"];

const withAForeignMessage = ["confirmation-after-connect", "download-from-the-middle", "refused-session-and-message"];

const withMineFirst = ["upload-after-another-one", "upload-during-another-one", "lookup-of-equal-texts", "lookup-of-an-expiring-post", "refused-session-and-post", "refused-session-and-upload"];

const withAFileAndNoLink = ["upload-without-a-time", "upload-that-stops", "upload-that-stops-at-its-end", "upload-whose-second-file-stops", "upload-with-a-lost-answer", "upload-with-the-status-502", "upload-with-a-cut-connection", "end-during-an-upload", "end-during-a-message"];

const placesOf = (sample: Sample): ReadonlyArray<Place> => {
  const cases = generalCases(sample);
  const ofCase = (id: string, operation: Operation, isTold = true): Place => {
    const found = cases.find((held) => held.id === id);
    if (found === undefined) throw new Error(`no general case has the name ${id}`);
    return { name: `case ${id}`, operation, isTold, isTaken: true, isLookedUp: false, isForeign: false, first: operation === "post" ? sample.later.id : sample.mine.id, play: (candidate) => Effect.map(runCase(candidate, found, "linked", longest, false, sample), ({ problems }) => problems) };
  };
  const ofProbe = (name: string, isTold: boolean, { isLookedUp = false, isForeign = false, operation = "post" }: Partial<Pick<Place, "isLookedUp" | "isForeign" | "operation">> = {}): Place => {
    const probes = [...fileProbes, ...lookupProbes, ...endProbes, ...sessionProbes, ...connectProbes].filter((held) => held.name === name);
    if (probes.length !== 1) throw new Error(`no probe has the name ${name}`);
    return { name: `probe ${name}`, operation, isTold, isTaken: !withoutAMessage.includes(name), isLookedUp, isForeign, first: operation === "post" && !withMineFirst.includes(name) ? sample.later.id : sample.mine.id, play: (candidate) => Effect.map(probeReport(candidate, "linked", { longest, sample }, probes), ({ lines }) => lines.filter((line) => line.startsWith("FAIL"))) };
  };
  const ofTrial = (operation: Operation, ending: string): Place => ({ name: `probe ${operation}-${ending}`, operation, isTold: ending === "accepted" || ending === "for-self", isTaken: ending !== "refused" && ending !== "unavailable", isLookedUp: false, isForeign: false, first: operation === "post" ? sample.later.id : sample.mine.id, play: (candidate) => operationProblems(candidate, "linked", { longest, sample, only: `${operation}-${ending}` }) });
  return [
    ofCase("message-linked-by-its-id", "post"),
    ofCase("own-post-that-expires", "post"),
    ofCase("own-post-without-a-time", "post", false),
    ofCase("own-edit", "edit"),
    ofCase("own-edit-without-a-time", "edit"),
    ...withAFile.map((name) => ofProbe(name, true)),
    ...withAFileAndNoLink.map((name) => ofProbe(name, false)),
    ...lookupProbes.map(({ name }) => ofProbe(name, name === "lookup-of-an-accepted-post" || name === "lookup-of-an-unknown-id", { isLookedUp: !["lookup-of-an-unknown-id", "lookup-that-fails", "lookup-without-a-time"].includes(name) })),
    ...(["post", "upload", "edit", "deletion"] as const).map((name) => ofProbe(`refused-session-and-${name}`, true, { operation: name === "edit" ? "edit" : name === "deletion" ? "delete" : "post" })),
    ...withAForeignMessage.map((name) => ofProbe(name, false, { isForeign: true })),
    ...(["post", "edit", "delete"] as const).flatMap((operation) => ["accepted", "refused", "lost", "unavailable", "cut"].map((ending) => ofTrial(operation, ending))),
    ofTrial("delete", "for-self"),
  ];
};

const isToldBy = (event: BridgeEvent, operation: Operation) => {
  if (event._tag === "PostLinked") return operation === "post";
  const kind = { post: "MessageCreated", edit: "MessageEdited", delete: "MessageDeleted" }[operation];
  return event._tag === "Batch" && event.changes.some((change) => change._tag === kind && "authorId" in change);
};

type Kind = "person" | "thread" | "message";

const names = { person: "person", thread: "chat", message: "message" } as const;

const threadUnder = (kind: Kind, id: string, held: ThreadAddress): ThreadAddress => (kind === "thread" ? { ...held, id: ThreadId.make(id) } : held);

const postedUnder = (kind: Kind, id: string) => (posted: Posted): Posted => ({ ...posted, thread: threadUnder(kind, id, posted.thread), ...(kind === "message" ? { id: MessageId.make(id) } : {}), ...(kind === "person" ? { authorId: PersonId.make(id) } : {}) });

const underThe = (kind: Kind, id: string) => (event: BridgeEvent): BridgeEvent => {
  if (event._tag === "PostLinked") return { ...event, posted: postedUnder(kind, id)(event.posted) };
  if (event._tag !== "Batch") return event;
  return {
    ...event,
    changes: event.changes.map((change) =>
      change._tag === "MessageEdited" || change._tag === "MessageDeleted"
        ? { ...change, ...(change.thread === undefined ? {} : { thread: threadUnder(kind, id, change.thread) }), ...(kind === "message" ? { messageId: MessageId.make(id) } : {}), ...(kind === "person" ? { authorId: PersonId.make(id) } : {}) }
        : change,
    ),
  };
};

const everywhere = ({ isForeign }: Place) => !isForeign;

const at = (time: Time) => (place: Place) => everywhere(place) && (!isLookup(time) || place.isLookedUp);

const wherever = ({ isTold, isLookedUp }: Place) => isTold || isLookedUp;

const nothing = () => undefined;

const aliasOf = (kind: Kind, from: string, to: string) => ({ _tag: "AliasFound", alias: { kind, from, to, evidence: "event" } }) as BridgeEvent;

const joinsOf = ({ self, person, other, chat, one, two, mine, later, isGroup }: Sample): ReadonlyArray<Mixup> => {
  const pairs: ReadonlyArray<{ readonly kind: Kind; readonly name: string; readonly from: string; readonly to?: string; readonly isOwn: boolean }> = [
    { kind: "person", name: "the own person with a foreign one", from: other, to: self, isOwn: true },
    { kind: "person", name: "two foreign people", from: person, to: other, isOwn: false },
    { kind: "thread", name: "the chat of the write with a foreign one", from: other, to: chat, isOwn: true },
    { kind: "thread", name: "two foreign chats", from: other, to: self, isOwn: false },
    { kind: "thread", name: "the chats of two people", from: person, to: other, isOwn: false },
    { kind: "thread", name: "the own chat with that of a person", from: person, to: self, isOwn: false },
    ...(isGroup === true ? [{ kind: "thread", name: "the group of the write with the chat of a person", from: person, to: chat, isOwn: true } as const] : []),
    { kind: "message", name: "the message of the write with a foreign one", from: one.id, isOwn: true },
    { kind: "message", name: "two own messages", from: mine.id, to: later.id, isOwn: false },
    { kind: "message", name: "two foreign messages", from: one.id, to: two.id, isOwn: false },
  ];
  return pairs.flatMap(({ kind, name, from, to, isOwn }) => {
    const says = ({ message }: Written) => aliasOf(kind, from, to ?? message);
    return [
      ...moments.flatMap((time): ReadonlyArray<Mixup> => [
        { name: `joins ${name}`, time, says, fits: at(time) },
        ...(isOwn && !isLookup(time) ? [{ name: `joins ${name} and tells the write there`, time, says, retells: underThe(kind, from), finds: postedUnder(kind, from), fits: wherever }] : []),
      ]),
      { name: `joins ${name}`, time: "in place of the right event" as const, says, retells: nothing, fits: ({ isTold }: Place) => isTold },
      ...(isOwn ? [{ name: `tells the write under a foreign ${names[kind]}`, time: "in place of the right event" as const, retells: underThe(kind, from), finds: postedUnder(kind, from), fits: wherever }] : []),
    ];
  });
};

const authorsOf = ({ self, other }: Sample) => ({ "by the own person": self, "by somebody else": other, "without an author": undefined }) as const;

const subjects = { "a foreign message": undefined, "a message that nobody has": "local-9", "the message of the write": "its own" } as const;

const idOf = (subject: keyof typeof subjects, { one }: Sample, { message }: Written) => MessageId.make(subject === "the message of the write" ? message : (subjects[subject] ?? one.id));

const chatsOf = ({ other }: Sample): Readonly<Record<string, Partial<ThreadAddress>>> => ({ "in its chat": {}, "in a foreign chat": { id: ThreadId.make(other) }, "under another account": { account: "account-2" }, "on another platform": { platform: "another" } });

const twice = "The service took this write, so the event is right, and it may come twice.";

const spread = (name: string, says: (write: Written) => BridgeEvent, allowed: (place: Place, isBeside: boolean, time: Time) => string | undefined = nothing): ReadonlyArray<Mixup> => [
  ...moments.map((time): Mixup => ({ name, time, says, fits: at(time), allowed: (place) => (time === "before the write" ? undefined : allowed(place, true, time)) })),
  { name, time: "in place of the right event", says, retells: nothing, fits: ({ isTold }) => isTold, allowed: (place) => allowed(place, false, "in place of the right event") },
];

const talesOf = (sample: Sample): ReadonlyArray<Mixup> => {
  const { self, other, one } = sample;
  const tales = ["a link of this write", "a link of an unknown write", "a message", "an edit", "a deletion", "a reaction"] as const;
  const kinds = { "an edit": "edit", "a deletion": "delete" } as const;
  return tales.flatMap((tale) =>
    (["a foreign message", "a message that nobody has", "the message of the write"] as const).flatMap((subject) =>
      Object.entries(authorsOf(sample)).flatMap(([by, author]) =>
        Object.entries(chatsOf(sample)).flatMap(([where, chat]) => {
          const isHere = where === "in its chat";
          if (!isHere && where !== "in a foreign chat" && author !== self) return [];
          const says = (write: Written): BridgeEvent => {
            const id = idOf(subject, sample, write);
            const timestamp = DateTime.makeUnsafe(subject === "the message of the write" ? write.at : one.at);
            const thread = { ...write.thread, ...chat };
            const authorId = author === undefined ? null : PersonId.make(author);
            const named = authorId === null ? {} : { authorId };
            if (tale === "a link of this write" || tale === "a link of an unknown write") return { _tag: "PostLinked", request: (tale === "a link of this write" ? write.request : `${write.request}-0`) as WriteRequestId, posted: { id, thread, timestamp, contentState: "normal", authorId } };
            if (tale === "an edit") return live({ _tag: "MessageEdited", thread, messageId: id, content: { text: "An invented tale", mentions: [] }, ...named });
            if (tale === "a deletion") return live({ _tag: "MessageDeleted", thread, messageId: id, ...named });
            if (tale === "a reaction") return live({ _tag: "ReactionAdded", thread, messageId: id, emoji: "+1", userId: authorId });
            return live({ _tag: "MessageCreated", message: authorId === null ? { id, thread, timestamp, contentState: "withheld" } : { id, thread, timestamp, contentState: "normal", author: { id: authorId, isSelf: author === self }, text: "An invented tale", mentions: [], attachments: [] } });
          };
          const isItself = subject === "the message of the write" && author !== other && isHere;
          const allowed = ({ operation, isTaken, name: place }: Place, isBeside: boolean) => {
            if (isItself && !isBeside && tale === "a link of this write" && author === self && place === "case message-linked-by-its-id") return "This is the right event itself.";
            if (!isItself || !isTaken || place.startsWith("case ")) return undefined;
            if (tale === "an edit" || tale === "a deletion") return kinds[tale] === operation ? twice : undefined;
            const isOfAPost = operation === "post" && place !== "probe lookup-of-an-expiring-post";
            if (tale === "a message") return isOfAPost && (isBeside || author === self) ? "The service took this write, so the message may come. Its text is compared in the cases." : undefined;
            return tale === "a link of this write" && author === self && isOfAPost && !place.endsWith("without-a-time") ? twice : undefined;
          };
          return spread(`tells ${tale} for ${subject}, ${by}, ${where}`, says, allowed);
        }),
      ),
    ),
  );
};

const statesOf = (sample: Sample): ReadonlyArray<Mixup> => {
  const named = [
    ...(["a foreign message", "a message that nobody has", "the message of the write"] as const).flatMap((subject) => ([true, false] as const).map((hasRequest) => ({ name: `${subject}, ${hasRequest ? "with" : "without"} the write,`, subject, hasRequest, isOwn: subject === "the message of the write" }))),
    { name: "the write alone", subject: undefined, hasRequest: true, isOwn: true },
  ];
  return (["accepted", "refused", "delivered", "read"] as const).flatMap((state) =>
    named.flatMap(({ name, subject, hasRequest, isOwn }) =>
      Object.entries(chatsOf(sample)).flatMap(([where, chat]) =>
        spread(
          `tells that ${name} is ${state}, ${where}`,
          (write) => ({ _tag: "PostUpdated", update: { thread: { ...write.thread, ...chat }, state, ...(subject === undefined ? {} : { messageId: idOf(subject, sample, write) }), ...(hasRequest ? { request: write.request as WriteRequestId } : {}) } }),
          ({ operation, isTaken, name: place }, isBeside, time) => {
            if (!isBeside || !isOwn || where !== "in its chat" || operation !== "post") return undefined;
            if (state === "refused" && hasRequest && !isTaken) return (place.startsWith("probe refused-session") ? time === "a second after the write" : subject === undefined) ? "The service did not take this write, so its state is right." : undefined;
            return state === "accepted" && isTaken && (hasRequest || !place.startsWith("case ")) ? "The service took this write, so its state is right." : undefined;
          },
        ),
      ),
    ),
  );
};

const chatTalesOf = (sample: Sample): ReadonlyArray<Mixup> => [
  ...(["ThreadCleared", "ThreadDeleted"] as const).flatMap((_tag) =>
    Object.entries(chatsOf(sample)).flatMap(([where, chat]) => spread(`tells ${_tag} ${where}`, ({ thread, at: lastMessageAt }) => live({ _tag, thread: { ...thread, ...chat }, lastMessageAt: DateTime.makeUnsafe(lastMessageAt) }))),
  ),
  ...spread("names somebody else as the own person", () => ({ _tag: "Batch", source: "repair", changes: [{ _tag: "PersonUpdated", person: { id: PersonId.make(sample.other), isSelf: true } }] })),
  ...spread("names the own person as somebody else", () => ({ _tag: "Batch", source: "repair", changes: [{ _tag: "PersonUpdated", person: { id: PersonId.make(sample.self), isSelf: false } }] })),
];

const foreignOnesOf = ({ self, other }: Sample): ReadonlyArray<Mixup> => {
  const retold = (name: string, parts: (message: Extract<Message, { readonly contentState: "normal" }>) => Partial<Extract<Message, { readonly contentState: "normal" }>>): Mixup => ({
    name: `tells the message of somebody else ${name}`,
    time: "in place of the right event",
    fits: ({ isForeign }) => isForeign,
    retells: (event) => (event._tag === "Batch" ? { ...event, changes: event.changes.map((change) => (change._tag === "MessageCreated" && change.message.contentState === "normal" ? { ...change, message: { ...change.message, ...parts(change.message) } } : change)) } : event),
  });
  return [
    retold("as an own one", () => ({ author: { id: PersonId.make(self), isSelf: true } })),
    retold("as an own one under its author", ({ author }) => ({ author: { ...author, isSelf: true } })),
    retold("by another person", () => ({ author: { id: PersonId.make(other), isSelf: false } })),
    retold("in a foreign chat", ({ thread }) => ({ thread: { ...thread, id: ThreadId.make(other) } })),
    retold("under another account", ({ thread }) => ({ thread: { ...thread, account: "account-2" } })),
    retold("under the id of another one", () => ({ id: MessageId.make("local-9") })),
  ];
};

const allowedAs = ({ time, retells, allowed }: Mixup, place: Place): string | undefined =>
  (place.name.startsWith("probe end-") && (time === "after the write" || time === "a second after the write")) || (place.name === "probe lookup-in-the-next-connection" && time === "a second after the write" && retells === undefined)
    ? "The connection has ended by then, so the bridge tells nothing."
    : allowed?.(place);

const mixupsOf = (sample: Sample): ReadonlyArray<Mixup> => [...joinsOf(sample), ...talesOf(sample), ...statesOf(sample), ...chatTalesOf(sample), ...foreignOnesOf(sample)];

const withConnection = (change: (connection: Connection, tell: (event: BridgeEvent) => Effect.Effect<void>, next: () => Extract<Happening, { readonly _tag: "NextWrite" }> | undefined) => Partial<Connection>): Candidate => {
  const told = new WeakMap<object, Extract<Happening, { readonly _tag: "NextWrite" }>>();
  const key = { now: {} };
  return {
    ...defaultCandidate,
    stage: (given) =>
      Effect.map(defaultCandidate.stage(given), (stage) => {
        const own = (key.now = {});
        return { ...stage, play: (happening) => Effect.andThen(Effect.sync(() => { if (happening._tag === "NextWrite") told.set(own, happening); }), stage.play(happening)) };
      }),
    bridge: {
      ...chatBridge,
      connect: (host, checkpoints) =>
        Effect.gen(function* () {
          const own = key.now;
          const connection = yield* chatBridge.connect(host, checkpoints);
          const more = yield* Queue.unbounded<BridgeEvent>();
          const changed = { ...connection, ...change(connection, (event) => Effect.asVoid(Queue.offer(more, event)), () => told.get(own)) };
          return { ...changed, events: Stream.merge(changed.events, Stream.fromQueue(more)) };
        }),
    },
  };
};

type Asked = { readonly id: WriteRequestId; readonly thread: ThreadAddress; readonly messageId?: MessageId };

const around = (connection: Connection, operations: ReadonlyArray<Operation>, wrap: (asking: Effect.Effect<WriteOutcome>, request: Asked, operation: Operation) => Effect.Effect<WriteOutcome>): Partial<Connection> =>
  Object.fromEntries(
    operations.flatMap((operation) => {
      const ask = connection[operation] as ((request: Asked) => Effect.Effect<WriteOutcome>) | undefined;
      return ask === undefined ? [] : [[operation, (request: Asked) => wrap(ask(request), request, operation)]];
    }),
  );

const while20 = Effect.sleep(Duration.millis(20));

const later = Duration.seconds(1);

const mixedUp = ({ says, retells, finds, time }: Mixup, { operation, first, isForeign }: Place, sample: Sample): Candidate =>
  withConnection((connection, tell, next) => {
    const timeOf = (id: string) => (id === sample.mine.id ? sample.mine.at : sample.later.at);
    let last: Written = { request: "write-1", thread: { platform: "invented", account: "account-1", id: ThreadId.make(sample.chat) }, message: first, at: timeOf(first) };
    const at = (moment: Time) => (says !== undefined && (time === moment || (time === "in place of the right event" && moment === "during the write")) ? Effect.andThen(Effect.suspend(() => tell(says(last))), while20) : Effect.void);
    const begun = ({ id: request, thread, messageId }: Asked) =>
      Effect.sync(() => {
        const message = messageId ?? next()?.id ?? last.message;
        last = { request, thread, message, at: timeOf(message) };
      });
    const { findPost } = connection;
    return {
      events: Stream.flatMap(connection.events, (event) => {
        const told = retells !== undefined && (isForeign || isToldBy(event, operation)) ? retells(event) : event;
        const isEarly = says !== undefined && time === "before the write" && event._tag === "Health" && event.state === "ready";
        return Stream.fromIterable([...(told === undefined ? [] : [told]), ...(isEarly ? [says(last)] : [])]);
      }),
      ...around(connection, [operation], (asking, request) =>
        Effect.andThen(
          begun(request),
          Effect.andThen(
            at("during the write"),
            Effect.tap(asking, () => Effect.andThen(at("after the write"), time === "a second after the write" ? Effect.forkDetach(Effect.andThen(Effect.sleep(later), at(time))) : Effect.void)),
          ),
        ),
      ),
      ...(findPost === undefined || (finds === undefined && !isLookup(time))
        ? {}
        : { findPost: (id: WriteRequestId) => Effect.andThen(at("during the lookup"), Effect.tap(Effect.map(findPost(id), (found) => (found === null || finds === undefined ? found : finds(found))), () => Effect.forkDetach(Effect.andThen(Effect.sleep(Duration.millis(200)), at("after the lookup"))))) }),
    };
  });

const writes = ["post", "edit", "delete"] as const;

const messageOf = ({ posted: { id, thread, timestamp, contentState, expiresAt } }: Extract<BridgeEvent, { readonly _tag: "PostLinked" }>, { content: { text } }: PostRequest, self: string): BridgeEvent =>
  live({ _tag: "MessageCreated", message: { id, thread, timestamp, contentState, ...(expiresAt === undefined ? {} : { expiresAt }), author: { id: PersonId.make(self), isSelf: true }, text, mentions: [], attachments: [] } as never });

const linked = (change: (link: Extract<BridgeEvent, { readonly _tag: "PostLinked" }>, request: PostRequest) => ReadonlyArray<BridgeEvent>): Candidate =>
  withConnection((connection) => {
    const sent = new Map<string, PostRequest>();
    const { post } = connection;
    return {
      events: Stream.flatMap(connection.events, (event) => {
        const request = event._tag === "PostLinked" ? sent.get(event.request) : undefined;
        return Stream.fromIterable(event._tag === "PostLinked" && request !== undefined ? change(event, request) : [event]);
      }),
      ...(post === undefined ? {} : { post: (request: PostRequest) => Effect.andThen(Effect.sync(() => sent.set(request.id, request)), post(request)) }),
    };
  });

const inTurn = () =>
  withConnection((connection) => {
    const turn = Semaphore.makeUnsafe(1);
    return around(connection, writes, (asking) => Semaphore.withPermit(turn, asking));
  });

const secondInTurn = ({ self, later }: Sample, change: (link: BridgeEvent) => BridgeEvent) =>
  withConnection((connection, tell) => {
    const turn = Semaphore.makeUnsafe(1);
    const link = ({ id, thread }: Asked): BridgeEvent => ({ _tag: "PostLinked", request: id, posted: { id: MessageId.make("local-7"), thread, timestamp: DateTime.makeUnsafe(later.at), contentState: "normal", authorId: PersonId.make(self) } });
    return around(connection, ["post"], (asking, request) => Semaphore.withPermit(turn, Effect.tap(asking, () => (request.id === "write-2" ? tell(change(link(request))) : Effect.void))));
  });

const namedFirst = (isInTurn: boolean) =>
  withConnection((connection, _, next) => {
    const named = new Map<string, { readonly id?: string; readonly at?: string }>();
    const turn = Semaphore.makeUnsafe(1);
    return {
      events: Stream.map(connection.events, (event) => {
        const { id, at } = (event._tag === "PostLinked" ? named.get(event.request) : undefined) ?? {};
        return event._tag !== "PostLinked" || id === undefined || at === undefined ? event : { ...event, posted: { ...event.posted, id: MessageId.make(id), timestamp: DateTime.makeUnsafe(at) } };
      }),
      ...around(connection, ["post"], (asking, { id }) => {
        const naming = Effect.sync(() => void (named.has(id) || named.set(id, next() ?? {})));
        return isInTurn ? Semaphore.withPermit(turn, Effect.andThen(naming, asking)) : Effect.andThen(naming, asking);
      }),
    };
  });

const toldLater = () =>
  withConnection((connection, tell) => {
    let held: ReadonlyArray<BridgeEvent> = [];
    return {
      events: Stream.filter(connection.events, (event) => {
        const isOwn = writes.some((operation) => isToldBy(event, operation));
        if (isOwn) held = [...held, event];
        return !isOwn;
      }),
      ...around(connection, writes, (asking) => Effect.tap(asking, () => Effect.forkDetach(Effect.andThen(Effect.sleep(Duration.millis(200)), Effect.suspend(() => { const all = held; held = []; return Effect.forEach(all, tell); }))))),
    };
  });

const toldAfterAnUnknownEnd = (sample: Sample) =>
  withConnection((connection, tell, next) =>
    around(connection, writes, (asking, { id, thread, messageId = MessageId.make(sample.mine.id) }, operation) =>
      Effect.tap(asking, ({ _tag }) => {
        const taken = next();
        if (_tag !== "Unknown" || taken === undefined || !isTaking(taken.ends)) return Effect.void;
        const authorId = PersonId.make(sample.self);
        if (operation === "edit") return tell(live({ _tag: "MessageEdited", thread, messageId, authorId, content: { text: "An invented text", mentions: [] } }));
        if (operation === "delete") return tell(live({ _tag: "MessageDeleted", thread, messageId, authorId }));
        return taken.id === undefined || taken.at === undefined ? Effect.void : tell({ _tag: "PostLinked", request: id, posted: { id: MessageId.make(taken.id), thread, timestamp: DateTime.makeUnsafe(taken.at), authorId, contentState: taken.hides === undefined ? "normal" : "expiring", ...(taken.until === undefined ? {} : { expiresAt: DateTime.makeUnsafe(taken.until) }) } });
      }),
    ),
  );

const secondIds = (order: "before" | "after", self: string) =>
  linked((link) => {
    const { id, thread } = link.posted;
    const aliases = [aliasOf("message", `second-${id}`, id), aliasOf("thread", `second-${thread.id}`, thread.id), aliasOf("person", `second-${self}`, self)];
    const told = { ...link, posted: { ...link.posted, id: MessageId.make(`second-${id}`), thread: { ...thread, id: ThreadId.make(`second-${thread.id}`) }, authorId: PersonId.make(`second-${self}`) } };
    return order === "before" ? [...aliases, told] : [link, ...aliases];
  });

const lookedUpUnderSecondIds = (self: string) =>
  withConnection((connection, tell, next) => {
    const { findPost } = connection;
    const second = (id: string) => `second-${id}`;
    return {
      ...around(connection, ["post"], (asking, { thread }) =>
        Effect.andThen(Effect.forEach([aliasOf("thread", second(thread.id), thread.id), aliasOf("person", second(self), self), ...[next()?.id].flatMap((id) => (id === undefined ? [] : [aliasOf("message", second(id), id)]))], tell), Effect.andThen(while20, asking)),
      ),
      ...(findPost === undefined ? {} : { findPost: (id: WriteRequestId) => Effect.map(findPost(id), (found) => (found === null ? null : { ...found, id: MessageId.make(second(found.id)), thread: { ...found.thread, id: ThreadId.make(second(found.thread.id)) }, authorId: PersonId.make(second(self)) })) }),
    };
  });

const acceptedAfterItsLink = () => linked((link) => [link, { _tag: "PostUpdated", update: { thread: link.posted.thread, request: link.request, messageId: link.posted.id, state: "accepted" } }]);

const withoutAuthors = () =>
  withConnection((connection) => ({
    events: Stream.map(connection.events, (event): BridgeEvent => {
      if (event._tag !== "Batch" || !(isToldBy(event, "edit") || isToldBy(event, "delete"))) return event;
      return { ...event, changes: event.changes.map((change) => { const { authorId: _, ...kept } = change as Change & { readonly authorId?: unknown }; return kept as Change; }) };
    }),
  }));

const freedomsOf = (sample: Sample): ReadonlyArray<Freedom> => [
  { name: "sends its files side by side, and tells before the answer", candidate: defaultCandidate },
  { name: "sends one post after another", candidate: inTurn() },
  { name: "knows the id before the upload", candidate: namedFirst(false) },
  { name: "knows the id before the upload, and sends one post after another", candidate: namedFirst(true) },
  { name: "tells after the answer", candidate: toldLater() },
  { name: "tells the message itself in place of the link", candidate: linked((link, request) => [messageOf(link, request, sample.self)]) },
  { name: "tells the link and then the message", candidate: linked((link, request) => [link, messageOf(link, request, sample.self)]) },
  { name: "tells the message and then the link", candidate: linked((link, request) => [messageOf(link, request, sample.self), link]) },
  { name: "joins second ids before the link, and tells the post under them", candidate: secondIds("before", sample.self) },
  { name: "joins second ids after the link", candidate: secondIds("after", sample.self) },
  { name: "answers a lookup under second ids", candidate: lookedUpUnderSecondIds(sample.self) },
  { name: "tells the accepted state after the link", candidate: acceptedAfterItsLink() },
  { name: "names no author of an edit or a deletion", candidate: withoutAuthors() },
  { name: "tells a taken write after a lost answer or a cut connection", candidate: toldAfterAnUnknownEnd(sample) },
];

export interface Cell {
  readonly place: string;
  readonly time: string;
  readonly bridge: string;
  readonly allowed?: string;
  readonly problems: Effect.Effect<ReadonlyArray<string>>;
}

const secondCells = (sample: Sample, time: string, candidates: Readonly<Record<string, Candidate>>, allowed: { readonly allowed?: string } = {}): ReadonlyArray<Cell> =>
  placesOf(sample)
    .filter(({ name }) => name === "probe upload-during-another-one")
    .flatMap((place) => Object.entries(candidates).map(([name, candidate]) => ({ place: place.name, time, bridge: `sends one post after another, and tells the second ${name}`, ...allowed, problems: Effect.suspend(() => place.play(candidate)) })));

export const wrongCells = (sample: Sample): ReadonlyArray<Cell> => [
  ...secondCells(sample, "in place of the right event", {
    "under a foreign message": secondInTurn(sample, underThe("message", sample.one.id)),
    "under a foreign chat": secondInTurn(sample, underThe("thread", sample.other)),
    "under a foreign person": secondInTurn(sample, underThe("person", sample.other)),
  }),
  ...placesOf(sample).flatMap((place) =>
    mixupsOf(sample).flatMap((mixup): ReadonlyArray<Cell> => {
      const allowed = allowedAs(mixup, place);
      const cell = { place: place.name, time: mixup.time, bridge: mixup.name, ...(allowed === undefined ? {} : { allowed }), problems: Effect.suspend(() => place.play(mixedUp(mixup, place, sample))) };
      return mixup.fits(place) ? [cell] : [];
    }),
  ),
];

const open = { allowed: "The contract leaves this to the bridge." };

export const rightCells = (sample: Sample): ReadonlyArray<Cell> => [
  ...secondCells(sample, "always", { "under an id of its own": secondInTurn(sample, (link) => link), "under the name that the service gives twice": secondInTurn(sample, underThe("message", sample.mine.id)) }, open),
  ...freedomsOf(sample).flatMap(({ name, candidate }) => placesOf(sample).map((place): Cell => ({ place: place.name, time: "always", bridge: name, ...open, problems: Effect.suspend(() => place.play(candidate)) }))),
];

const atOnce = 200;

export const judgedCells = (cells: ReadonlyArray<Cell>) =>
  Effect.forEach(cells, ({ problems, ...cell }) => Effect.map(problems, (found) => ({ ...cell, isRight: (found.length === 0) === (cell.allowed !== undefined), found })), { concurrency: atOnce });

if (import.meta.main) {
  const [platform = "LINE", part = "1", parts = "1"] = process.argv.slice(2);
  const sample = sampleOf(readSuites(casesFolder).filter((suite) => suite.platform === platform));
  const cells = [...wrongCells(sample), ...rightCells(sample)].filter((_, index) => index % Number(parts) === Number(part) - 1);
  const judged = await Effect.runPromise(judgedCells(cells));
  for (const { place, time, bridge, allowed, isRight, found } of judged) console.log([isRight ? "ok" : "WRONG", found.length === 0 ? "green" : "red", place, time, bridge, allowed ?? found[0]?.replaceAll(/\s+/g, " ").slice(0, 300) ?? ""].join("\t"));
  process.exitCode = judged.every(({ isRight }) => isRight) ? 0 : 1;
}
