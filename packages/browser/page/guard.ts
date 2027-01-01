import { Deferred, Duration, Effect, Exit, Option, PubSub, Schedule, Schema, Scope, Semaphore } from "effect";
import { browserOf } from "../cdp.ts";
import type { BrowserFailure } from "../errors.ts";
import type { Generation } from "../supervisor.ts";

const isCreated = Schema.is(Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.String, subtype: Schema.optionalKey(Schema.String) }) }));
const isPaused = Schema.is(Schema.Struct({ requestId: Schema.String, frameId: Schema.String, request: Schema.Struct({ url: Schema.String }) }));
const isDestroyed = Schema.is(Schema.Struct({ targetId: Schema.String }));

const holdsNoFrame: ReadonlySet<string> = new Set(["page", "other", "webview"]);

const isTab = ({ type, subtype }: { readonly type: string; readonly subtype?: string }) => type === "page" && subtype === undefined;

const everyTarget = [{}];

const everyDocument = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] as const;

const closedWithin = Duration.seconds(15);

const askedAgainAfter = Duration.seconds(2);

export type Guard = {
  readonly left: Effect.Effect<string>;
  readonly gone: Effect.Effect<void>;
};

const guards = new WeakMap<Generation, Semaphore.Semaphore>();

const guardOf = (generation: Generation) => {
  const held = guards.get(generation) ?? Semaphore.makeUnsafe(1);
  guards.set(generation, held);
  return held;
};

export const guardedTab = <E>(generation: Generation, origin: string, create: Effect.Effect<string, E>): Effect.Effect<Guard & { readonly targetId: string }, BrowserFailure | E, Scope.Scope> =>
  Effect.gen(function* () {
    const only = guardOf(generation);
    yield* Effect.acquireRelease(only.take(1), () => only.release(1), { interruptible: true });
    const browser = browserOf(generation);
    const left = yield* Deferred.make<string>();
    const gone = yield* Deferred.make<void>();
    const opening = yield* Semaphore.make(1);
    const events = yield* generation.events;
    const untilReleased = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void));
    const known = new Set<string>();
    const strangers = new Set<string>();
    let tab: string | undefined;

    const targets = Effect.map(browser("Target.getTargets", { filter: everyTarget }), ({ targetInfos }) => targetInfos);
    const close = (targetId: string) => Effect.ignore(browser("Target.closeTarget", { targetId }));
    const refuse = (requestId: string) => Effect.ignore(browser("Fetch.failRequest", { requestId, errorReason: "Aborted" }));
    const admit = (requestId: string) => Effect.ignore(browser("Fetch.continueRequest", { requestId }));
    const isFrame = (frameId: string) => Effect.match(browser("Target.getTargetInfo", { targetId: frameId }), { onFailure: (failure) => failure._tag === "Refused", onSuccess: ({ targetInfo }) => !holdsNoFrame.has(targetInfo.type) });

    const judged = ({ requestId, frameId, request: { url } }: { readonly requestId: string; readonly frameId: string; readonly request: { readonly url: string } }) => {
      if (frameId === tab) return URL.parse(url)?.origin === origin ? admit(requestId) : Effect.andThen(Deferred.succeed(left, url), refuse(requestId));
      if (known.has(frameId)) return admit(requestId);
      if (strangers.has(frameId)) return refuse(requestId);
      return Effect.flatMap(isFrame(frameId), (frame) => (frame ? admit(requestId) : refuse(requestId)));
    };

    yield* browser("Target.setDiscoverTargets", { discover: true, filter: everyTarget });
    for (const { targetId, type } of yield* targets) if (holdsNoFrame.has(type)) known.add(targetId);
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          const { method, params, sessionId } = yield* PubSub.take(events);
          if (sessionId !== undefined) return;
          if (method === "Fetch.requestPaused" && isPaused(params)) return yield* Effect.asVoid(Effect.forkIn(judged(params), untilReleased));
          if (method === "Target.targetDestroyed" && isDestroyed(params) && params.targetId === tab) return yield* Effect.asVoid(Deferred.succeed(gone, undefined));
          if ((method !== "Target.targetCreated" && method !== "Target.targetInfoChanged") || !isCreated(params) || !isTab(params.targetInfo)) return;
          const { targetId } = params.targetInfo;
          yield* opening.withPermit(
            Effect.suspend(() => {
              if (known.has(targetId) || strangers.has(targetId) || targetId === tab) return Effect.void;
              strangers.add(targetId);
              return Effect.asVoid(Effect.forkIn(close(targetId), untilReleased));
            }),
          );
        }),
      ),
    );
    yield* Effect.acquireRelease(browser("Fetch.enable", { patterns: everyDocument }), () =>
      Effect.gen(function* () {
        const open = Effect.map(targets, (now) => now.flatMap((info) => (!known.has(info.targetId) && (isTab(info) || info.targetId === tab) ? [info.targetId] : [])));
        const gone = Effect.repeat(open, { until: (now) => now.length === 0, schedule: Schedule.spaced(Duration.millis(50)) });
        const closed = Effect.flatMap(open, (now) => Effect.andThen(Effect.forEach(now, close, { concurrency: "unbounded", discard: true }), Effect.timeoutOption(gone, askedAgainAfter)));
        yield* Effect.ignore(Effect.timeoutOption(Effect.repeat(closed, { until: Option.isSome }), closedWithin));
        yield* Effect.ignore(browser("Fetch.disable", {}));
      }),
    );
    const targetId = yield* opening.withPermit(Effect.tap(create, (created) => Effect.sync(() => (tab = created))));
    return { targetId, left: Deferred.await(left), gone: Deferred.await(gone) };
  });
