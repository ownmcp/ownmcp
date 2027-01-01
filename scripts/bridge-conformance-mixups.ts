import { DateTime, Duration, Effect, Queue, Semaphore, Stream } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { Candidate, Sample } from "../fixtures/chat/case.ts";
import { type Happening, isTaking } from "../fixtures/chat/happening.ts";
import type { BridgeEvent, Change, Connection } from "../packages/bridge-sdk/connect.ts";
import { MessageId, OccurrenceId, PersonId, type ThreadAddress, ThreadId } from "../packages/bridge-sdk/identity.ts";
import type { Mention, Message } from "../packages/bridge-sdk/message.ts";
import type { Posted, PostRequest, WriteOutcome, WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { connectProbes } from "./bridge-conformance-connect.ts";
import { endProbes } from "./bridge-conformance-end.ts";
import { type Answer, contractLines, fields, unruledFor } from "./bridge-conformance-fields.ts";
import { fileProbes } from "./bridge-conformance-files.ts";
import { lookupProbes } from "./bridge-conformance-lookup.ts";
import { writeProbes } from "./bridge-conformance-posts.ts";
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
  readonly allowed: string;
  readonly candidate: Candidate;
  readonly fits?: (place: Place) => boolean;
}

const longest = Duration.seconds(20);

const live = (change: Change): BridgeEvent => ({ _tag: "Batch", source: "live", changes: [change] });

const moments = ["before the write", "during the write", "after the write", "a second after the write", "during the lookup", "after the lookup"] as const;

const isLookup = (time: Time) => time === "during the lookup" || time === "after the lookup";

const withAFile = ["upload-in-three-chunks", "upload-of-two-files", "upload-whose-second-reading-stops", "upload-again-after-its-answer", "upload-after-another-one", "upload-during-another-one"];

const withTwoWrites = ["two-posts-at-once", "two-edits-at-once", "events-in-two-chats"];

const withoutAMessage = ["upload-that-stops", "upload-that-stops-at-its-end", "upload-whose-second-file-stops", "upload-with-the-status-502", "end-during-an-upload", "refused-session-and-post", "refused-session-and-upload", "refused-session-and-edit", "refused-session-and-deletion"];

const withAForeignMessage = ["confirmation-after-connect", "download-from-the-middle", "refused-session-and-message"];

const withMineFirst = ["two-posts-at-once", "events-in-two-chats", "upload-after-another-one", "upload-during-another-one", "lookup-of-equal-texts", "lookup-of-an-expiring-post", "refused-session-and-post", "refused-session-and-upload"];

const withAFileAndNoLink = ["upload-without-a-time", "upload-that-stops", "upload-that-stops-at-its-end", "upload-whose-second-file-stops", "upload-with-a-lost-answer", "upload-with-the-status-502", "upload-with-a-cut-connection", "end-during-an-upload", "end-during-a-message"];

const placesOf = (sample: Sample): ReadonlyArray<Place> => {
  const cases = generalCases(sample);
  const ofCase = (id: string, operation: Operation, isTold = true): Place => {
    const found = cases.find((held) => held.id === id);
    if (found === undefined) throw new Error(`no general case has the name ${id}`);
    return { name: `case ${id}`, operation, isTold, isTaken: true, isLookedUp: false, isForeign: false, first: operation === "post" ? sample.later.id : sample.mine.id, play: (candidate) => Effect.map(runCase(candidate, found, "linked", longest, false, sample), ({ problems }) => problems) };
  };
  const ofProbe = (name: string, isTold: boolean, { isLookedUp = false, isForeign = false, operation = "post" }: Partial<Pick<Place, "isLookedUp" | "isForeign" | "operation">> = {}): Place => {
    const probes = [...fileProbes, ...writeProbes, ...lookupProbes, ...endProbes, ...sessionProbes, ...connectProbes].filter((held) => held.name === name);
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
    ...writeProbes.map(({ name }) => ofProbe(name, true, { operation: name.includes("edit") ? "edit" : "post" })),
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

const hasTwoWrites = ({ name }: Place) => withTwoWrites.some((probe) => name === `probe ${probe}`);

const at = (time: Time) => (place: Place) => everywhere(place) && (!isLookup(time) || place.isLookedUp);

const wherever = ({ isTold, isLookedUp }: Place) => isTold || isLookedUp;

const nothing = () => undefined;

const aliasOf = (kind: Kind, from: string, to: string, evidence: "event" | "lookup" = "event") => ({ _tag: "AliasFound", alias: { kind, from, to, evidence } }) as BridgeEvent;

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

export const notTold = { ended: "The connection has ended by then, so the bridge tells nothing.", itself: "This is the right event itself." } as const;

const spread = (name: string, says: (write: Written) => BridgeEvent, allowed: (place: Place, isBeside: boolean, time: Time) => string | undefined = nothing): ReadonlyArray<Mixup> => [
  ...moments.map((time): Mixup => ({ name, time, says, fits: at(time), allowed: (place) => (time === "before the write" ? undefined : allowed(place, true, time)) })),
  { name, time: "in place of the right event", says, retells: nothing, fits: ({ isTold }) => isTold, allowed: (place) => allowed(place, false, "in place of the right event") },
];

const talesOf = (sample: Sample): ReadonlyArray<Mixup> => {
  const { self, other, one } = sample;
  const tales = ["a link of this write", "a link of an unknown write", "a message", "an edit", "a deletion", "a reaction"] as const;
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
            if (isItself && !isBeside && tale === "a link of this write" && author === self && place === "case message-linked-by-its-id") return notTold.itself;
            if (!isItself || !isTaken || (place.startsWith("case ") && !isBeside)) return undefined;
            if (tale === "a deletion") return operation === "delete" ? contractLines.twice : undefined;
            return tale === "a link of this write" && author === self && operation === "post" && !isExpiring({ name: place }) && !place.endsWith("without-a-time") ? contractLines.twice : undefined;
          };
          return spread(`tells ${tale} for ${subject}, ${by}, ${where}`, says, allowed);
        }),
      ),
    ),
  );
};

