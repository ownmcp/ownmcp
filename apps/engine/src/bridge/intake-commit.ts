import type { Capabilities, Delivery } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { BridgeEvent, Change, Checkpoint } from "@ownmcp.dev/bridge-sdk/connect";
import type { HistoryAnswer, HistoryRequest } from "@ownmcp.dev/bridge-sdk/history";
import type { Alias, Coverage } from "@ownmcp.dev/bridge-sdk/identity";
import type { Message } from "@ownmcp.dev/bridge-sdk/message";
import type { Posted, PostRequest, WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { scopeFenceOf } from "@ownmcp.dev/core/mirror-answers";
import { type Batch, checkpoint as savedCheckpoint, type SourceGap } from "@ownmcp.dev/mirror/changelog";
import { largeDeletion } from "@ownmcp.dev/mirror/generation";
import { type Answered, type EndedPost, makeIntakeStore, messageScope, type Named, type Note } from "@ownmcp.dev/mirror/intake";
import type { Mirror } from "@ownmcp.dev/mirror/mirror";
import { failureOf } from "@ownmcp.dev/mirror/storage-limit";
import { Clock, DateTime, Duration, Effect, Schema, Semaphore } from "effect";
import type { SqlClient } from "effect/sql";
import { type Account, addressOf, applyBounds, boundIn, isForeign, lacksProof, mayShow, messageOfPost, postContentOf, postSource, type Question, savedOf, takeAlias, takeChanges, takeGap, takeLoss, takeLostPosts, type Taken, takePost, withoutPlaces } from "./intake-rows.ts";

export type BridgeNews = Exclude<BridgeEvent, { readonly _tag: "Health" }>;

type News<Tag extends BridgeNews["_tag"]> = Extract<BridgeNews, { readonly _tag: Tag }>;

export class IntakeRefused extends Schema.TaggedError<IntakeRefused>()("IntakeRefused", { reason: Schema.Literals(["batch", "replaced", "store"]) }) {}

export interface Intake {
  readonly begins: Effect.Effect<ReadonlyArray<Checkpoint>, IntakeRefused>;
  readonly takes: (news: BridgeNews, isCurrent: () => boolean) => Effect.Effect<void, IntakeRefused>;
  readonly asks: (request: HistoryRequest, isCurrent: () => boolean) => Effect.Effect<void, IntakeRefused>;
  readonly answers: (request: HistoryRequest, answer: HistoryAnswer | undefined, isCurrent: () => boolean) => Effect.Effect<HistoryAnswer | undefined, IntakeRefused>;
  readonly shows: (message: Message) => Effect.Effect<Message | undefined, IntakeRefused>;
  readonly neverConnected: Effect.Effect<void>;
  readonly posts: (request: PostRequest, isCurrent: () => boolean) => Effect.Effect<void, IntakeRefused>;
  readonly found: (request: WriteRequestId, posted: Posted, isCurrent: () => boolean) => Effect.Effect<void, IntakeRefused>;
  readonly settles: (outcome: WriteOutcome) => Effect.Effect<void, IntakeRefused>;
  readonly lapses: Effect.Effect<void, IntakeRefused>;
}

export interface IntakeOptions {
  readonly account: Account & { readonly capabilities: Pick<Capabilities, "deliveries"> };
  readonly mirror: Mirror;
  readonly sql: SqlClient.SqlClient;
  readonly journal: { readonly fenceOf: (account: string, entity: string) => Effect.Effect<number, unknown> };
  readonly partSize?: number;
  readonly betweenParts?: Effect.Effect<void>;
}

interface Asked extends Question {
  readonly at: number;
  readonly fenceEpoch: number;
}

interface Part {
  questions: ReadonlyMap<string, Question>;
  careful: number;
}

interface Emptied {
  readonly thread: string;
  readonly through: DateTime.Utc;
}

interface Saving {
  readonly source: News<"Batch">["source"];
  readonly request?: string | undefined;
  readonly at: number;
  readonly isCurrent: () => boolean;
}

const source = "bridge";

const mostChanges = 125;

const mostCareful = 2;

const openFor = Duration.toMillis("7 days");

const refused = (reason: IntakeRefused["reason"]) => new IntakeRefused({ reason });

const failedInStore = (error: unknown) => Effect.logWarning(`The store failed while it kept what a chat bridge reported: ${failureOf(error)}.`);

const always = () => true;

const present = (id: string | null | undefined) => (id === null || id === undefined ? [] : [id]);

const namedByMessage = (message: Message): Named => ({ messages: [message.id], threads: [message.thread.id], people: present(message.contentState === "normal" ? message.author.id : message.authorId) });

const namedBy = (change: Change): Named => {
  const threads = present(addressOf(change)?.id);
  switch (change._tag) {
    case "MessageCreated":
      return namedByMessage(change.message);
    case "MessageEdited":
    case "MessageDeleted":
      return { messages: [change.messageId], threads, people: present(change.authorId) };
    case "ReactionAdded":
    case "ReactionRemoved":
      return { messages: [change.messageId], threads, people: present(change.userId) };
    case "ThreadUpdated":
    case "ThreadCleared":
    case "ThreadDeleted":
      return { threads };
    case "PersonUpdated":
      return { people: [change.person.id] };
    case "RowObserved":
    case "RowRemoved":
      return { rows: [{ kind: change.entity, id: change.key }] };
  }
};

const namedByAll = (named: ReadonlyArray<Named>): Named => ({
  messages: named.flatMap(({ messages = [] }) => messages),
  threads: named.flatMap(({ threads = [] }) => threads),
  people: named.flatMap(({ people = [] }) => people),
  rows: named.flatMap(({ rows = [] }) => rows),
});

const emptiedBy = (change: Change | undefined): Emptied | undefined => {
  if ((change?._tag !== "ThreadCleared" && change?._tag !== "ThreadDeleted") || ("keepsStarred" in change && change.keepsStarred === true)) return undefined;
  const through = boundIn(change);
  return through === null ? undefined : { thread: change.thread.id, through };
};

const boundsIn = (notes: ReadonlyArray<Note>): ReadonlyArray<Emptied> => [
  ...new Map(notes.flatMap((note) => (note._tag === "MarkerSaved" && note.marker.kind === "thread" && note.marker.through !== null ? [[note.marker.id, { thread: note.marker.id, through: note.marker.through }] as const] : []))).values(),
];

const settledLists = (lists: Taken["lists"]) => {
  const settled = new Map<string, Array<Taken["lists"][number]>>();
  for (const list of lists) {
    const key = JSON.stringify([list.kind, list.id]);
    if (list.files === null) settled.delete(key);
    else settled.set(key, [...(settled.get(key) ?? []), list]);
  }
  return [...settled.values()].flat();
};

type PartsOptions = Pick<IntakeOptions, "mirror" | "sql" | "partSize" | "betweenParts">;

const makeParts = ({ mirror, sql, partSize = mostChanges, betweenParts = Effect.yieldNow }: PartsOptions) => {
  const store = makeIntakeStore(sql);
  const asked = new Map<string, Asked>();

  const inPart = <A>(isCurrent: () => boolean, work: (part: Part) => Effect.Effect<A, unknown>) =>
    Effect.gen(function* () {
      const part: Part = { questions: asked, careful: 0 };
      const outcome = yield* mirror.atomically(Effect.suspend(() => (isCurrent() ? work(part) : Effect.fail(refused("replaced")))));
      for (const [request, question] of part.questions) {
        const before = asked.get(request);
        if (before !== undefined) asked.set(request, { ...before, ...question });
      }
      return outcome;
    });

  const committed = (batch: Omit<Batch, "source">) => Effect.flatMap(mirror.commit({ source, ...batch }), (outcome) => (outcome._tag === "Stale" ? Effect.fail(refused("batch")) : Effect.void));

  const save = (part: Part, { saved, changes, lists, gaps, notes, ended, leaving, posts }: Taken) =>
    Effect.gen(function* () {
      part.questions = saved.questions;
      if (leaving <= largeDeletion) part.careful += leaving;
      yield* store.keep(notes);
      yield* Effect.forEach(ended, store.end, { discard: true });
      if (changes.length > 0 || gaps.length > 0) yield* committed({ changes, gaps });
      if (posts.length > 0) yield* mirror.commit({ source: postSource, changes: posts });
      yield* Effect.forEach(settledLists(lists), (list) => store.saveFiles(list, list.files ?? []), { discard: true });
    });

  const savedAround = (part: Part, named: Named) => Effect.map(store.around(named), (around) => savedOf({ ...around, questions: part.questions }));

  const loses = (part: Part, threads: ReadonlyArray<string>, at: number) => (threads.length === 0 ? Effect.void : Effect.flatMap(savedAround(part, { threads }), (saved) => save(part, takeLostPosts(saved, new Set(threads), at))));

  const losesEnded = (part: Part, ended: ReadonlyArray<EndedPost>, at: number) => loses(part, ended.filter(({ isGapKnown }) => !isGapKnown).map(({ thread }) => thread), at);

  const write = (part: Part, taken: Taken) =>
    Effect.gen(function* () {
      const { emptied, joined, at } = taken;
      yield* save(part, taken);
      if (emptied.length > 0) yield* losesEnded(part, yield* store.closePostsIn(emptied), at);
      if (joined.length > 0) yield* losesEnded(part, yield* store.closePostsJoined(joined), at);
    });

  const isCut = (part: Part, leaving: number) => leaving <= largeDeletion && part.careful + leaving > mostCareful;

  const upTo = (part: Part, { thread, through }: Emptied, room: number) =>
    Effect.gen(function* () {
      const rows = yield* store.messagesIn({ thread, until: through, limit: room + 1 });
      const { entities, ...around } = yield* store.around({ threads: [thread] });
      const most = isCut(part, Math.min(rows.length, room)) ? Math.max(mostCareful - part.careful, 0) : room;
      return { held: { ...around, entities: [...entities, ...rows.slice(0, most)], questions: part.questions }, isLeft: rows.length > most, isTaken: rows.length === 0 || most > 0 };
    });

  const begun = ({ thread, through }: Emptied): Note => ({ _tag: "BoundBegun", thread, through });
  const applied = ({ thread, through }: Emptied): Note => ({ _tag: "BoundApplied", thread, through });

  const finishes = (part: Part, left: Emptied, most: number, at: number) =>
    Effect.gen(function* () {
      const { held, isLeft } = yield* upTo(part, left, most);
      const taken = applyBounds(savedOf({ ...held, markers: [{ kind: "thread", id: left.thread, removedAt: null, isUnsure: false, through: left.through }] }), at);
      yield* write(part, { ...taken, notes: [...taken.notes, isLeft ? begun(left) : applied(left)] });
      return { written: isLeft ? most : taken.changes.length, isLeft };
    });

  const finishesBounds = Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    for (const { id: thread, through } of yield* store.unfinishedBounds) {
      if (through === null) continue;
      while ((yield* inPart(always, (part) => finishes(part, { thread, through }, partSize, at))).isLeft) yield* betweenParts;
    }
  });

  return { store, asked, partSize, betweenParts, inPart, committed, savedAround, loses, losesEnded, write, isCut, upTo, begun, applied, finishes, finishesBounds };
};

