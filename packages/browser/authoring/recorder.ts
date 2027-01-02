import { type Custodian, establish, memoryCustodian, redact } from "@ownmcp.dev/core/redact";
import { Clock, Deferred, Duration, Effect, Fiber, FiberSet, Option, PubSub, Result, Schema, type Scope as Lifetime, Semaphore } from "effect";
import { type BrowserFailure, NoAnswer } from "../errors.ts";
import { frameBudget } from "../framing.ts";
import type { Event, Generation } from "../supervisor.ts";
import { type ActionSeen, attribute, automaticOperation } from "./attribution.ts";
import { bodyLimits, hasMessages, kindOf, messagesIn, textIn, textOfBytes } from "./body.ts";
import { type Candidate, candidateOf } from "./candidates.ts";
import { makeCompared } from "./compared.ts";
import { type Asking, makeCookies } from "./cookies.ts";
import { answering, hearing } from "./entered.ts";
import { declaresBody, typeOf } from "./headers.ts";
import { heldIn, type Hop, isStreamed, makeHops, socketKind } from "./hops.ts";
import { makeMarks, markerOf, type Marks } from "./marks.ts";
import { credentialNames } from "./names.ts";
import { bareMessage, bareOf, batchesIn, type CookieObservation, type MessageObservation, type Observation, observing } from "./observation.ts";
import { type Keeps, makePosted } from "./posted.ts";
import { type Document, makeProofs } from "./proofs.ts";
import { framesIn, reportedTypes, unreported } from "./reported.ts";
import { makeRoom } from "./room.ts";
import { makeScope } from "./scope.ts";
import { makeStreams } from "./streams.ts";
import { type Earlier, makeTabs } from "./tabs.ts";
import { makeTaught, type Taught } from "./taught.ts";
import { typedText } from "./typed.ts";
import { endsPosted, readsPosted } from "./uploads.ts";

export type { ActionSeen, Evidence, Listener } from "./attribution.ts";
export type { ObservedBody } from "./body.ts";
export { makeTaught, type Masking, maskingOf, type StoredEntry, type Taught } from "./taught.ts";
export type { Candidate } from "./candidates.ts";
export { makeMarks, type Marks } from "./marks.ts";
export type { CookieObservation, MessageObservation, Observation } from "./observation.ts";

export interface Observed {
  readonly sockets: { readonly sent: number; readonly received: number };
  readonly excluded: number;
  readonly closed: "ended" | "lost";
  readonly cookies: "compared" | "unread";
}

export interface Receipt extends Observed {
  readonly hops: number;
  readonly unheard: number;
  readonly candidates: ReadonlyArray<Candidate>;
  readonly proposed?: number;
}

export interface Sink<E> {
  readonly request: (observation: Observation) => Effect.Effect<void, E>;
  readonly cookie: (cookie: CookieObservation) => Effect.Effect<void, E>;
  readonly message: (message: MessageObservation) => Effect.Effect<void, E>;
  readonly observed: (observed: Observed) => Effect.Effect<void, E>;
  readonly stopped: Effect.Effect<void>;
}

export interface RecorderOptions<E> {
  readonly generation: Pick<Generation, "call" | "events" | "ended">;
  readonly target: string;
  readonly navigates: boolean;
  readonly typed: ReadonlyArray<string>;
  readonly types?: boolean;
  readonly required: ReadonlyArray<string>;
  readonly custodians: Effect.Effect<ReadonlyArray<Custodian>>;
  readonly marks: Marks;
  readonly taught?: Taught;
  readonly sink: Sink<E>;
  readonly automatic?: boolean;
  readonly ceiling?: number;
}

export interface Recorder<E> {
  readonly frame: string;
  readonly loader: string;
  readonly held: Effect.Effect<number>;
  readonly end: (action: Omit<ActionSeen, "frame" | "loader">) => Effect.Effect<Receipt, E>;
}