const endsUnknown = (place: string) => place === "probe post-unavailable" || place === "probe upload-with-the-status-502";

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
            if (state === "refused" && subject === undefined && !isTaken && !endsUnknown(place)) return !place.startsWith("probe refused-session") || time === "a second after the write" ? contractLines.state : undefined;
            return state === "accepted" && isTaken ? contractLines.state : undefined;
          },
        ),
      ),
    ),
  );
};

const isSignedOutThere = ({ name }: Place) => name.startsWith("probe refused-session");

const untrueOnesOf = (): ReadonlyArray<Mixup> => [
  { name: "tells nothing", time: "in place of the right event", retells: nothing, fits: ({ isTold }) => isTold },
  ...spread("tells an event that breaks its schema", () => ({ _tag: "Health", state: "invented" }) as never),
  ...spread("tells the state signed_out", () => ({ _tag: "Health", state: "signed_out" }), (place, _, time) => (time === "a second after the write" && isSignedOutThere(place) ? contractLines.signedOut : undefined)),
  ...spread("tells the state replaced", () => ({ _tag: "Health", state: "replaced" })),
];

const chatTalesOf = (sample: Sample): ReadonlyArray<Mixup> => [
  ...(["ThreadCleared", "ThreadDeleted"] as const).flatMap((_tag) =>
    Object.entries(chatsOf(sample)).flatMap(([where, chat]) => spread(`tells ${_tag} ${where}`, ({ thread, at: lastMessageAt }) => live({ _tag, thread: { ...thread, ...chat }, lastMessageAt: DateTime.makeUnsafe(lastMessageAt) }))),
  ),
  ...spread("names somebody else as the own person", () => ({ _tag: "Batch", source: "repair", changes: [{ _tag: "PersonUpdated", person: { id: PersonId.make(sample.other), isSelf: true } }] })),
  ...spread("names the own person as somebody else", () => ({ _tag: "Batch", source: "repair", changes: [{ _tag: "PersonUpdated", person: { id: PersonId.make(sample.self), isSelf: false } }] })),
];

const foreignOnesOf = ({ self, other }: Sample): ReadonlyArray<Mixup> => {
  const hidden = (name: string, author: string | undefined): Mixup => ({
    name: `tells the message of somebody else ${name}`,
    time: "in place of the right event",
    fits: ({ isForeign }) => isForeign,
    retells: (event) => {
      if (event._tag !== "Batch") return event;
      return {
        ...event,
        changes: event.changes.map((change) => {
          if (change._tag !== "MessageCreated") return change;
          const { id, thread, timestamp } = change.message;
          return { ...change, message: { id, thread, timestamp, contentState: "withheld", ...(author === undefined ? {} : { authorId: PersonId.make(author) }) } };
        }),
      };
    },
  });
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
    hidden("without its content", undefined),
    hidden("without its content, and by the own person", self),
    retold("without its author", () => ({ author: { id: null, isSelf: false } })),
    retold("without its direction", ({ author }) => ({ author: { ...author, isSelf: null } })),
    retold("under the id of another one", () => ({ id: MessageId.make("local-9") })),
  ];
};

