import { type AskedWait, type AuthorCause, mostDialogs, type PageChange, type PageDialog } from "@ownmcp.dev/contracts/authoring";
import { asksToWait, cooldownUntil } from "@ownmcp.dev/core/dispatcher";
import type { Cooldown } from "@ownmcp.dev/core/executor";
import { Clock, Deferred, Duration, Effect, Fiber, FiberSet, Option, PubSub, Schema, Scope, Semaphore } from "effect";
import type { BrowserFailure } from "../errors.ts";
import type { SkippedEvent } from "../framing.ts";
import type { Event } from "../supervisor.ts";
import { type Bound, type Lost, originOf, type Tab } from "./binding.ts";
import { answering, type Entered, hearing } from "./entered.ts";

export const looks = { quiet: 500, longest: 5000, every: Duration.millis(50) } as const;

const answeredWithin = Duration.seconds(1);

const releasedWithin = Duration.seconds(5);

const loadsWithin = 10_000;

const heardOnly = { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 1 } as const;

const cutByChrome = 10_240;

const joinsAll = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } as const;

const joinsRunning = { ...joinsAll, waitForDebuggerOnStart: false } as const;

export interface Look {
  readonly change: PageChange;
  readonly loader: string;
  readonly settled: boolean;
  readonly addresses: ReadonlyArray<string>;
}

export interface Answers {
  readonly status?: number;
  readonly wait?: AskedWait;
}

export interface Dialogs {
  readonly named: ReadonlyArray<PageDialog>;
  readonly further: number;
}

export interface Watch {
  readonly dialogs: Effect.Effect<Dialogs>;
  readonly flooded: Effect.Effect<boolean>;
  readonly answers: Effect.Effect<Answers>;
  readonly check: Effect.Effect<void, AuthorCause>;
  readonly looked: Effect.Effect<void>;
  readonly now: Effect.Effect<Look>;
  readonly settled: (longest: number) => Effect.Effect<Look>;
}

export interface Listener<E> {
  readonly watch: (bound: Bound) => Effect.Effect<Watch, Lost, Scope.Scope>;
  readonly kept: Effect.Effect<void, E>;
}

interface Listening {
  readonly watch: (bound: Bound) => Effect.Effect<Watch, never, Scope.Scope>;
  readonly over: Effect.Effect<void>;
}

interface Joined {
  readonly within: string | undefined;
  readonly root: string;
  readonly isService: boolean;
}

interface Asked {
  readonly session: string;
  readonly document: string | undefined;
  readonly isArriving: boolean;
  readonly until?: number;
}

interface Dialog {
  readonly session: string;
  readonly kind: PageDialog["kind"];
  text: string;
  isConfirmed?: boolean;
}

interface View {
  change: PageChange;
  loader: string;
  isBusy: boolean;
  hasMissed: boolean;
  isUnknown: boolean;
  asked: { readonly until: number; readonly wait: AskedWait } | undefined;
  dialogs: number;
  readonly addresses: Array<string>;
}

const Attached = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));
const Tree = Schema.decodeUnknownEffect(Schema.Struct({ frameTree: Schema.Struct({ frame: Schema.Struct({ id: Schema.String }) }) }));
const Ready = Schema.decodeUnknownEffect(Schema.Struct({ result: Schema.Struct({ value: Schema.String }) }));

const Child = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String, targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.String }) }));
const Left = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }));
const Listed = Schema.decodeUnknownOption(Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.Literal("shared_worker") }) }));
const Navigated = Schema.decodeUnknownOption(Schema.Struct({ frame: Schema.Struct({ id: Schema.String, loaderId: Schema.String, parentId: Schema.optionalKey(Schema.String) }) }));
const Restored = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literal("BackForwardCacheRestore") }));
const Removed = Schema.decodeUnknownOption(Schema.Struct({ frameId: Schema.String, reason: Schema.Literal("remove") }));
const Moved = Schema.decodeUnknownOption(Schema.Struct({ frameId: Schema.String, url: Schema.String }));
const Loading = Schema.decodeUnknownOption(Schema.Struct({ frameId: Schema.String }));
const Sent = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, loaderId: Schema.String, frameId: Schema.optionalKey(Schema.String) }));
const Streams = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, type: Schema.Literals(["EventSource", "Media"]) }));
const Ended = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String }));
const Answered = Schema.decodeUnknownOption(Schema.Struct({ response: Schema.Struct({ url: Schema.String, status: Schema.Number, headers: Schema.Record(Schema.String, Schema.String) }) }));

