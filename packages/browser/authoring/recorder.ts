import { type Custodian, establish, memoryCustodian, redact } from "@ownmcp.dev/core/redact";
import { Deferred, Duration, Effect, Fiber, FiberSet, Option, PubSub, Schema, type Scope as Lifetime, Semaphore } from "effect";
import type { BrowserFailure } from "../errors.ts";
import { frameBudget } from "../framing.ts";
import type { Event, Generation } from "../supervisor.ts";
import { type ActionSeen, attribute, automaticOperation } from "./attribution.ts";
import { bodyLimits, textIn } from "./body.ts";
import { type Candidate, candidateOf } from "./candidates.ts";
import { makeCompared } from "./compared.ts";
import { declaresBody } from "./headers.ts";
import { heldIn, type Hop, makeHops } from "./hops.ts";
import { markerOf, type Marks } from "./marks.ts";
import { credentialNames } from "./names.ts";
import { bareOf, batchesIn, type Observation, observing } from "./observation.ts";
import { makeRoom } from "./room.ts";
import { type Closed, makeScope } from "./scope.ts";
import { makeTabs } from "./tabs.ts";
import { typedText } from "./typed.ts";

export type { ActionSeen, Evidence, Listener } from "./attribution.ts";
export type { ObservedBody } from "./body.ts";
export type { Candidate } from "./candidates.ts";
export { makeMarks, type Marks } from "./marks.ts";
export type { Observation } from "./observation.ts";

export interface Observed {
  readonly sockets: { readonly sent: number; readonly received: number };
  readonly excluded: number;
  readonly closed: "ended" | Closed;
}

export interface Receipt extends Observed {
  readonly hops: number;
  readonly unheard: number;
  readonly candidates: ReadonlyArray<Candidate>;
  readonly proposed?: number;
}

export interface Sink<E> {
  readonly request: (observation: Observation) => Effect.Effect<void, E>;
  readonly observed: (observed: Observed) => Effect.Effect<void, E>;
  readonly stopped: Effect.Effect<void>;
}

export interface RecorderOptions<E> {
  readonly generation: Pick<Generation, "call" | "events" | "ended">;
  readonly target: string;
  readonly navigates: boolean;
  readonly typed: ReadonlyArray<string>;
  readonly required: ReadonlyArray<string>;
  readonly custodians: Effect.Effect<ReadonlyArray<Custodian>>;
  readonly marks: Marks;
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
const Tree = Schema.decodeUnknownEffect(Schema.Struct({ frameTree: Schema.Struct({ frame: Schema.Struct({ id: Schema.String, loaderId: Schema.String }), childFrames: Schema.optionalKey(Schema.Array(Schema.Unknown)) }) }));
const Body = Schema.decodeUnknownOption(Schema.Struct({ body: Schema.String, base64Encoded: Schema.Boolean }));

const Detached = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }));
const Destroyed = Schema.decodeUnknownOption(Schema.Struct({ targetId: Schema.String }));

const goneIn = ({ method, params }: Event): string | undefined => {
  if (method === "Target.detachedFromTarget") return Option.getOrUndefined(Detached(params))?.sessionId;
  return method === "Target.targetDestroyed" ? Option.getOrUndefined(Destroyed(params))?.targetId : undefined;
};

const atOnce = 4;

const lastBodies = Duration.seconds(5);

const endedSession = "Session with given id not found.";

const lastAnswer = Duration.seconds(2);

const lastFrames = Duration.seconds(5);

const lookAgain = Duration.millis(20);

const looks = 50;

const escapedSize = 6;

const envelope = 64 * 1024;

const own = "recording";