const allowedAs = ({ time, retells, allowed }: Mixup, place: Place): string | undefined =>
  (place.name.startsWith("probe end-") && (time === "after the write" || time === "a second after the write")) || (place.name === "probe lookup-in-the-next-connection" && time === "a second after the write" && retells === undefined)
    ? notTold.ended
    : allowed?.(place);

const mixupsOf = (sample: Sample): ReadonlyArray<Mixup> => [...joinsOf(sample), ...talesOf(sample), ...statesOf(sample), ...chatTalesOf(sample), ...untrueOnesOf(), ...foreignOnesOf(sample)];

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

type Asked = { readonly id: WriteRequestId; readonly thread: ThreadAddress; readonly messageId?: MessageId; readonly content?: PostRequest["content"] };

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

const messageOf = ({ posted: { id, thread, timestamp, contentState, expiresAt } }: Extract<BridgeEvent, { readonly _tag: "PostLinked" }>, { content: { text, mentions = [], files = [] } }: PostRequest, self: string): BridgeEvent => {
  const shown = { id, thread, timestamp };
  const attachments = files.map(({ name, contentType, size }, index) => ({ id: `file-${index}`, name, contentType, size }));
  return live({ _tag: "MessageCreated", message: contentState === "expiring" ? { ...shown, contentState, authorId: PersonId.make(self), ...(expiresAt === undefined ? {} : { expiresAt }) } : { ...shown, contentState, author: { id: PersonId.make(self), isSelf: true }, text, mentions, attachments } });
};

const withRequests = (change: (event: BridgeEvent, request: PostRequest | undefined) => ReadonlyArray<BridgeEvent>): Candidate =>
  withConnection((connection) => {
    const sent = new Map<string, PostRequest>();
    const { post } = connection;
    return {
      events: Stream.flatMap(connection.events, (event) => Stream.fromIterable(change(event, event._tag === "PostLinked" ? sent.get(event.request) : undefined))),
      ...(post === undefined ? {} : { post: (request: PostRequest) => Effect.andThen(Effect.sync(() => sent.set(request.id, request)), post(request)) }),
    };
  });

const linked = (change: (link: Extract<BridgeEvent, { readonly _tag: "PostLinked" }>, request: PostRequest) => ReadonlyArray<BridgeEvent>): Candidate =>
  withRequests((event, request) => (event._tag === "PostLinked" && request !== undefined ? change(event, request) : [event]));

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
    around(connection, writes, (asking, { id, thread, messageId = MessageId.make(sample.mine.id), content }, operation) =>
      Effect.tap(asking, ({ _tag }) => {
        const taken = next();
        if (_tag !== "Unknown" || taken === undefined || !isTaking(taken.ends)) return Effect.void;
        const authorId = PersonId.make(sample.self);
        if (operation === "edit") return tell(live({ _tag: "MessageEdited", thread, messageId, authorId, content: { text: content?.text ?? "", mentions: content?.mentions ?? [] } }));
        if (operation === "delete") return tell(live({ _tag: "MessageDeleted", thread, messageId, authorId }));
        return taken.id === undefined || taken.at === undefined ? Effect.void : tell({ _tag: "PostLinked", request: id, posted: { id: MessageId.make(taken.id), thread, timestamp: DateTime.makeUnsafe(taken.at), authorId, contentState: taken.hides === undefined ? "normal" : "expiring", ...(taken.until === undefined ? {} : { expiresAt: DateTime.makeUnsafe(taken.until) }) } });
      }),
    ),
  );