export const finishesDeletions = (options: PartsOptions): Effect.Effect<void, unknown> => makeParts(options).finishesBounds.pipe(Effect.catchDefect(Effect.fail), Effect.tapError(failedInStore));

export const makeIntake = ({ account, mirror, sql, journal, ...options }: IntakeOptions): Intake => {
  const { store, asked, partSize, betweenParts, inPart, committed, savedAround, loses, losesEnded, write, isCut, upTo, begun, applied, finishes, finishesBounds } = makeParts({ mirror, sql, ...options });
  const oneAtATime = Semaphore.makeUnsafe(1).withPermit;
  let lostAt = 0;

  const answered = <A>(work: Effect.Effect<A, unknown>): Effect.Effect<A, IntakeRefused> =>
    work.pipe(
      Effect.catchDefect(Effect.fail),
      Effect.catch((error) => (error instanceof IntakeRefused ? Effect.fail(error) : Effect.andThen(failedInStore(error), Effect.fail(refused("store"))))),
    );

  const kindsWith = (delivery: Delivery) => account.capabilities.deliveries.filter((rule) => rule.delivery === delivery).flatMap(({ changeKinds }) => changeKinds);

  const empties = (part: Part, change: Change, bound: Emptied, most: number, arrival: Saving) =>
    Effect.gen(function* () {
      const { held, isLeft, isTaken } = yield* upTo(part, bound, most);
      if (!isTaken) return { written: most, isLeft: false, isTaken };
      const occurrences = yield* store.recorded(source, present(change.occurrence));
      const taken = takeChanges(account, savedOf({ ...held, occurrences }), [change], arrival);
      const isBound = taken.notes.some(({ _tag }) => _tag === "MarkerSaved");
      yield* write(part, { ...taken, notes: isBound ? [...taken.notes, isLeft ? begun(bound) : applied(bound)] : taken.notes });
      return { written: isBound && isLeft ? most : taken.changes.length, isLeft: isBound && isLeft, isTaken };
    });

  const takesNext = (part: Part, changes: ReadonlyArray<Change>, most: number, arrival: Saving) =>
    Effect.gen(function* () {
      const saved = yield* store.around(namedByAll(changes.map(namedBy)));
      const occurrences = yield* store.recorded(source, changes.flatMap(({ occurrence }) => present(occurrence)));
      const take = (mostLeaving?: number) => takeChanges(account, savedOf({ ...saved, occurrences, questions: part.questions }), changes, arrival, most, mostLeaving);
      const whole = take();
      const isTooMuch = isCut(part, whole.leaving);
      const { used, ...taken } = isTooMuch ? take(mostCareful - part.careful) : whole;
      yield* write(part, taken);
      return { used, written: isTooMuch ? most : taken.changes.length };
    });

  const saves = (changes: ReadonlyArray<Change>, arrival: Saving, { first = () => Effect.succeed(true), last }: { readonly first?: (part: Part) => Effect.Effect<boolean, unknown>; readonly last: (part: Part) => Effect.Effect<void, unknown> }) =>
    Effect.gen(function* () {
      let at = 0;
      let left: Emptied | undefined;
      const isDone = () => left === undefined && at >= changes.length;
      const next = (part: Part, room: number) =>
        Effect.gen(function* () {
          if (left !== undefined) {
            const { written, isLeft } = yield* finishes(part, left, room, arrival.at);
            if (!isLeft) left = undefined;
            return written;
          }
          const change = changes[at];
          const bound = emptiedBy(change);
          if (change !== undefined && bound !== undefined) {
            const { written, isLeft, isTaken } = yield* empties(part, change, bound, room, arrival);
            if (!isTaken) return written;
            if (isLeft) left = bound;
            at += 1;
            return Math.max(written, 1);
          }
          const some = changes.slice(at, at + room);
          const end = some.findIndex((one) => emptiedBy(one) !== undefined);
          const { used, written } = yield* takesNext(part, end < 0 ? some : some.slice(0, end), room, arrival);
          at += used;
          return Math.max(written, used);
        });
      let isFirst = true;
      do {
        if (!isFirst) yield* betweenParts;
        const goesOn = yield* inPart(arrival.isCurrent, (part) =>
          Effect.gen(function* () {
            if (isFirst && !(yield* first(part))) return false;
            let room = partSize;
            while (room > 0 && !isDone()) room -= yield* next(part, room);
            if (isDone()) yield* last(part);
            return true;
          }),
        );
        if (!goesOn) return;
        isFirst = false;
      } while (!isDone());
    });

  const batched = ({ source: from, request, changes, checkpoint }: News<"Batch">, isCurrent: () => boolean) =>
    Effect.gen(function* () {
      const arrival = { source: from, request, at: yield* Clock.currentTimeMillis, isCurrent };
      if (checkpoint === undefined) return yield* saves(changes, arrival, { last: () => Effect.void });
      const { scope, epoch, after, value } = checkpoint;
      let gaps: ReadonlyArray<SourceGap> = [];
      let predecessor: string | null = null;
      const first = (part: Part) =>
        Effect.gen(function* () {
          const saved = yield* savedCheckpoint(sql, { source, scope });
          predecessor = saved?.token ?? null;
          const isSameEpoch = saved === null || saved.epoch === epoch;
          if (after !== (isSameEpoch ? predecessor : null)) {
            if (isSameEpoch && value === predecessor) return false;
            return yield* refused("batch");
          }
          if (saved !== null && !isSameEpoch) {
            lostAt = Math.max(arrival.at, lostAt + 1);
            const lost = takeLoss(account, savedOf({ questions: part.questions }), kindsWith("checkpointed"), lostAt, { from: saved.token, epoch });
            gaps = lost.gaps;
            yield* write(part, { ...lost, gaps: [] });
          }
          return true;
        });
      return yield* saves(changes, arrival, { first, last: () => committed({ changes: [], gaps, checkpoint: { scope, epoch, token: value, predecessor } }) });
    });

  const aliased = (alias: Alias, isCurrent: () => boolean) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const { kind, from, to } = alias;
      let left: ReadonlyArray<Emptied> = [];
      const finishesNext = (part: Part, most: number) =>
        Effect.gen(function* () {
          for (let room = most; room > 0; ) {
            const [next, ...others] = left;
            if (next === undefined) return;
            const { written, isLeft } = yield* finishes(part, next, room, at);
            if (!isLeft) left = others;
            room -= Math.max(written, 1);
          }
        });
      yield* inPart(isCurrent, (part) =>
        Effect.gen(function* () {
          const saved = yield* savedAround(part, { messages: yield* store.joinedBy(alias), ...(kind === "thread" ? { threads: [from, to] } : {}), ...(kind === "person" ? { people: [from, to] } : {}) });
          const taken = takeAlias(saved, alias, at);
          yield* write(part, taken);
          left = boundsIn(taken.notes);
          yield* store.keep(left.map(begun));
          yield* finishesNext(part, partSize - taken.changes.length);
        }),
      );
      while (left.length > 0) {
        yield* betweenParts;
        yield* inPart(isCurrent, (part) => finishesNext(part, partSize));
      }
    });

  const lostBy = (news: News<"SyncGap">, isCurrent: () => boolean) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      yield* inPart(isCurrent, (part) => Effect.flatMap(savedAround(part, { threads: present(news.thread?.id) }), (saved) => write(part, takeGap(account, saved, news, at))));
    });

  const claims = (part: Part, request: string, coverage: Coverage | undefined) =>
    Effect.gen(function* () {
      const [question, record] = [part.questions.get(request), asked.get(request)];
      if (question === undefined || record === undefined || question.isInDoubt) return;
      if (coverage?.since === undefined || coverage.until === undefined || !coverage.covered.includes("text")) return;
      const start = DateTime.toEpochMillis(coverage.since);
      const end = Math.min(DateTime.toEpochMillis(coverage.until) + 1, record.at);
      if (start >= end) return;
      const { aliases } = yield* store.around({ threads: [question.thread] });
      const threads = [...new Set([question.thread, ...aliases.map(({ id }) => id)])];
      const held = yield* store.heldIn(threads, { since: coverage.since, until: DateTime.makeUnsafe(end - 1) });
      if (held.some(({ isReadable }) => !isReadable)) return;
      yield* committed({
        changes: [],
        coverage: threads.map(messageScope).map((scope) => ({ scope, entity: "message", kind: "searchable", start, end, fenceEpoch: record.fenceEpoch, members: held.filter((one) => one.scope === scope).map(({ id }) => id) })),
      });
    });

  const ends = (part: Part, request: string, answer: Answered, coverage: Coverage | undefined) => Effect.andThen(claims(part, request, coverage), store.answered(request, answer));

  const done = ({ request, more, coverage }: News<"HistoryDone">, isCurrent: () => boolean) =>
    Effect.gen(function* () {
      if (request === undefined) return;
      yield* inPart(isCurrent, (part) => ends(part, request, { reached: null, more, isDone: true }, coverage));
      asked.delete(request);
    });

  const opens = ({ id: request, thread, content }: PostRequest, isCurrent: () => boolean) =>
    Effect.gen(function* () {
      const askedAt = yield* Clock.currentTimeMillis;
      yield* inPart(isCurrent, () => store.openPost({ request, thread: thread.id, content: postContentOf(content), askedAt }));
    });

  const linked = (request: WriteRequestId, posted: Posted, isCurrent: () => boolean) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      yield* inPart(isCurrent, (part) =>
        Effect.gen(function* () {
          const content = yield* store.postContent(request, at - openFor);
          if (content === undefined) return;
          if (isForeign(posted.thread, account)) return yield* write(part, takeLoss(account, savedOf({ questions: part.questions }), ["MessageCreated"], at));
          const message = messageOfPost(posted, content);
          yield* write(part, takePost(yield* savedAround(part, namedByMessage(message)), message, at));
          yield* store.closePost(request);
        }),
      );
    });

  const settled = ({ _tag, request }: WriteOutcome) => {
    if (_tag === "Unknown") return Effect.void;
    return inPart(always, () => (_tag === "Rejected" ? store.closePost(request) : store.postSent(request)));
  };

  const lapsed = Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    yield* inPart(always, (part) => Effect.flatMap(store.closePostsUntil(at - openFor), (ended) => losesEnded(part, ended, at)));
  });

  const missesLinks = Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    yield* inPart(always, (part) => Effect.flatMap(store.postsWithoutLink, (threads) => loses(part, threads, at)));
  });

  const taken = (news: BridgeNews, isCurrent: () => boolean): Effect.Effect<void, unknown> => {
    switch (news._tag) {
      case "Batch":
        return lacksProof(news) ? Effect.fail(refused("batch")) : batched(news, isCurrent);
      case "HistoryDone":
        return done(news, isCurrent);
      case "SyncGap":
        return lostBy(news, isCurrent);
      case "AliasFound":
        return aliased(news.alias, isCurrent);
      case "PostLinked":
        return linked(news.request, news.posted, isCurrent);
      case "PostUpdated":
        return Effect.void;
    }
  };

  const visible = (messages: ReadonlyArray<Message>) =>
    mirror.atomically(
      Effect.map(store.around(namedByAll(messages.map(namedByMessage))), (around) => {
        const saved = savedOf(around);
        return messages.filter((message) => mayShow(saved, message)).map(withoutPlaces);
      }),
    );

  const marksOpen = Effect.gen(function* () {
    const early = kindsWith("acknowledged_early");
    if (early.length === 0) return;
    const at = yield* Clock.currentTimeMillis;
    yield* inPart(always, (part) => Effect.flatMap(store.markOpen, ({ wasOpen }) => (wasOpen ? write(part, takeLoss(account, savedOf({ questions: part.questions }), early, at)) : Effect.void)));
  });

  const begins = Effect.gen(function* () {
    asked.clear();
    yield* finishesBounds;
    yield* lapsed;
    yield* missesLinks;
    yield* marksOpen;
    return (yield* store.checkpoints(source)).map(({ scope, epoch, token }): Checkpoint => ({ scope, epoch, after: null, value: token }));
  });

  const asks = ({ id, thread, direction }: HistoryRequest, isCurrent: () => boolean) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const fenceEpoch = yield* journal.fenceOf(account.id, scopeFenceOf("message"));
      yield* inPart(isCurrent, () => store.asked({ request: id, thread: thread.id, direction }));
      asked.set(id, { thread: thread.id, isInDoubt: false, changed: [], at, fenceEpoch });
    });

  const paged = ({ id }: HistoryRequest, answer: Extract<HistoryAnswer, { readonly _tag: "Page" }>, isCurrent: () => boolean) =>
    Effect.gen(function* () {
      const { rows, reached = null, more, coverage } = answer;
      const at = yield* Clock.currentTimeMillis;
      yield* saves(rows.map((message): Change => ({ _tag: "MessageCreated", message })), { source: "history", request: id, at, isCurrent }, { last: (part) => ends(part, id, { reached, more, isDone: true }, coverage) });
      asked.delete(id);
      const shown: Array<Message> = [];
      for (let from = 0; from < rows.length; from += partSize) {
        if (from > 0) yield* betweenParts;
        shown.push(...(yield* visible(rows.slice(from, from + partSize))));
      }
      return { ...answer, rows: shown };
    });

  return {
    begins: oneAtATime(answered(begins)),
    takes: (news, isCurrent) => oneAtATime(answered(taken(news, isCurrent))),
    asks: (request, isCurrent) => answered(asks(request, isCurrent)),
    answers: (request, answer, isCurrent) => {
      if (answer === undefined) return Effect.sync(() => void asked.delete(request.id));
      return answer._tag === "Pending" ? Effect.succeed(answer) : oneAtATime(answered(paged(request, answer, isCurrent)));
    },
    shows: (message) => answered(Effect.map(visible([message]), ([shown]) => shown)),
    neverConnected: Effect.ignore(answered(store.unmarkOpen)),
    posts: (request, isCurrent) => answered(opens(request, isCurrent)),
    found: (request, posted, isCurrent) => oneAtATime(answered(linked(request, posted, isCurrent))),
    settles: (outcome) => answered(settled(outcome)),
    lapses: oneAtATime(answered(lapsed)),
  };
};