const Opens = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literals(["alert", "confirm", "prompt", "beforeunload"]), message: Schema.String, url: Schema.String }));
const Closes = Schema.decodeUnknownOption(Schema.Struct({ result: Schema.Boolean }));

const answerTo = ({ kind, isConfirmed }: Dialog): PageDialog["answer"] => (isConfirmed === undefined ? "unknown" : isConfirmed || kind === "alert" ? "confirmed" : kind === "beforeunload" ? "stayed" : "cancelled");

const Documents = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, loaderId: Schema.NonEmptyString, response: Schema.Struct({ status: Schema.Number }) }));

const waitTold = /^(?:\d{1,10}|[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT)$/u;

const unavailable: Lost = { _tag: "SessionUnavailable" };

const longer = (one: Cooldown | undefined, other: Cooldown) => (one === undefined || other.until > one.until ? other : one);

const everything = Number.POSITIVE_INFINITY;

const leftWithin = Duration.millis(250);

const briefly = <A, E, R>(answer: Effect.Effect<A, E, R>) => Effect.ignore(Effect.timeout(answer, answeredWithin));

const listen = ({ generation, target, origin }: Tab, entered: Entered, waits: (cooldown: Cooldown) => Effect.Effect<void>): Effect.Effect<Listening, BrowserFailure | Schema.SchemaError, Scope.Scope> =>
  Effect.gen(function* () {
    const attached = (method: string, params: object = {}) =>
      Effect.acquireRelease(Effect.flatMap(generation.call(method, params), Attached), ({ sessionId }) => briefly(generation.call("Target.detachFromTarget", { sessionId })));
    const { sessionId: watcher } = yield* attached("Target.attachToBrowserTarget");
    const { sessionId: page } = yield* attached("Target.attachToTarget", { targetId: target, flatten: true });
    const [events, arrivals] = [yield* generation.events, yield* generation.events];
    const work = yield* FiberSet.make<void>();
    const lane = yield* Semaphore.make(1);
    const over = yield* Deferred.make<void>();

    const joined = new Map<string, Joined>();
    const asked = new Map<string, Asked>();
    const shared = new Set<string>();
    const views = new Set<View>();
    const statuses = new Map<string, number>();
    const untold: Array<Dialog> = [];
    let further = 0;
    let isLoading: boolean | undefined;
    let loadsUntil = Number.POSITIVE_INFINITY;
    let joining: typeof joinsAll | typeof joinsRunning = joinsAll;
    let [isOver, isUnknown, isUncounted] = [false, false, false];
    yield* Effect.addFinalizer(() => Effect.sync(() => void (isOver = true)));

    const answersFields = (of: string) => generation.call(answering.method, answering.params, of);
    const hearsFields = (of: string) => Effect.andThen(generation.call(hearing.method, hearing.params, of), answersFields(of));
    const whileJoined = (of: string, hears: Effect.Effect<unknown, BrowserFailure>) =>
      Effect.catch(hears, () =>
        Effect.suspend(() => {
          const settles = entered.misses();
          return Effect.andThen(Effect.sleep(leftWithin), Effect.sync(() => settles(isOver || !joined.has(of)))).pipe(Effect.onInterrupt(() => Effect.sync(() => settles(true))));
        }),
      );

    const under = (of: string): ReadonlyArray<string> => [of, ...[...joined].flatMap(([session, { within }]) => (within === of ? under(session) : []))];

    const ends = (of: string, heir = of) => {
      const [gone, root] = [new Set(under(of)), joined.get(of)?.root];
      for (const [id, request] of asked) {
        if (!gone.has(request.session)) continue;
        if (request.isArriving && request.document === root) asked.set(id, { ...request, session: heir });
        else asked.delete(id);
      }
      return gone;
    };

    const shows = (change: (view: View) => void) => {
      for (const view of views) if (view.change !== "closed") change(view);
    };

    const closes = () => shows((view) => void (view.change = "closed"));

    const drops = (session: string) => {
      const left = joined.get(session);
      if (left === undefined) return;
      for (const gone of ends(session, left.within)) joined.delete(gone);
      if (session !== page) return;
      closes();
      Deferred.doneUnsafe(over, Effect.void);
    };

    const arrives = (session: string, { id, loaderId, parentId }: { readonly id: string; readonly loaderId: string; readonly parentId?: string }) => {
      const isTop = session === page && parentId === undefined;
      const own = asked.get(loaderId);
      if (isTop || joined.get(session)?.root === id) ends(session);
      for (const [request, { document, isArriving }] of asked) if (document === id && !isArriving) asked.delete(request);
      if (own !== undefined) asked.set(loaderId, { session, document: id, isArriving: false });
      if (!isTop) return;
      joined.set(page, { within: undefined, root: id, isService: false });
      [isUnknown, isUncounted] = [false, false];
      if (views.size === 0) for (const dialog of untold) dialog.text = "";
      shows((view) => {
        if (loaderId !== view.loader) [view.change, view.loader] = ["newDocument", loaderId];
      });
    };

    const joins = (within: string, params: unknown) =>
      Effect.gen(function* () {
        const { sessionId, targetInfo } = Option.getOrUndefined(Child(params)) ?? {};
        if (sessionId === undefined || targetInfo === undefined) return;
        joined.set(sessionId, { within, root: targetInfo.targetId, isService: targetInfo.type === "service_worker" });
        const script = asked.get(targetInfo.targetId);
        if (script !== undefined) asked.set(targetInfo.targetId, { session: sessionId, document: script.document, isArriving: script.isArriving });
        const steps = [generation.call("Network.enable", heardOnly, sessionId), generation.call("Target.setAutoAttach", joining, sessionId), generation.call("Page.enable", {}, sessionId), ...(targetInfo.type === "iframe" ? [whileJoined(sessionId, hearsFields(sessionId))] : []), generation.call("Runtime.runIfWaitingForDebugger", {}, sessionId)];
        yield* FiberSet.run(work, Effect.forEach(steps, (step) => Effect.ignore(step), { concurrency: steps.length, discard: true }));
      });

    const hear = (params: unknown) =>
      Effect.gen(function* () {
        const response = Option.getOrUndefined(Answered(params))?.response;
        if (response === undefined || originOf(response.url) !== origin) return;
        const reply = { status: response.status, headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value])), body: "" };
        if (!asksToWait(reply)) return;
        const told = yield* cooldownUntil(reply);
        const retryAfter = reply.headers["retry-after"]?.trim();
        const asked = { until: told.until, wait: { status: reply.status, ...(retryAfter !== undefined && waitTold.test(retryAfter) ? { retryAfter } : {}) } };
        for (const view of views) if (view.asked === undefined || asked.until > view.asked.until) view.asked = asked;
        yield* FiberSet.run(work, waits(told));
      });

    const list = (params: unknown) =>
      Option.map(Listed(params), ({ targetInfo }) => {
        shared.add(targetInfo.targetId);
        asked.delete(targetInfo.targetId);
      });

    const count = (session: string, { method, params }: Event, at: number) => {
      switch (method) {
        case "Network.requestWillBeSent":
          Option.map(Sent(params), ({ requestId, loaderId, frameId }) => {
            if (shared.has(requestId)) return;
            const isOfWorker = loaderId === "" && !requestId.includes(".");
            asked.set(requestId, { session, document: requestId === loaderId ? frameId : undefined, isArriving: requestId === loaderId, ...(isOfWorker ? { until: at + loadsWithin } : {}) });
          });
          return;
        case "Network.responseReceived":
          Option.map(Streams(params), ({ requestId }) => asked.delete(requestId));
          Option.map(Documents(params), ({ requestId, loaderId, response }) => requestId === loaderId && statuses.set(loaderId, response.status));
          return;
        case "Network.loadingFinished":
        case "Network.loadingFailed":
          Option.map(Ended(params), ({ requestId }) => asked.delete(requestId));
          return;
        case "Page.frameNavigated":
          Option.map(Navigated(params), ({ frame }) => arrives(session, frame));
          return;
        case "Page.frameDetached":
          Option.map(Removed(params), ({ frameId }) => {
            for (const [id, { document }] of asked) if (document === frameId) asked.delete(id);
          });
          return;
        case "Inspector.targetCrashed":
          ends(session);
          return;
        default:
          return;
      }
    };

    const misses = (session: string, { method, requestId }: SkippedEvent) => {
      const isOfPage = session === page && method.startsWith("Page.");
      if (isOfPage) isUnknown = true;
      if (method === "Network.requestWillBeSent") {
        if (requestId === undefined) isUncounted = true;
        else asked.set(requestId, { session, document: undefined, isArriving: false });
      }
      shows((view) => {
        view.hasMissed = true;
        if (isOfPage) [view.change, view.loader, view.isUnknown] = ["newDocument", "", true];
      });
    };

    const look = ({ method, params }: Event) => {
      const top = joined.get(page)?.root;
      shows((view) => void (view.isBusy = true));
      switch (method) {
        case "Inspector.targetCrashed":
        case "Inspector.detached":
          closes();
          return;
        case "Page.navigatedWithinDocument":
          Option.map(Moved(params), ({ frameId, url }) => {
            if (frameId !== top) return;
            shows((view) => {
              view.addresses.push(url);
              if (view.change === "none") view.change = "sameDocument";
            });
          });
          return;
        case "Page.frameStartedLoading":
        case "Page.frameStoppedLoading":
          if (Option.getOrUndefined(Loading(params))?.frameId === top) isLoading = method === "Page.frameStartedLoading";
          return;
        default:
          return;
      }
    };

    const answers = (session: string, { method, params }: Event) => {
      if (method === "Page.javascriptDialogClosed") {
        const open = untold.findLast((dialog) => dialog.session === session && dialog.isConfirmed === undefined);
        const isConfirmed = Option.getOrUndefined(Closes(params))?.result;
        if (open !== undefined && isConfirmed !== undefined) open.isConfirmed = isConfirmed;
        return Effect.void;
      }
      if (method !== "Page.javascriptDialogOpening") return Effect.void;
      const dialog = Option.getOrUndefined(Opens(params));
      const from = dialog === undefined ? undefined : originOf(dialog.url);
      if (from !== undefined && from !== origin && views.size === 0) return Effect.void;
      shows((view) => void (view.dialogs += 1));
      if (dialog === undefined || untold.length >= mostDialogs) further += 1;
      else untold.push({ session, kind: dialog.type, text: from === origin && dialog.message.length < cutByChrome ? dialog.message : "" });
      return Effect.asVoid(FiberSet.run(work, Effect.ignore(generation.call("Page.handleJavaScriptDialog", { accept: false }, session))));
    };

    const see = (event: Event): Effect.Effect<void> =>
      Effect.gen(function* () {
        const { method, params, sessionId = "" } = event;
        if (method === "Target.detachedFromTarget") return drops(Option.getOrUndefined(Left(params))?.sessionId ?? "");
        if (sessionId === watcher) return void list(params);
        if (method === "Network.responseReceived") yield* hear(params);
        const from = joined.get(sessionId);
        if (from === undefined) return;
        if (method === "Target.attachedToTarget") return yield* joins(sessionId, params);
        if (from.isService) return;
        yield* answers(sessionId, event);
        if (event.skipped === true) return misses(sessionId, event);
        entered.see(event);
        if (method === "Page.frameNavigated") yield* FiberSet.run(work, whileJoined(sessionId, answersFields(sessionId)));
        count(sessionId, event, yield* Clock.currentTimeMillis);
        if (sessionId !== page) return;
        look(event);
        if (method === "Page.frameNavigated" && Option.isSome(Restored(params))) yield* FiberSet.run(work, Effect.ignore(generation.call("Target.setAutoAttach", joining, page)));
      });

    const caughtUp = lane.withPermits(1)(
      Effect.uninterruptible(Effect.suspend(() => (isOver ? Effect.void : Effect.flatMap(PubSub.takeUpTo(events, everything), Effect.forEach(see, { discard: true }))))),
    );

    const releases = Effect.suspend(() => {
      joining = joinsRunning;
      if (!joined.has(page)) return Effect.void;
      const steps = [...[...joined.keys()].map((of) => generation.call("Target.setAutoAttach", joining, of)), generation.call("Runtime.evaluate", { expression: "0" }, page)];
      const released = Effect.andThen(Effect.forEach(steps, (step) => Effect.ignore(step), { concurrency: steps.length, discard: true }), Effect.andThen(caughtUp, briefly(FiberSet.awaitEmpty(work))));
      return Effect.ignore(Effect.timeout(Effect.raceFirst(released, Deferred.await(over)), releasedWithin));
    });

    yield* generation.call("Target.setDiscoverTargets", { discover: true, filter: [{ type: "shared_worker" }] }, watcher);
    yield* generation.call("Page.enable", {}, page);
    const { frame } = (yield* Effect.flatMap(generation.call("Page.getFrameTree", {}, page), Tree)).frameTree;
    joined.set(page, { within: undefined, root: frame.id, isService: false });
    const ready = Effect.flatMap(generation.call("Runtime.evaluate", { expression: "document.readyState", throwOnSideEffect: true }, page), Ready);
    const asksItsState = Effect.gen(function* () {
      const answer = yield* Effect.option(ready);
      loadsUntil = Option.exists(answer, ({ result }) => result.value !== "complete") ? (yield* Clock.currentTimeMillis) + loadsWithin : 0;
    });
    yield* Effect.forkScoped(asksItsState, { startImmediately: true });
    yield* Effect.all([generation.call("Network.enable", heardOnly, page), hearsFields(page)], { discard: true });
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(PubSub.takeBetween(arrivals, 1, everything), caughtUp)));
    yield* Effect.addFinalizer(() => releases);
    yield* generation.call("Target.setAutoAttach", joinsAll, page);
    yield* Effect.forkScoped(Effect.andThen(generation.ended, Effect.andThen(Effect.sync(closes), Deferred.succeed(over, undefined))));
    yield* caughtUp;
    yield* Effect.timeoutOption(FiberSet.awaitEmpty(work), answeredWithin);

    const watch = (bound: Bound) =>
      Effect.gen(function* () {
        yield* caughtUp;
        const view: View = { change: "none", loader: bound.loader, isBusy: false, hasMissed: false, isUnknown: false, asked: undefined, dialogs: 0, addresses: [] };
        yield* Effect.acquireRelease(Effect.sync(() => views.add(view)), () => Effect.sync(() => views.delete(view)));
        const seen = (settled: boolean): Look => ({ change: view.change, loader: view.loader, settled: settled && !view.hasMissed, addresses: [...view.addresses] });
        const isQuiet = Effect.map(Clock.currentTimeMillis, (at) => [...asked.values()].every(({ until = everything }) => until <= at) && !isUncounted && !(isLoading ?? at < loadsUntil));
        const answersInQuiet = (within: number) =>
          Effect.gen(function* () {
            const asking = yield* Effect.forkChild(Effect.isSuccess(generation.call("Runtime.evaluate", { expression: "0" }, page, Duration.millis(within))));
            for (;;) {
              const hasEnded = asking.pollUnsafe() !== undefined;
              yield* caughtUp;
              if (view.isBusy || view.change === "closed" || !(yield* isQuiet)) return yield* Effect.as(Fiber.interrupt(asking), false);
              if (hasEnded) return yield* Fiber.join(asking);
              yield* Effect.timeoutOption(Fiber.await(asking), looks.every);
            }
          });
        const isFlooded = () => view.dialogs > mostDialogs;
        return {
          dialogs: Effect.map(caughtUp, () => {
            const told = { named: untold.splice(0).map((dialog) => ({ kind: dialog.kind, answer: answerTo(dialog), ...(dialog.text === "" ? {} : { text: dialog.text }) })), further };
            further = 0;
            return told;
          }),
          flooded: Effect.map(caughtUp, isFlooded),
          answers: Effect.map(caughtUp, () => {
            const status = statuses.get(view.loader);
            return { ...(status === undefined ? {} : { status }), ...(view.asked === undefined ? {} : { wait: view.asked.wait }) };
          }),
          check: Effect.flatMap(caughtUp, (): Effect.Effect<void, AuthorCause> => {
            if (isUnknown || view.isUnknown) return Effect.fail({ _tag: "SessionChanged" });
            if (isFlooded()) return Effect.fail({ _tag: "TooManyDialogs" });
            return isOver ? Effect.fail(unavailable) : Effect.void;
          }),
          looked: Effect.map(caughtUp, () => {
            if (!view.isUnknown) isUnknown = false;
          }),
          now: Effect.map(Effect.andThen(caughtUp, isQuiet), seen),
          settled: (longest) =>
            Effect.gen(function* () {
              const begun = yield* Clock.currentTimeMillis;
              let quietSince = begun;
              for (;;) {
                yield* caughtUp;
                const at = yield* Clock.currentTimeMillis;
                if (view.change === "closed") return seen(true);
                if (isOver || isFlooded()) return seen(false);
                if (view.isBusy || !(yield* isQuiet)) quietSince = at;
                view.isBusy = false;
                if (!view.hasMissed && at - quietSince >= looks.quiet) {
                  if (yield* answersInQuiet(Math.max(looks.quiet, longest - (at - begun)))) return seen(true);
                  quietSince = yield* Clock.currentTimeMillis;
                  continue;
                }
                if (at - begun >= longest) return seen(false);
                yield* Effect.sleep(looks.every);
              }
            }),
        } satisfies Watch as Watch;
      });

    return { watch, over: Deferred.await(over) };
  });