const Attached = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));
const Tree = Schema.decodeUnknownEffect(Schema.Struct({ frameTree: Schema.Struct({ frame: Schema.Struct({ id: Schema.String, loaderId: Schema.String, url: Schema.optionalKey(Schema.String) }), childFrames: Schema.optionalKey(Schema.Array(Schema.Unknown)) }) }));
const Body = Schema.decodeUnknownOption(Schema.Struct({ body: Schema.String, base64Encoded: Schema.Boolean }));

const Detached = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }));
const Created = Schema.decodeUnknownOption(Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.Literal("page") }) }));
const Windowed = Schema.decodeUnknownOption(Schema.Struct({ windowId: Schema.Number }));
const Destroyed = Schema.decodeUnknownOption(Schema.Struct({ targetId: Schema.String }));

const goneIn = ({ method, params }: Event): string | undefined => {
  if (method === "Target.detachedFromTarget") return Option.getOrUndefined(Detached(params))?.sessionId;
  return method === "Target.targetDestroyed" ? Option.getOrUndefined(Destroyed(params))?.targetId : undefined;
};

const atOnce = 4;

const lastBodies = Duration.seconds(5);

const lastAnswer = Duration.seconds(2);

const lastFrames = Duration.seconds(5);

const lookAtCookies = Duration.millis(250);

const moreLooks = 2;

const allTries = Duration.seconds(3);

const lookAgain = Duration.millis(20);

const escapedSize = 6;

const envelope = 64 * 1024;

const own = "recording";

