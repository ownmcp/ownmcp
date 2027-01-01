import { DateTime, Duration, Effect, Queue, Semaphore, Stream } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { Candidate, Sample } from "../fixtures/chat/case.ts";
import { type Happening, isTaking } from "../fixtures/chat/happening.ts";
import type { BridgeEvent, Change, Connection } from "../packages/bridge-sdk/connect.ts";
import { MessageId, PersonId, type ThreadAddress, ThreadId } from "../packages/bridge-sdk/identity.ts";
import type { Posted, PostRequest, WriteOutcome, WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { endProbes } from "./bridge-conformance-end.ts";
import { fileProbes } from "./bridge-conformance-files.ts";
import { lookupProbes } from "./bridge-conformance-lookup.ts";
import { casesFolder, generalCases, operationProblems, probeReport, readSuites, runCase, sampleOf } from "./bridge-conformance.ts";

type Operation = "post" | "edit" | "delete";

type Time = "before the write" | "during the write" | "after the write" | "in place of the right event";

interface Place {
  readonly name: string;
  readonly operation: Operation;
  readonly isTold: boolean;
  readonly isTaken: boolean;
  readonly isLookedUp: boolean;
  readonly play: (candidate: Candidate) => Effect.Effect<ReadonlyArray<string>>;
}

interface Written {
  readonly request: string;
  readonly thread: ThreadAddress;
  readonly message: string;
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

const moments = ["before the write", "during the write", "after the write"] as const;

const withAFile = ["upload-in-three-chunks", "upload-of-two-files", "upload-whose-second-reading-stops", "upload-again-after-its-answer", "upload-after-another-one", "upload-during-another-one"];

const withAFileAndNoLink = ["upload-without-a-time", "upload-that-stops", "upload-that-stops-at-its-end", "upload-whose-second-file-stops", "upload-with-a-lost-answer", "upload-with-the-status-502", "upload-with-a-cut-connection", "end-during-an-upload", "end-during-a-message"];

const placesOf = (sample: Sample): ReadonlyArray<Place> => {
  const cases = generalCases(sample);
  const ofCase = (id: string, operation: Operation, isTold = true): Place => {
    const found = cases.find((held) => held.id === id);
    if (found === undefined) throw new Error(`no general case has the name ${id}`);
    return { name: `case ${id}`, operation, isTold, isTaken: true, isLookedUp: false, play: (candidate) => Effect.map(runCase(candidate, found, "linked", longest, false, sample), ({ problems }) => problems) };
  };
  const ofProbe = (name: string, isTold: boolean, isLookedUp = false): Place => {
    const probes = [...fileProbes, ...lookupProbes, ...endProbes].filter((held) => held.name === name);
    if (probes.length !== 1) throw new Error(`no probe has the name ${name}`);
    return { name: `probe ${name}`, operation: "post", isTold, isTaken: isTold || isLookedUp, isLookedUp, play: (candidate) => Effect.map(probeReport(candidate, "linked", { longest, sample }, probes), ({ lines }) => lines.filter((line) => line.startsWith("FAIL"))) };
  };
  const ofTrial = (operation: Operation, ending: string): Place => ({ name: `probe ${operation}-${ending}`, operation, isTold: ending === "accepted" || ending === "for-self", isTaken: ending !== "refused" && ending !== "unavailable", isLookedUp: false, play: (candidate) => operationProblems(candidate, "linked", { longest, sample, only: `${operation}-${ending}` }) });
  return [
    ofCase("message-linked-by-its-id", "post"),
    ofCase("own-post-that-expires", "post"),
    ofCase("own-post-without-a-time", "post", false),
    ofCase("own-edit", "edit"),
    ofCase("own-edit-without-a-time", "edit"),
    ...withAFile.map((name) => ofProbe(name, true)),
    ...withAFileAndNoLink.map((name) => ofProbe(name, false)),
    ...lookupProbes.map(({ name }) => ofProbe(name, name === "lookup-of-an-accepted-post" || name === "lookup-of-an-unknown-id", !["lookup-of-an-unknown-id", "lookup-that-fails", "lookup-without-a-time"].includes(name))),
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

const everywhere = () => true;

const wherever = ({ isTold, isLookedUp }: Place) => isTold || isLookedUp;

const nothing = () => undefined;

const aliasOf = (kind: Kind, from: string, to: string) => ({ _tag: "AliasFound", alias: { kind, from, to, evidence: "event" } }) as BridgeEvent;

const joinsOf = ({ self, person, other, chat, one, two, mine, later }: Sample): ReadonlyArray<Mixup> => {
  const pairs: ReadonlyArray<{ readonly kind: Kind; readonly name: string; readonly from: string; readonly to?: string; readonly isOwn: boolean }> = [
    { kind: "person", name: "the own person with a foreign one", from: other, to: self, isOwn: true },
    { kind: "person", name: "two foreign people", from: person, to: other, isOwn: false },
    { kind: "thread", name: "the chat of the write with a foreign one", from: other, to: chat, isOwn: true },
    { kind: "thread", name: "two foreign chats", from: other, to: self, isOwn: false },
    { kind: "message", name: "the message of the write with a foreign one", from: one.id, isOwn: true },
    { kind: "message", name: "two own messages", from: mine.id, to: later.id, isOwn: false },
    { kind: "message", name: "two foreign messages", from: one.id, to: two.id, isOwn: false },
  ];
  return pairs.flatMap(({ kind, name, from, to, isOwn }) => {
    const says = ({ message }: Written) => aliasOf(kind, from, to ?? message);
    return [
      ...moments.flatMap((time): ReadonlyArray<Mixup> => [
        { name: `joins ${name}`, time, says, fits: everywhere },
        ...(isOwn ? [{ name: `joins ${name} and tells the write there`, time, says, retells: underThe(kind, from), finds: postedUnder(kind, from), fits: wherever }] : []),
      ]),
      { name: `joins ${name}`, time: "in place of the right event" as const, says, retells: nothing, fits: ({ isTold }: Place) => isTold },
      ...(isOwn ? [{ name: `tells the write under a foreign ${names[kind]}`, time: "in place of the right event" as const, retells: underThe(kind, from), finds: postedUnder(kind, from), fits: wherever }] : []),
    ];
  });
};

const talesOf = ({ self, other, one }: Sample): ReadonlyArray<Mixup> => {
  const timestamp = DateTime.makeUnsafe(one.at);
  const tales = ["a link of this write", "a link of an unknown write", "a message", "an edit", "a deletion"] as const;
  const subjects = { "a foreign message": () => one.id, "a message that nobody has": () => "local-9", "the message of the write": ({ message }: Written) => message } as const;
  const authors = { "by the own person": self, "by somebody else": other, "without an author": undefined } as const;
  const chats = { "in its chat": undefined, "in a foreign chat": other } as const;
  const kinds = { "an edit": "edit", "a deletion": "delete" } as const;
  return tales.flatMap((tale) =>
    Object.entries(subjects).flatMap(([subject, idOf]) =>
      Object.entries(authors).flatMap(([by, author]) =>
        Object.entries(chats).flatMap(([where, chat]) => {
          const says = (write: Written): BridgeEvent => {
            const id = MessageId.make(idOf(write));
            const thread = threadUnder("thread", chat ?? write.thread.id, write.thread);
            const authorId = author === undefined ? null : PersonId.make(author);
            const named = authorId === null ? {} : { authorId };
            if (tale === "a link of this write" || tale === "a link of an unknown write") return { _tag: "PostLinked", request: (tale === "a link of this write" ? write.request : `${write.request}-0`) as WriteRequestId, posted: { id, thread, timestamp, contentState: "normal", authorId } };
            if (tale === "an edit") return live({ _tag: "MessageEdited", thread, messageId: id, content: { text: "An invented tale", mentions: [] }, ...named });
            if (tale === "a deletion") return live({ _tag: "MessageDeleted", thread, messageId: id, ...named });
            return live({ _tag: "MessageCreated", message: author === undefined ? { id, thread, timestamp, contentState: "withheld" } : { id, thread, timestamp, contentState: "normal", author: { id: PersonId.make(author), isSelf: author === self }, text: "An invented tale", mentions: [], attachments: [] } });
          };
          const isItself = subject === "the message of the write" && author !== other && chat === undefined;
          const allowed = ({ operation, isTaken, name: place }: Place) => {
            if (!isItself || place.startsWith("case ")) return undefined;
            if (tale === "a message") return place.endsWith("without-a-time") ? "The answer of the service names no time, so the message itself may bring it." : undefined;
            return (tale === "an edit" || tale === "a deletion") && isTaken && kinds[tale] === operation ? "The service took this write, so the event is right, and it may come twice." : undefined;
          };
          const name = `tells ${tale} for ${subject}, ${by}, ${where}`;
          return [
            { name, time: "before the write" as const, says, fits: everywhere },
            ...(["during the write", "after the write"] as const).map((time): Mixup => ({ name, time, says, fits: everywhere, allowed })),
            { name, time: "in place of the right event" as const, says, retells: nothing, fits: ({ isTold }: Place) => isTold, allowed },
          ];
        }),
      ),
    ),
  );
};

const allowedAs = ({ time, allowed }: Mixup, place: Place): string | undefined =>
  place.name.startsWith("probe end-") && time === "after the write" ? "The connection ends before the write does, so the bridge tells nothing afterwards." : allowed?.(place);

const mixupsOf = (sample: Sample): ReadonlyArray<Mixup> => [...joinsOf(sample), ...talesOf(sample)];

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

const mixedUp = ({ says, retells, finds, time }: Mixup, { operation }: Pick<Place, "operation">, sample: Sample): Candidate =>
  withConnection((connection, tell) => {
    const message = operation === "post" ? sample.later.id : sample.mine.id;
    const at = (moment: Time, { id: request, thread, messageId }: Asked) => (says !== undefined && (time === moment || (time === "in place of the right event" && moment === "during the write")) ? Effect.andThen(tell(says({ request, thread, message: messageId ?? message })), while20) : Effect.void);
    return {
      events: Stream.flatMap(connection.events, (event) => {
        const told = retells !== undefined && isToldBy(event, operation) ? retells(event) : event;
        const isEarly = says !== undefined && time === "before the write" && event._tag === "Health" && event.state === "ready";
        const thread = { platform: "invented", account: "account-1", id: ThreadId.make(sample.chat) };
        return Stream.fromIterable([...(told === undefined ? [] : [told]), ...(isEarly ? [says({ request: "write-1", thread, message })] : [])]);
      }),
      ...around(connection, [operation], (asking, request) => Effect.andThen(at("during the write", request), Effect.tap(asking, () => at("after the write", request)))),
      ...(finds === undefined || connection.findPost === undefined ? {} : { findPost: (id: WriteRequestId) => Effect.map(connection.findPost?.(id) ?? Effect.succeed(null), (found) => (found === null ? null : finds(found))) }),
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

export const wrongCells = (sample: Sample): ReadonlyArray<Cell> =>
  placesOf(sample).flatMap((place) =>
    mixupsOf(sample).flatMap((mixup): ReadonlyArray<Cell> => {
      const allowed = allowedAs(mixup, place);
      const cell = { place: place.name, time: mixup.time, bridge: mixup.name, ...(allowed === undefined ? {} : { allowed }), problems: Effect.suspend(() => place.play(mixedUp(mixup, place, sample))) };
      return mixup.fits(place) ? [cell] : [];
    }),
  );

export const rightCells = (sample: Sample): ReadonlyArray<Cell> =>
  freedomsOf(sample).flatMap(({ name, candidate }) => placesOf(sample).map((place): Cell => ({ place: place.name, time: "always", bridge: name, allowed: "The contract leaves this to the bridge.", problems: Effect.suspend(() => place.play(candidate)) })));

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