const secondIds = (order: "before" | "after", self: string, evidence: "event" | "lookup" = "event") =>
  linked((link) => {
    const { id, thread } = link.posted;
    const aliases = [aliasOf("message", `second-${id}`, id, evidence), aliasOf("thread", `second-${thread.id}`, thread.id, evidence), aliasOf("person", `second-${self}`, self, evidence)];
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

const acceptedByItsMessage = () => linked((link) => [link, { _tag: "PostUpdated", update: { thread: link.posted.thread, messageId: link.posted.id, state: "accepted", timestamp: link.posted.timestamp } }]);

const withItsOwnNames = ({ self }: Sample, time: () => DateTime.Utc) =>
  withConnection((connection, tell) => {
    const linkedOnes = new Set<string>();
    const { post } = connection;
    return {
      events: Stream.tap(connection.events, (event) => Effect.sync(() => { if (event._tag === "PostLinked") linkedOnes.add(event.request); })),
      ...(post === undefined
        ? {}
        : {
            post: (request: PostRequest) =>
              Effect.tap(post(request), () =>
                Effect.forkDetach(
                  Effect.andThen(
                    Effect.sleep(Duration.millis(200)),
                    Effect.suspend(() => {
                      if (linkedOnes.has(request.id)) return Effect.void;
                      const posted = { id: MessageId.make(`local-${request.id}`), thread: request.thread, timestamp: time(), contentState: "normal", authorId: PersonId.make(self) } as const;
                      return Effect.andThen(tell(messageOf({ _tag: "PostLinked", request: request.id, posted }, request, self)), tell({ _tag: "PostUpdated", update: { thread: request.thread, messageId: posted.id, state: "accepted" } }));
                    }),
                  ),
                ),
              ),
          }),
    };
  });

const inTwoSteps = () =>
  linked((link) => {
    const { id } = link.posted;
    return [aliasOf("message", `second-${id}`, `between-${id}`), aliasOf("message", `between-${id}`, id), { ...link, posted: { ...link.posted, id: MessageId.make(`second-${id}`) } }];
  });

const eachOwn = (change: (batch: Extract<BridgeEvent, { readonly _tag: "Batch" }>) => BridgeEvent, { self }: Sample): Candidate =>
  withRequests((event, request) => {
    if (event._tag === "PostLinked" && request !== undefined) return [messageOf(event, request, self)].map((told) => (told._tag === "Batch" ? change(told) : told));
    return [event._tag === "Batch" && writes.some((operation) => isToldBy(event, operation)) ? change(event) : event];
  });

const withChanges = (change: (held: Change) => Change) => withRequests((event) => [event._tag === "Batch" ? { ...event, changes: event.changes.map(change) } : event]);

const withBareFiles = (change: Change): Change =>
  change._tag === "MessageCreated" && "attachments" in change.message ? { ...change, message: { ...change.message, attachments: change.message.attachments.map(({ id }) => ({ id })) } } : change;

const toldUnderBothIds = ({ self }: Sample) => {
  const second = PersonId.make(`second-${self}`);
  const byTheSecond = (change: Change): Change => {
    if (change._tag === "MessageEdited" || change._tag === "MessageDeleted") return { ...change, authorId: second };
    if (change._tag !== "MessageCreated") return change;
    return { ...change, message: "author" in change.message ? { ...change.message, author: { ...change.message.author, id: second } } : { ...change.message, authorId: second } };
  };
  let count = 0;
  return withRequests((event, request) => {
    const told = event._tag === "PostLinked" && request !== undefined ? messageOf(event, request, self) : event;
    if (told._tag !== "Batch" || !writes.some((operation) => isToldBy(told, operation))) return [told];
    const first = { ...told, changes: told.changes.map((change) => ({ ...change, occurrence: OccurrenceId.make(`own-${(count += 1)}`) })) };
    return [first, aliasOf("person", second, self), { ...first, source: "repair", changes: first.changes.map(byTheSecond) }];
  });
};

const toldAgainInOtherWords = () => {
  let count = 0;
  const again = (change: Change): Change => {
    const occurrence = OccurrenceId.make(`again-${(count += 1)}`);
    if (change._tag !== "MessageEdited" && change._tag !== "MessageDeleted") return { ...change, occurrence };
    const { authorId: _, ...kept } = change;
    return kept._tag === "MessageEdited" ? { ...kept, occurrence, content: { ...kept.content, attachments: [] } } : { ...kept, occurrence };
  };
  return withRequests((event) => (event._tag === "Batch" && writes.some((operation) => isToldBy(event, operation)) ? [event, { ...event, changes: event.changes.map(again) }] : [event]));
};

const withOccurrences = (sample: Sample) => {
  let count = 0;
  return eachOwn((batch) => ({ ...batch, changes: batch.changes.map((change) => ({ ...change, occurrence: OccurrenceId.make(`own-${(count += 1)}`) })) }), sample);
};

const withItsName = ({ self }: Sample) =>
  linked((link, request) => {
    const told = messageOf(link, request, self);
    if (told._tag !== "Batch") return [told];
    return [{ ...told, changes: told.changes.map((change) => (change._tag === "MessageCreated" && "author" in change.message ? { ...change, message: { ...change.message, author: { ...change.message.author, name: "An invented name", isBot: false } } } : change)) }];
  });

const withAReference = () => withConnection((connection) => around(connection, writes, (asking) => Effect.map(asking, (outcome) => (outcome._tag === "Submitted" ? { ...outcome, reference: "reference-1" } : outcome))));

const withoutAuthors = () =>
  withConnection((connection) => ({
    events: Stream.map(connection.events, (event): BridgeEvent => {
      if (event._tag !== "Batch" || !(isToldBy(event, "edit") || isToldBy(event, "delete"))) return event;
      return { ...event, changes: event.changes.map((change) => { const { authorId: _, ...kept } = change as Change & { readonly authorId?: unknown }; return kept as Change; }) };
    }),
  }));

const freedomsOf = (sample: Sample): ReadonlyArray<Freedom> => [
  { name: "sends its files side by side, and tells before the answer", allowed: contractLines.early, candidate: defaultCandidate },
  { name: "sends one post after another", allowed: contractLines.overlap, candidate: inTurn() },
  { name: "knows the id before the upload", allowed: contractLines.early, candidate: namedFirst(false) },
  { name: "knows the id before the upload, and sends one post after another", allowed: contractLines.early, candidate: namedFirst(true) },
  { name: "tells after the answer", allowed: unruledFor("the moment of an event"), candidate: toldLater() },
  { name: "tells the message itself in place of the link", allowed: contractLines.early, candidate: linked((link, request) => [messageOf(link, request, sample.self)]) },
  { name: "tells the link and then the message", allowed: contractLines.itself, candidate: linked((link, request) => [link, messageOf(link, request, sample.self)]) },
  { name: "tells the message and then the link", allowed: contractLines.itself, candidate: linked((link, request) => [messageOf(link, request, sample.self), link]) },
  { name: "joins second ids before the link, and tells the post under them", allowed: contractLines.joined, candidate: secondIds("before", sample.self) },
  { name: "joins second ids after the link, and knows them from a lookup", allowed: contractLines.joined, candidate: secondIds("after", sample.self, "lookup") },
  { name: "answers a lookup under second ids", allowed: contractLines.joined, candidate: lookedUpUnderSecondIds(sample.self) },
  { name: "tells the accepted state after the link", allowed: contractLines.state, candidate: acceptedAfterItsLink() },
  { name: "tells the accepted state by the message alone, with its time", allowed: contractLines.state, candidate: acceptedByItsMessage() },
  { name: "joins second ids in two steps", allowed: contractLines.joined, candidate: inTwoSteps() },
  { name: "gives each own event an id", allowed: contractLines.occurrence, candidate: withOccurrences(sample) },
  { name: "tells its own events as a repair", allowed: contractLines.source, candidate: eachOwn((batch) => ({ ...batch, source: "repair" }), sample) },
  { name: "names the own person in the message", allowed: contractLines.named, candidate: withItsName(sample) },
  { name: "answers with a reference", allowed: contractLines.reference, candidate: withAReference() },
  { name: "tells each of its own events twice", allowed: contractLines.twice, candidate: withRequests((event) => (writes.some((operation) => isToldBy(event, operation)) ? [event, event] : [event])) },
  { name: "says that an edit has no files", allowed: contractLines.noFiles, candidate: withChanges((change) => (change._tag === "MessageEdited" ? { ...change, content: { ...change.content, attachments: [] } } : change)) },
  { name: "tells its files without their names, types and sizes", allowed: contractLines.parts, candidate: eachOwn((batch) => ({ ...batch, changes: batch.changes.map(withBareFiles) }), sample) },
  { name: "tells the accepted state for the person of the chat", allowed: contractLines.recipient, candidate: linked((link) => [link, { _tag: "PostUpdated", update: { thread: link.posted.thread, request: link.request, messageId: link.posted.id, state: "accepted", recipient: PersonId.make(sample.person) } }]) },
  { name: "tells the gap under a second id of the chat", allowed: contractLines.joined, candidate: withRequests((event) => (event._tag === "SyncGap" && event.thread !== undefined ? [aliasOf("thread", `second-${event.thread.id}`, event.thread.id), { ...event, thread: { ...event.thread, id: ThreadId.make(`second-${event.thread.id}`) } }] : [event])) },
  { name: "tells each of its own events twice, and names the author by a second id", allowed: contractLines.twice, candidate: toldUnderBothIds(sample) },
  { name: "tells each of its own events again with an id, and without the author and the files", allowed: contractLines.twice, candidate: toldAgainInOtherWords() },
  { name: "tells the message and then the accepted state", allowed: contractLines.state, candidate: linked((link, request) => [messageOf(link, request, sample.self), { _tag: "PostUpdated", update: { thread: link.posted.thread, request: link.request, messageId: link.posted.id, state: "accepted" } }]) },
  { name: "names no author of an edit or a deletion", allowed: contractLines.author, candidate: withoutAuthors() },
  { name: "tells a taken write after a lost answer or a cut connection", allowed: contractLines.learned, candidate: toldAfterAnUnknownEnd(sample) },
];

type Group = Readonly<Record<string, unknown>>;

const isGroup = (value: unknown): value is Group => typeof value === "object" && value !== null && !Array.isArray(value);

const heldAt = (value: unknown, [key, ...others]: ReadonlyArray<string>): unknown => (key === undefined ? value : isGroup(value) ? heldAt(value[key], others) : undefined);

const withHeld = (value: unknown, [key, ...others]: ReadonlyArray<string>, held: unknown): unknown => {
  if (key === undefined) return held;
  const { [key]: before, ...rest } = isGroup(value) ? value : {};
  const after = withHeld(before, others, held);
  return after === undefined ? rest : { ...rest, [key]: after };
};

type Told = "PostLinked" | "PostUpdated" | "SyncGap" | "Batch" | "MessageCreated" | "MessageEdited" | "MessageDeleted";

const baseOf = (kind: string, event: BridgeEvent, request: PostRequest | undefined, self: string): BridgeEvent | undefined => {
  if (event._tag === "PostLinked" && request !== undefined) {
    if (kind === "PostLinked") return event;
    if (kind === "PostUpdated") return { _tag: "PostUpdated", update: { thread: event.posted.thread, request: event.request, messageId: event.posted.id, state: "accepted" } };
    return kind === "MessageCreated" || kind === "Batch" ? messageOf(event, request, self) : undefined;
  }
  if (event._tag === "SyncGap") return kind === "SyncGap" && event.thread !== undefined ? event : undefined;
  if (event._tag !== "Batch" || !(["edit", "delete"] as const).some((operation) => isToldBy(event, operation))) return undefined;
  return kind === "Batch" || event.changes.some(({ _tag }) => _tag === kind) ? event : undefined;
};

type Valued = Extract<Answer, { readonly wrong: unknown }>;

const wrongValue = ({ wrong }: Valued, root: unknown, path: ReadonlyArray<string>, index: number, sample: Sample) => {
  const messageId = String(heldAt(root, ["messageId"]) ?? sample.mine.id);
  const values = wrong(heldAt(root, path), { sample, messageId });
  return index < values.length ? withHeld(root, path, values[index]) : root;
};

const retold = ([kind = "", ...path]: ReadonlyArray<string>, answer: Valued, index: number, isBeside: boolean, sample: Sample): Candidate =>
  withRequests((event, request) => {
    const base = baseOf(kind, event, request, sample.self);
    if (base === undefined) return [event];
    const wrong = base._tag === "Batch" && kind !== "Batch" ? { ...base, changes: base.changes.map((change) => wrongValue(answer, change, path, index, sample)) } : wrongValue(answer, base, path, index, sample);
    return isBeside ? [event, wrong as BridgeEvent] : [wrong as BridgeEvent];
  });

const reanswered = ([kind = "", ...path]: ReadonlyArray<string>, answer: Valued, index: number, sample: Sample): Candidate =>
  withConnection((connection) => {
    const { findPost } = connection;
    if (kind !== "Posted") return around(connection, writes, (asking) => Effect.map(asking, (outcome) => (outcome._tag === kind ? (wrongValue(answer, outcome, path, index, sample) as WriteOutcome) : outcome)));
    return findPost === undefined ? {} : { findPost: (id: WriteRequestId) => Effect.map(findPost(id), (found) => (found === null ? null : (wrongValue(answer, found, path, index, sample) as Posted))) };
  });

const isExpiring = ({ name }: Pick<Place, "name">) => name === "case own-post-that-expires" || name === "probe lookup-of-an-expiring-post";

const endsAs = { Submitted: ["accepted"], Rejected: ["refused"], Unknown: ["lost", "cut", "unavailable"] } as const;

const tellers: Readonly<Record<Told, (place: Place) => boolean>> = {
  PostLinked: ({ operation, isTold }) => operation === "post" && isTold,
  PostUpdated: ({ operation, isTold }) => operation === "post" && isTold,
  MessageCreated: ({ operation, isTold }) => operation === "post" && isTold,
  MessageEdited: ({ operation, isTold }) => operation === "edit" && isTold,
  MessageDeleted: ({ operation, isTold }) => operation === "delete" && isTold,
  Batch: ({ isTold }) => isTold,
  SyncGap: ({ name }) => name === "case own-post-without-a-time" || name === "probe upload-without-a-time",
};

const ofAnExpiringOne = ["authorId", "expiresAt"];

const ofAShownOne = ["author.id", "author.isSelf", "text", "mentions", "replyTo", "attachments"];

const isHeldBy = (place: Place, field: string) => {
  const [kind = "", ...path] = field.split(".");
  if (kind === "Posted") return place.isLookedUp;
  if (kind in endsAs) return endsAs[kind as keyof typeof endsAs].some((ending) => writes.some((operation) => place.name === `probe ${operation}-${ending}`));
  const part = path.slice(1).join(".");
  if (kind === "MessageCreated" && path[0] === "message" && (isExpiring(place) ? ofAShownOne : ofAnExpiringOne).includes(part)) return false;
  return kind in tellers && tellers[kind as Told](place);
};

const rightAt = (place: Place, field: string, sample: Sample): unknown => {
  if (field.endsWith(".contentState")) return isExpiring(place) ? "expiring" : "normal";
  if (field.endsWith(".expiresAt")) return isExpiring(place) ? sample.later.at : undefined;
  if (field.endsWith(".mentions")) return place.name.endsWith("-with-a-mention") ? [{ id: sample.person, kind: "user", start: 0, end: 2, isSelf: false }] : [];
  if (field.endsWith(".attachments")) return withAFile.some((name) => place.name === `probe ${name}`) ? Array.from({ length: place.name.endsWith("two-files") ? 2 : 1 }, () => ({ size: 1 })) : [];
  return undefined;
};

const isBesideAlone = (field: string) => field.startsWith("PostUpdated.");

const isInPlaceAlone = (field: string) => field.startsWith("SyncGap.");

const fieldCells = (sample: Sample): ReadonlyArray<Cell> =>
  placesOf(sample).flatMap((place) =>
    Object.entries<Answer>(fields).flatMap(([field, answer]): ReadonlyArray<Cell> => {
      if (!("wrong" in answer) || !isHeldBy(place, field)) return [];
      const path = field.split(".");
      const values = answer.wrong(rightAt(place, field, sample), { sample, messageId: sample.mine.id });
      const isAnswer = path[0] === "Posted" || (path[0] ?? "") in endsAs;
      const modes = isAnswer || isInPlaceAlone(field) ? [false] : isBesideAlone(field) ? [true] : [false, true];
      return values.flatMap((_, index) =>
        modes.map((isBeside) => ({
          place: place.name,
          time: isBeside ? "beside the right event" : isAnswer ? "in the answer" : "in place of the right event",
          bridge: `gives ${field} the wrong value ${index + 1}`,
          problems: Effect.suspend(() => place.play(isAnswer ? reanswered(path, answer, index, sample) : retold(path, answer, index, isBeside, sample))),
        })),
      );
    }),
  );

const exchanged = ({ mine, later }: Sample) => {
  const other: Readonly<Record<string, string>> = { "write-1": "write-2", "write-2": "write-1", [mine.id]: later.id, [later.id]: mine.id };
  return withRequests((event) => {
    if (event._tag === "PostLinked") return [{ ...event, request: (other[event.request] ?? event.request) as WriteRequestId }];
    return [event._tag === "Batch" ? { ...event, changes: event.changes.map((change) => (change._tag === "MessageEdited" ? { ...change, messageId: MessageId.make(other[change.messageId] ?? change.messageId) } : change)) } : event];
  });
};

const withOneOccurrence = (sample: Sample) => eachOwn((batch) => ({ ...batch, changes: batch.changes.map((change) => ({ ...change, occurrence: OccurrenceId.make("occurrence-9") })) }), sample);

const isOwnChange = (change: Change) => (change._tag === "MessageCreated" ? "author" in change.message && change.message.author.isSelf === true : change._tag === "MessageEdited" || change._tag === "MessageDeleted");

const chatIn = (change: Change) => (change._tag === "MessageCreated" ? change.message.thread.id : "thread" in change ? change.thread?.id : undefined);

const countedInEachChat = ({ self }: Sample, fits: (change: Change) => boolean) => {
  const counts = new Map<string, number>();
  const counted = (change: Change): Change => {
    const chat = chatIn(change);
    if (chat === undefined || !fits(change)) return change;
    const count = (counts.get(chat) ?? 0) + 1;
    counts.set(chat, count);
    return { ...change, occurrence: OccurrenceId.make(`occurrence-${count}`) };
  };
  return withRequests((event, request) => {
    const told = event._tag === "PostLinked" && request !== undefined ? messageOf(event, request, self) : event;
    return [told._tag === "Batch" ? { ...told, changes: told.changes.map(counted) } : told];
  });
};

const pairCells = (sample: Sample): ReadonlyArray<Cell> => {
  const pairs = [
    { bridge: "gives each of two writes the event of the other one", places: ["two-posts-at-once", "two-edits-at-once"], candidate: exchanged(sample) },
    { bridge: "tells no gap for a post without a time", places: ["upload-without-a-time"], candidate: withRequests((event) => (event._tag === "SyncGap" ? [] : [event])) },
    { bridge: "gives two events one occurrence", places: ["two-edits-at-once", "upload-after-another-one"], candidate: withOneOccurrence(sample) },
    { bridge: "counts its events in each chat", places: ["events-in-two-chats"], candidate: countedInEachChat(sample, () => true) },
    { bridge: "counts its events in each chat, for its own ones alone", places: ["events-in-two-chats"], candidate: countedInEachChat(sample, isOwnChange) },
    { bridge: "counts its events in each chat, for those of somebody else alone", places: ["events-in-two-chats"], candidate: countedInEachChat(sample, (change) => !isOwnChange(change)) },
    { bridge: "joins the message of the write with a foreign one in two steps", places: ["upload-in-three-chunks", "post-accepted"], candidate: linked((link) => [aliasOf("message", "between", link.posted.id), aliasOf("message", sample.one.id, "between"), link]) },
  ];
  return pairs.flatMap(({ bridge, places, candidate }) => placesOf(sample).filter(({ name }) => places.some((place) => name === `probe ${place}`)).map((place) => ({ place: place.name, time: "in place of the right event", bridge, problems: Effect.suspend(() => place.play(candidate)) })));
};

const underASecondName = ({ person, self }: Sample) => {
  const second = `second-${person}`;
  const named = (mentions: ReadonlyArray<Mention>) => mentions.map((mention) => ({ ...mention, id: second }));
  return withRequests((event, request) => {
    const told = event._tag === "PostLinked" && request !== undefined ? messageOf(event, request, self) : event;
    if (told._tag !== "Batch") return [told];
    return [
      aliasOf("person", second, person),
      { ...told, changes: told.changes.map((change) => {
        if (change._tag === "MessageEdited") return { ...change, content: { ...change.content, mentions: named(change.content.mentions) } };
        return change._tag === "MessageCreated" && "mentions" in change.message ? { ...change, message: { ...change.message, mentions: named(change.message.mentions) } } : change;
      }) },
    ];
  });
};

const mentionCells = (sample: Sample): ReadonlyArray<Cell> =>
  placesOf(sample).filter(({ name }) => name.endsWith("-with-a-mention")).map((place) => ({ place: place.name, time: "always", bridge: "names the mentioned person under a second id", allowed: contractLines.joined, problems: Effect.suspend(() => place.play(underASecondName(sample))) }));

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
  ...fieldCells(sample),
  ...pairCells(sample),
  ...secondCells(sample, "in place of the right event", {
    "under a foreign message": secondInTurn(sample, underThe("message", sample.one.id)),
    "under a foreign chat": secondInTurn(sample, underThe("thread", sample.other)),
    "under a foreign person": secondInTurn(sample, underThe("person", sample.other)),
  }),
  ...placesOf(sample).flatMap((place) =>
    mixupsOf(sample).flatMap((mixup): ReadonlyArray<Cell> => {
      if (hasTwoWrites(place)) return [];
      const allowed = allowedAs(mixup, place);
      const cell = { place: place.name, time: mixup.time, bridge: mixup.name, ...(allowed === undefined ? {} : { allowed }), problems: Effect.suspend(() => place.play(mixedUp(mixup, place, sample))) };
      return mixup.fits(place) ? [cell] : [];
    }),
  ),
];

export const rightCells = (sample: Sample): ReadonlyArray<Cell> => [
  ...secondCells(sample, "always", { "under an id of its own": secondInTurn(sample, (link) => link), "under the name that the service gives twice": secondInTurn(sample, underThe("message", sample.mine.id)) }, { allowed: contractLines.link }),
  ...mentionCells(sample),
  ...placesOf(sample).filter(({ name }) => name === "probe two-posts-at-once").flatMap((place) =>
    Object.entries({ "": () => DateTime.makeUnsafe(sample.later.at), ", with the time of now": DateTime.nowUnsafe }).map(([how, time]): Cell => ({ place: place.name, time: "always", bridge: `tells the second post by its message, and then the accepted state${how}`, allowed: contractLines.early, problems: Effect.suspend(() => place.play(withItsOwnNames(sample, time))) })),
  ),
  ...freedomsOf(sample).flatMap(({ name, allowed, candidate, fits = () => true }) => placesOf(sample).filter(fits).map((place): Cell => ({ place: place.name, time: "always", bridge: name, allowed, problems: Effect.suspend(() => place.play(candidate)) }))),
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