export const record = <E>(options: RecorderOptions<E>): Effect.Effect<Recorder<E>, BrowserFailure | Schema.SchemaError, Lifetime.Scope> =>
  Effect.gen(function* () {
    const { generation, target, navigates, typed, types = false, required, custodians, taught = makeTaught(), sink, automatic = automaticOperation, ceiling = frameBudget } = options;
    const { sessionId: session } = yield* Effect.flatMap(generation.call("Target.attachToTarget", { targetId: target, flatten: true }), Attached);
    yield* Effect.addFinalizer(() => Effect.ignore(generation.call("Target.detachFromTarget", { sessionId: session })));
    const events = yield* generation.events;
    yield* generation.call("Page.enable", {}, session);
    const { frameTree: before } = yield* Effect.flatMap(generation.call("Page.getFrameTree", {}, session), Tree);
    const { frame, childFrames = [] } = before;
    yield* PubSub.takeUpTo(events, Number.POSITIVE_INFINITY);

    const [bodies, entries, compared] = [makeRoom(bodyLimits.held), makeRoom(bodyLimits.entries), makeCompared()];
    const scope = makeScope({ session, frame: frame.id, loader: frame.loaderId, framed: childFrames.length > 0, navigates });
    const proofs = makeProofs(session);
    proofs.joins(session, { frame: frame.id, document: frame.loaderId, goesOn: navigates });
    const hops = makeHops(scope, { bodies, entries }, compared);
    const cookies = makeCookies(entries, session, compared.cookie);
    const answersFields = (of: string) => generation.call(answering.method, answering.params, of);
    const hearsFields = (of: string) => Effect.andThen(generation.call(hearing.method, hearing.params, of), answersFields(of));
    const streams = makeStreams((requestId, of) => generation.call("Network.streamResourceContent", { requestId }, of));
    const readsCookies = (event: Event) => Effect.map(Clock.currentTimeMillis, (now) => (scope.hears(event) ? cookies.see(event, now) : undefined));
    for (const [, origin = ""] of framesIn(before)) cookies.visits(origin);
    const listed = Effect.timeoutOrElse(generation.call("Storage.getCookies"), { duration: lastAnswer, orElse: () => Effect.fail(new NoAnswer({ method: "Storage.getCookies" })) });
    const looksAtCookies = (times: number) =>
      Effect.gen(function* () {
        const answer = yield* Effect.timeoutOption(Effect.option(Effect.retry(listed, { times })), allTries);
        cookies.look(Option.getOrUndefined(Option.flatten(answer)), yield* Clock.currentTimeMillis);
      });
    let isForgotten = false;
    const forgets = Effect.sync(() => {
      isForgotten = true;
      hops.stop();
      cookies.stop();
      streams.stop();
    });
    yield* Effect.addFinalizer(() => forgets);

    const requestCeiling = Math.floor((ceiling - envelope) / (escapedSize + 2));
    const replyCeiling = Math.floor((ceiling - envelope) / escapedSize);
    const watched = (of: string) => generation.call("Network.enable", { maxPostDataSize: Math.min(bodyLimits.decoded, requestCeiling), maxResourceBufferSize: 2 * bodyLimits.decoded, maxTotalBufferSize: 2 * bodyLimits.held }, of);

    const joining = (of: string, attaches: boolean, pauses: boolean) => generation.call("Target.setAutoAttach", { autoAttach: attaches, waitForDebuggerOnStart: pauses, flatten: true }, of);
    const joined = (of: string) => joining(of, true, true);
    const paused = new Set<string>();
    const goesOn = (of: string) => Effect.andThen(Effect.ignore(generation.call("Runtime.runIfWaitingForDebugger", {}, of)), Effect.sync(() => void paused.delete(of)));
    const exits = new Map<string, Deferred.Deferred<never, "gone">>();
    const exitOf = (id: string) => {
      const exit = exits.get(id) ?? Deferred.makeUnsafe<never, "gone">();
      exits.set(id, exit);
      return exit;
    };
    const leftBy = (event: Event) => Effect.sync(() => void Option.map(Option.fromUndefinedOr(goneIn(event)), (id) => Deferred.doneUnsafe(exitOf(id), Effect.fail("gone"))));
    const whileThere = <A, F, Needs>(id: string, answer: Effect.Effect<A, F, Needs>) => Effect.raceFirst(answer, Deferred.await(exitOf(id)));
    const silent = new Set<string>();
    const inTime = <A, F>(of: string, answer: Effect.Effect<A, F>) =>
      Effect.suspend(() => Effect.timeoutOrElse(whileThere(of, answer), { duration: silent.has(of) ? Duration.zero : lastAnswer, orElse: () => Effect.andThen(Effect.sync(() => void silent.add(of)), Effect.fail("silent" as const)) }));
    const atMost = <A, F>(of: string, answer: Effect.Effect<A, F>) => Effect.isSuccess(inTime(of, answer));
    const answers = (of: string) => atMost(of, generation.call("Runtime.evaluate", { expression: "0" }, of));
    const prerenders = (of: string) => generation.call("Preload.enable", {}, of);
    const opens = (of: string) => Effect.all([generation.call("Page.enable", {}, of), prerenders(of), hearsFields(of)], { discard: true });
    const documentOf = (of: string): Effect.Effect<Document | undefined, BrowserFailure | Schema.SchemaError> =>
      proofs.hasDocument(of) ? Effect.map(Effect.flatMap(generation.call("Page.getFrameTree", {}, of), Tree), ({ frameTree }) => {
          for (const [id, origin] of framesIn(frameTree)) {
            frames.set(id, origin);
            if (of === session) cookies.visits(origin ?? "");
          }
          return { loader: frameTree.frame.loaderId, url: frameTree.frame.url ?? "" };
        }) : Effect.succeed(undefined);
    const [frames, reported] = [new Map<string, string | undefined>([[frame.id, undefined]]), new Map<string, string>()];
    let skipped = 0;
    const counted = (event: Event) => {
      if (event.skipped === true && scope.hears(event)) skipped += 1;
    };
    const heard = (of: string) =>
      Effect.map(Effect.all([watched(of), joined(of), proofs.hasDocument(of) ? opens(of) : Effect.void, documentOf(of), goesOn(of)], { concurrency: 5, mode: "result" }), ([network, others, pages, document]) => {
        if ([network, others, pages].every(Result.isSuccess) && Result.isSuccess(document)) proofs.answers(of, document.success);
        else proofs.fails(of);
      });

    const work = yield* FiberSet.make();
    const unplaced = new Set<string>();
    const followsWindows = (event: Event) =>
      Effect.gen(function* () {
        if (!scope.hears(event)) return;
        const opened = event.method === "Target.targetCreated" ? Option.getOrUndefined(Created(event.params))?.targetInfo.targetId : undefined;
        const closed = event.method === "Target.targetDestroyed" ? Option.getOrUndefined(Destroyed(event.params))?.targetId : undefined;
        if (closed !== undefined && !unplaced.delete(closed) && unplaced.size === 0) cookies.closes(closed, yield* Clock.currentTimeMillis);
        if (opened === undefined) return;
        unplaced.add(opened);
        yield* FiberSet.run(
          work,
          Effect.map(Effect.option(whileThere(opened, generation.call("Browser.getWindowForTarget", { targetId: opened }))), (found) => {
            if (unplaced.delete(opened) && Option.isSome(Option.flatMap(found, Windowed))) cookies.opens(opened);
          }),
        );
      });
    const hearsAgain = (of: string) => Effect.catch(answersFields(of), () => Effect.sync(() => proofs.fails(of)));
    const followsFields = (event: Event) =>
      Effect.suspend(() => {
        if (!scope.hears(event)) return Effect.void;
        taught.entered.see(event);
        return event.method === "Page.frameNavigated" && event.sessionId !== undefined ? FiberSet.run(work, hearsAgain(event.sessionId)) : Effect.void;
      });
    const lane = yield* Semaphore.make(atOnce);
    const posted = makePosted({
      ask: (requestId, of) =>
        Effect.catchIf(whileThere(of ?? session, generation.call("Network.getRequestPostData", { requestId }, of)), (failure) => failure === "gone", () => Effect.fail(new NoAnswer({ method: "Network.getRequestPostData" }))),
      sessionOf: (of) => [...reported].findLast(([, shown]) => shown === of)?.[0],
      learn: compared.posted,
      document: scope.document,
    });
    const keepsIn = (hop: Hop | undefined): Keeps | undefined =>
      hop === undefined
        ? undefined
        : (body) => {
            if (hops.list()[hop.reference - 1] !== hop) return;
            if (body === "tooLarge") hop.sent = { state: "overLimit" };
            else readsPosted(hop, body, (text) => heldIn(bodies, text));
          };
    const reads = (event: Event) =>
      Effect.suspend(() => {
        const read = scope.hears(event) ? posted.see(event, keepsIn(hops.openAt(event))) : undefined;
        return read === undefined ? Effect.void : Effect.asVoid(FiberSet.run(work, read));
      });

    const fetched = (hop: Hop) =>
      Effect.gen(function* () {
        const size = hop.size ?? 0;
        if (size > bodyLimits.decoded) {
          hop.received = { state: "overLimit" };
          return;
        }
        const streamed = yield* streams.whole(hop.session, hop.request, size);
        const reply = streamed === undefined ? Option.getOrUndefined(Body(yield* generation.call("Network.getResponseBody", { requestId: hop.request }, hop.session))) : undefined;
        if ((streamed === undefined && reply === undefined) || hops.list()[hop.reference - 1] !== hop) return;
        const text = reply === undefined ? streamed && textOfBytes(streamed) : textIn(reply.body, reply.base64Encoded);
        if (streamed !== undefined) hop.streamed = true;
        if (text === undefined) hop.received = { state: kindOf(typeOf(hop.answered)) === "bytes" ? "unsupported" : "invalid" };
        else if (text !== "") hop.received = heldIn(bodies, text);
        else if (!declaresBody(hop.answered)) hop.received = { state: "absent" };
      }).pipe(lane.withPermits(1), Effect.ignore);

    const { sessionId: watcher } = yield* Effect.flatMap(generation.call("Target.attachToBrowserTarget"), Attached);
    yield* Effect.addFinalizer(() => Effect.ignore(generation.call("Target.detachFromTarget", { sessionId: watcher })));
    scope.follow(watcher);
    const tabs = makeTabs(target, watcher, scope.hears);
    const listening = new Set([session]);
    const attached: Array<string> = [];
    yield* Effect.addFinalizer(() => Effect.forEach(attached, (sessionId) => Effect.ignore(generation.call("Target.detachFromTarget", { sessionId })), { discard: true }));

    const followed = ({ targetId, isTab }: Earlier) =>
      Effect.gen(function* () {
        const { sessionId } = yield* Effect.flatMap(generation.call("Target.attachToTarget", { targetId, flatten: true }), Attached);
        attached.push(sessionId);
        listening.add(sessionId);
        proofs.forget(targetId);
        proofs.joins(sessionId, { frame: isTab ? targetId : undefined, isApart: true });
        scope.follow(sessionId);
        yield* heard(sessionId);
      }).pipe(Effect.catch(() => Effect.sync(() => proofs.fails(targetId))));

    const seen = (event: Event) =>
      Effect.gen(function* () {
        counted(event);
        const other = scope.see(event);
        proofs.see(event);
        if (other !== undefined) paused.add(other.session);
        if (other?.target !== undefined) reported.set(other.session, other.target);
        if (other?.asks === false) yield* FiberSet.run(work, goesOn(other.session));
        else if (other !== undefined) {
          listening.add(other.session);
          proofs.joins(other.session, { ...other, parent: event.sessionId });
          yield* FiberSet.run(work, Effect.ignore(whileThere(other.session, heard(other.session))));
        }
        tabs.see(event);
        yield* leftBy(event);
        yield* readsCookies(event);
        yield* followsWindows(event);
        yield* followsFields(event);
        const finished = hops.see(event, yield* Clock.currentTimeMillis);
        yield* reads(event);
        yield* streamed(event);
        if (finished !== undefined) yield* FiberSet.run(work, fetched(finished));
      });

    const followedHops = new WeakSet<Hop>();
    const streamed = (event: Event) =>
      Effect.gen(function* () {
        if (event.method === "Network.dataReceived") streams.see(event);
        else if (event.method !== "Network.responseReceived") return;
        const hop = hops.openAt(event);
        if (hop === undefined || followedHops.has(hop) || !isStreamed(hop)) return;
        if (!hasMessages(typeOf(hop.answered)) && (hop.size ?? 0) <= replyCeiling) return;
        followedHops.add(hop);
        const asks = streams.begins(event);
        if (asks !== undefined) yield* FiberSet.run(work, asks);
      });

    const keepsMessages = () => {
      for (const hop of hops.list()) {
        const bytes = hop.received.state === "incomplete" ? streams.soFar(hop.session, hop.request) : undefined;
        const text = bytes === undefined ? undefined : messagesIn(bytes, typeOf(hop.answered));
        if (text === undefined || text === "") continue;
        const held = heldIn(bodies, text);
        hop.streamed = true;
        hop.received = held.state === "held" ? { ...held, isPart: true } : held;
      }
    };

    const waiting = PubSub.takeUpTo(events, Number.POSITIVE_INFINITY);
    const caughtUp = Effect.flatMap(waiting, Effect.forEach(seen, { discard: true }));

    const meanwhile = <A>(handled: Effect.Effect<unknown>, awaited: Effect.Effect<A>) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(awaited);
        while (fiber.pollUnsafe() === undefined) {
          yield* Effect.timeoutOption(Fiber.await(fiber), lookAgain);
          yield* handled;
        }
        return yield* Fiber.join(fiber);
      });
    const soFar = (within: Duration.Duration) => Effect.suspend(() => Effect.timeoutOption(Fiber.awaitAll([...work]), within));

    let answered: ReadonlySet<string> = new Set();
    const overheard = (event: Event) =>
      Effect.gen(function* () {
        counted(event);
        const other = scope.see(event);
        proofs.see(event);
        yield* readsCookies(event);
        yield* followsWindows(event);
        yield* followsFields(event);
        hops.overhear(event);
        tabs.see(event);
        yield* leftBy(event);
        yield* reads(event);
        if (other === undefined) return;
        if (other.target !== undefined) reported.set(other.session, other.target);
        if (other.asks && (other.wasPaused ? !answered.has(event.sessionId ?? "") : !proofs.isOfPageBefore(other.target))) proofs.joins(other.session, { parent: event.sessionId });
        paused.add(other.session);
        yield* FiberSet.run(work, goesOn(other.session));
      });
    const lastEvents = Effect.flatMap(waiting, Effect.forEach(overheard, { discard: true }));

    let [isLeft, missing] = [false, 0];
    const lastWord = (of: string) =>
      inTime(of, Effect.andThen(Effect.catchTag(joining(of, true, false), "Refused", () => Effect.void), Effect.andThen(generation.call("Runtime.evaluate", { expression: "0" }, of), documentOf(of)))).pipe(
        Effect.map((document) => proofs.ends(of, document)),
        Effect.ignore,
      );
    const leaves = Effect.gen(function* () {
      if (isLeft) return;
      yield* FiberSet.clear(work);
      yield* meanwhile(lastEvents, Effect.forEach([...listening], lastWord, { concurrency: "unbounded", discard: true }));
      yield* lastEvents;
      const listed = yield* Effect.option(inTime("", generation.call("Target.getTargets", { filter: reportedTypes })));
      yield* lastEvents;
      yield* meanwhile(lastEvents, soFar(lastAnswer));
      missing = proofs.missing() + (Option.isSome(listed) ? unreported(listed.value, { frames, targets: new Set([target, ...reported.values()]), counts: tabs.knows }) : 1);
      yield* Effect.forEach([...paused], (of) => atMost(of, goesOn(of)), { concurrency: "unbounded", discard: true });
      yield* Effect.forEach([session, ...attached], (of) => atMost(of, joining(of, false, false)), { concurrency: "unbounded", discard: true });
      isLeft = true;
    });
    yield* Effect.addFinalizer(() => Effect.flatMap(Effect.forkDetach(leaves), Fiber.await));

    yield* generation.call("Target.setDiscoverTargets", { discover: true, filter: [{ type: "page" }, { type: "shared_worker" }] }, watcher);
    yield* caughtUp;
    for (const before of tabs.begin()) {
      proofs.joins(before.targetId, {});
      yield* FiberSet.run(work, Effect.ignore(whileThere(before.targetId, followed(before))));
    }
    yield* joined(session);
    yield* prerenders(session);
    yield* caughtUp;
    const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(lastAnswer);
    while (proofs.awaits() && (yield* Clock.currentTimeMillis) < until) {
      yield* Effect.sleep(lookAgain);
      yield* caughtUp;
    }
    proofs.begin();
    yield* Effect.all([watched(session), hearsFields(session)], { discard: true });
    yield* looksAtCookies(moreLooks);

    const looking = yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(lookAtCookies), looksAtCookies(0))));
    const loop = yield* Effect.forkScoped(Effect.forever(Effect.flatMap(PubSub.take(events), seen)));
    yield* Effect.forkScoped(
      Effect.andThen(
        generation.ended,
        Effect.sync(() => {
          scope.close();
          proofs.fails(session);
        }),
      ),
    );
    yield* Effect.forkScoped(Effect.andThen(sink.stopped, forgets));

    const settled = Effect.gen(function* () {
      yield* Fiber.interrupt(loop);
      yield* caughtUp;
      answered = new Set(yield* meanwhile(caughtUp, Effect.filter([...listening], answers, { concurrency: "unbounded" })));
      yield* caughtUp;
      yield* meanwhile(lastEvents, soFar(lastBodies));
      yield* leaves;
      yield* Fiber.interrupt(looking);
      yield* looksAtCookies(moreLooks);
      const isCaughtUp = yield* Effect.match(generation.call("Browser.getVersion", undefined, undefined, lastFrames), { onFailure: ({ _tag }) => _tag !== "NoAnswer", onSuccess: () => true });
      yield* lastEvents;
      yield* soFar(lastAnswer);
      return missing + posted.missing() + tabs.unheard() + skipped + (isCaughtUp ? 0 : 1) + (cookies.isRead() ? 0 : 1);
    });

    const established = (isLost: boolean) => Effect.gen(function* () {
      const learnt = yield* compared.credentials(hops.list(), hops.messages());
      taught.reads(!isForgotten && cookies.isRead());
      const guarded = cookies.guarded();
      if (learnt === undefined || guarded === undefined) {
        if (!isForgotten) taught.misses();
        return undefined;
      }
      const held = new Set(guarded);
      taught.add({ credentials: [...learnt.credentials, ...guarded.map((value) => ({ value, identified: true }))], isNamed: (value) => held.has(value) || learnt.isNamed(value) });
      const known = taught.learnt(isLost);
      if (known === undefined) return undefined;
      const comparison = yield* establish([own, ...required], [memoryCustodian(own, known.credentials), ...(yield* custodians)]);
      if (comparison._tag === "Unavailable") return undefined;
      const marks = isLost ? makeMarks() : options.marks;
      const marker = markerOf(marks, known.isNamed);
      const masked = yield* Effect.orElseSucceed(Effect.forEach(typed, (text) => redact(text, comparison, credentialNames, marker)), () => undefined);
      return masked === undefined ? undefined : observing({ comparison, marker, marks, typed: taught.entered.hides(typedText([typed, masked], types ? typed.length : undefined)), cookies });
    });

    const isBefore = ({ source, loader, document }: Hop) => scope.document() !== frame.loaderId && (source === "page" ? loader : document) !== scope.document();

    const end = (action: Omit<ActionSeen, "frame" | "loader">) =>
      Effect.gen(function* () {
        const missed = yield* settled;
        keepsMessages();
        const list = [...hops.list()];
        for (const hop of list) {
          const replaced = endsPosted(hop);
          if (replaced !== undefined) yield* compared.posted(replaced);
        }
        const positions = batchesIn(list);
        const { evidence, proposed } = attribute(list, positions, { ...action, frame: frame.id, loader: frame.loaderId }, automatic);
        const isLost = missed > 0;
        if (isLost) cookies.misses();
        const observe = yield* established(isLost);
        const placeOf = ({ session, request, occurrence }: Asking) => JSON.stringify([session, request, occurrence]);
        const references = new Map(list.map((hop) => [placeOf(hop), hop.reference]));
        const changes = observe === undefined ? [] : yield* Effect.forEach(cookies.list(), ({ asking, ...seen }) => observe.cookie(seen, asking === undefined ? undefined : references.get(placeOf(asking)), isLost));
        const changed = Map.groupBy(changes, ({ request }) => request);
        const keeps = (reference: number | undefined) => Effect.forEach(changed.get(reference) ?? [], sink.cookie, { discard: true });
        const candidates: Array<Candidate> = [];
        for (const hop of list) {
          const label = evidence.get(hop.reference) ?? "unlinked";
          const bare = Effect.sync(() => bareOf(hop, label));
          const observation = yield* observe === undefined || hop.address === "" || (isBefore(hop) && !isLost) ? bare : Effect.catchTag(isLost ? observe.outlined(hop, label) : observe.request(hop, label, positions.get(hop.reference)), "CustodianUnavailable", () => bare);
          yield* sink.request(observation);
          yield* keeps(hop.reference);
          if (hop.type !== socketKind) candidates.push(candidateOf(isLost ? bareOf(hop, label) : observation));
        }
        for (const message of hops.messages()) {
          const bare = Effect.sync(() => bareMessage(message));
          const isOlder = scope.document() !== frame.loaderId && message.document !== scope.document();
          yield* sink.message(yield* observe === undefined || (isOlder && !isLost) ? bare : Effect.catchTag(observe.message(message, isLost), "CustodianUnavailable", () => bare));
        }
        yield* keeps(undefined);
        const observed: Observed = { sockets: { ...hops.sockets() }, excluded: hops.excluded() + cookies.dropped(), closed: isLost ? "lost" : "ended", cookies: observe !== undefined && cookies.isCompared() ? "compared" : "unread" };
        yield* sink.observed(observed);
        return { ...observed, hops: list.length, unheard: missed, candidates, ...(proposed === undefined ? {} : { proposed }) };
      }).pipe(Effect.ensuring(forgets));

    return { frame: frame.id, loader: frame.loaderId, held: Effect.sync(() => bodies.used() + entries.used() + compared.used() + streams.used()), end };
  });