export const makeListener = <E>(tab: Tab, entered: Entered, cools: (cooldown: Cooldown) => Effect.Effect<void, E>): Effect.Effect<Listener<E>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    let unkept: Cooldown | undefined;
    let held: Deferred.Deferred<Listening, Lost> | undefined;
    let isClosed = false;
    yield* Effect.addFinalizer((exit) =>
      Effect.suspend(() => {
        isClosed = true;
        return Scope.close(scope, exit);
      }),
    );

    const kept: Effect.Effect<void, E> = Effect.suspend(() => {
      const wait = unkept;
      if (wait === undefined) return Effect.void;
      return Effect.andThen(cools(wait), Effect.suspend(() => {
        if (unkept !== wait) return kept;
        unkept = undefined;
        return Effect.void;
      }));
    });

    const waits = (cooldown: Cooldown) =>
      Effect.suspend(() => {
        unkept = longer(unkept, cooldown);
        return Effect.uninterruptible(Effect.ignore(kept));
      });

    const begins = Effect.uninterruptibleMask((restore) =>
      Effect.suspend((): Effect.Effect<Listening, Lost> => {
        if (held !== undefined) return restore(Deferred.await(held));
        if (isClosed) return Effect.fail(unavailable);
        const next = Deferred.makeUnsafe<Listening, Lost>();
        held = next;
        const ended = Effect.suspend(() => {
          held = undefined;
          return Deferred.fail(next, unavailable);
        });
        const listens = Effect.flatMap(listen(tab, entered, waits), (listening) => Effect.andThen(Deferred.succeed(next, listening), listening.over));
        return Effect.andThen(Effect.forkIn(Effect.scoped(Effect.ensuring(Effect.ignore(listens), ended)), scope, { startImmediately: true }), restore(Deferred.await(next)));
      }),
    );

    yield* Effect.ignore(begins);
    return { watch: (bound) => Effect.flatMap(begins, (listening) => listening.watch(bound)), kept };
  });