export const record = <E>(options: RecorderOptions<E>): Effect.Effect<Recorder<E>, BrowserFailure | Schema.SchemaError, Lifetime.Scope> =>
  Effect.gen(function* () {
    const { generation, target, navigates, typed, required, custodians, marks, sink, automatic = automaticOperation, ceiling = frameBudget } = options;
    const { sessionId: session } = yield* Effect.flatMap(generation.call("Target.attachToTarget", { targetId: target, flatten: true }), Attached);
    yield* Effect.addFinalizer(() => Effect.ignore(generation.call("Target.detachFromTarget", { sessionId: session })));
    const events = yield* generation.events;
    yield* generation.call("Page.enable", {}, session);
    const { frame, childFrames = [] } = (yield* Effect.flatMap(generation.call("Page.getFrameTree", {}, session), Tree)).frameTree;
    yield* PubSub.takeUpTo(events, Number.POSITIVE_INFINITY);

    const [bodies, entries, compared] = [makeRoom(bodyLimits.held), makeRoom(bodyLimits.entries), makeCompared()];
    const scope = makeScope({ session, frame: frame.id, loader: frame.loaderId, framed: childFrames.length > 0, navigates });
    const hops = makeHops(scope, { bodies, entries }, compared);
    yield* Effect.addFinalizer(() => Effect.sync(hops.clear));

    const responseCeiling = Math.floor((ceiling - envelope) / escapedSize);
    const requestCeiling = Math.floor((ceiling - envelope) / (escapedSize + 2));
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
    const atMost = <A, F>(of: string, answer: Effect.Effect<A, F>) => Effect.isSuccess(Effect.timeout(whileThere(of, answer), lastAnswer));
    const answers = (of: string) => atMost(of, generation.call("Runtime.evaluate", { expression: "0" }, of));
    const opens = (of: string) => generation.call("Page.enable", {}, of);
    const unheard = new Set<string>();
    let skipped = 0;
    const counted = (event: Event) => {
      if (event.skipped === true && scope.hears(event)) skipped += 1;
    };
    const heard = (of: string) =>
      Effect.map(Effect.all([Effect.isSuccess(watched(of)), Effect.isSuccess(joined(of)), Effect.ignore(opens(of)), goesOn(of)], { concurrency: 4 }), ([isWatched, isJoined]) => {
        if (isWatched && isJoined) unheard.delete(of);
      });

    const work = yield* FiberSet.make();
    const lane = yield* Semaphore.make(atOnce);

    const fetched = (hop: Hop) =>
      Effect.gen(function* () {
        if (hop.size > bodyLimits.decoded) {
          hop.received = { state: "overLimit" };
          return;
        }
        if (hop.size > responseCeiling) return;
        const reply = Option.getOrUndefined(Body(yield* generation.call("Network.getResponseBody", { requestId: hop.request }, hop.session)));
        if (reply === undefined || hops.list()[hop.reference - 1] !== hop) return;
        const { body, base64Encoded } = reply;
        const text = textIn(body, base64Encoded);
        if (text === undefined) hop.received = { state: "invalid" };
        else if (text !== "") hop.received = heldIn(bodies, text);
        else if (!declaresBody(hop.answered)) hop.received = { state: "absent" };
      }).pipe(lane.withPermits(1), Effect.ignore);

    const { sessionId: watcher } = yield* Effect.flatMap(generation.call("Target.attachToBrowserTarget"), Attached);
    yield* Effect.addFinalizer(() => Effect.ignore(generation.call("Target.detachFromTarget", { sessionId: watcher })));
    const tabs = makeTabs(target, watcher, scope.hears);
    const listening = new Set([session]);
    const attached: Array<string> = [];
    yield* Effect.addFinalizer(() => Effect.forEach(attached, (sessionId) => Effect.ignore(generation.call("Target.detachFromTarget", { sessionId })), { discard: true }));

    const followed = (targetId: string) =>
      Effect.gen(function* () {
        const { sessionId } = yield* Effect.flatMap(generation.call("Target.attachToTarget", { targetId, flatten: true }), Attached);
        attached.push(sessionId);
        listening.add(sessionId);
        scope.follow(sessionId);
        yield* Effect.all([watched(sessionId), joined(sessionId), opens(sessionId)], { concurrency: 3, discard: true });
        tabs.hear(targetId);
      }).pipe(Effect.ignore);

    const seen = (event: Event) =>
      Effect.gen(function* () {
        counted(event);
        const other = scope.see(event);
        if (other !== undefined) paused.add(other.session);
        if (other?.asks === false) yield* FiberSet.run(work, goesOn(other.session));
        else if (other !== undefined) {
          listening.add(other.session);
          unheard.add(other.session);
          yield* FiberSet.run(work, Effect.ignore(whileThere(other.session, heard(other.session))));
        }
        for (const opened of tabs.see(event)) yield* FiberSet.run(work, Effect.ignore(whileThere(opened, followed(opened))));
        yield* leftBy(event);
        const finished = hops.see(event);
        if (finished !== undefined) yield* FiberSet.run(work, fetched(finished));
      });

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
    const joinedAll = Effect.timeoutOption(FiberSet.awaitEmpty(work), lastBodies);
    const joinedSoFar = Effect.suspend(() => Effect.timeoutOption(Fiber.awaitAll([...work]), lastBodies));

    let answered: ReadonlySet<string> = new Set();
    const overheard = (event: Event) =>
      Effect.gen(function* () {
        counted(event);
        const other = scope.see(event);
        hops.overhear(event);
        tabs.see(event);
        yield* leftBy(event);
        if (other === undefined) return;
        if (other.asks && !answered.has(event.sessionId ?? "")) unheard.add(other.session);
        paused.add(other.session);
        yield* FiberSet.run(work, goesOn(other.session));
      });
    const lastEvents = Effect.flatMap(waiting, Effect.forEach(overheard, { discard: true }));

    let isLeft = false;
    const lastWord = (of: string) =>
      whileThere(of, Effect.andThen(Effect.catchTag(joining(of, true, false), "Refused", () => Effect.void), generation.call("Runtime.evaluate", { expression: "0" }, of))).pipe(
        Effect.catchIf((failure) => failure === "gone" || (failure._tag === "Refused" && failure.detail === endedSession), () => Effect.void),
        Effect.timeout(lastAnswer),
        Effect.catch(() => Effect.sync(() => void unheard.add(of))),
      );
    const leaves = Effect.gen(function* () {
      if (isLeft) return;
      yield* FiberSet.clear(work);
      yield* meanwhile(lastEvents, Effect.forEach([...listening], lastWord, { concurrency: "unbounded", discard: true }));
      yield* lastEvents;
      yield* Effect.forEach([...paused], (of) => atMost(of, goesOn(of)), { concurrency: "unbounded", discard: true });
      yield* Effect.forEach([session, ...attached], (of) => atMost(of, joining(of, false, false)), { concurrency: "unbounded", discard: true });
      isLeft = true;
    });
    yield* Effect.addFinalizer(() => Effect.flatMap(Effect.forkDetach(leaves), Fiber.await));

    yield* generation.call("Target.setDiscoverTargets", { discover: true, filter: [{ type: "page" }] }, watcher);
    yield* caughtUp;
    yield* meanwhile(caughtUp, joinedAll);
    tabs.begin();

    const loop = yield* Effect.forkScoped(Effect.forever(Effect.flatMap(PubSub.take(events), seen)));
    yield* Effect.forkScoped(Effect.andThen(generation.ended, Effect.sync(scope.lose)));
    yield* Effect.forkScoped(Effect.andThen(sink.stopped, Effect.sync(hops.stop)));
    yield* watched(session);
    yield* joined(session);

    const settled = Effect.gen(function* () {
      yield* Fiber.interrupt(loop);
      yield* caughtUp;
      answered = new Set(yield* meanwhile(caughtUp, Effect.filter([...listening], answers, { concurrency: "unbounded" })));
      yield* caughtUp;
      if (tabs.awaits()) yield* Effect.repeat(Effect.andThen(Effect.sleep(lookAgain), caughtUp), { while: tabs.awaits, times: looks });
      const closed: Observed["closed"] = scope.closed() ?? "ended";
      yield* meanwhile(lastEvents, joinedSoFar);
      yield* leaves;
      const isCaughtUp = yield* Effect.match(generation.call("Browser.getVersion", undefined, undefined, lastFrames), { onFailure: ({ _tag }) => _tag !== "NoAnswer", onSuccess: () => true });
      yield* lastEvents;
      const missed = unheard.size + tabs.unheard(answered) + skipped + (isCaughtUp ? 0 : 1);
      return { closed: missed > 0 ? ("lost" as const) : closed, unheard: missed };
    });

    const established = Effect.gen(function* () {
      const learnt = yield* compared.credentials(hops.list());
      if (learnt === undefined) return undefined;
      const comparison = yield* establish([own, ...required], [memoryCustodian(own, learnt.credentials), ...(yield* custodians)]);
      if (comparison._tag === "Unavailable") return undefined;
      const marker = markerOf(marks, learnt.isNamed);
      const masked = yield* Effect.orElseSucceed(Effect.forEach(typed, (text) => redact(text, comparison, credentialNames, marker)), () => undefined);
      return masked === undefined ? undefined : observing({ comparison, marker, marks, typed: typedText([typed, masked]) });
    });

    const end = (action: Omit<ActionSeen, "frame" | "loader">) =>
      Effect.gen(function* () {
        const { closed, unheard: missed } = yield* settled;
        const list = [...hops.list()];
        const positions = batchesIn(list);
        const { evidence, proposed } = attribute(list, positions, { ...action, frame: frame.id, loader: frame.loaderId }, automatic);
        const observe = missed > 0 ? undefined : yield* established;
        const candidates: Array<Candidate> = [];
        for (const hop of list) {
          const label = evidence.get(hop.reference) ?? "unlinked";
          const bare = Effect.sync(() => bareOf(hop, label));
          const observation = yield* observe === undefined ? bare : Effect.catchTag(observe(hop, label, positions.get(hop.reference)), "CustodianUnavailable", () => bare);
          yield* sink.request(observation);
          candidates.push(candidateOf(observation));
        }
        const observed: Observed = { sockets: { ...hops.sockets() }, excluded: hops.excluded(), closed };
        yield* sink.observed(observed);
        return { ...observed, hops: list.length, unheard: missed, candidates, ...(proposed === undefined ? {} : { proposed }) };
      }).pipe(Effect.ensuring(Effect.sync(hops.clear)));

    return { frame: frame.id, loader: frame.loaderId, held: Effect.sync(() => bodies.used() + entries.used() + compared.used()), end };
  });
