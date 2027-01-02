import { OriginDenied, ReplyLost, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Clock, Deferred, Duration, Effect, Option, PubSub, Schema, type Scope } from "effect";
import { attach, type Session } from "../cdp.ts";
import type { BrowserFailure } from "../errors.ts";
import type { Generation } from "../supervisor.ts";
import { type Activity, activityOf, type Refusal } from "./activity.ts";
import { guardedTab } from "./guard.ts";

export class PageNotDrawn extends Schema.TaggedError<PageNotDrawn>()("PageNotDrawn", { operation: Schema.String }) {}

export type PageFailure = OriginDenied | PageNotDrawn | ReplyLost | SessionUnavailable;

export type PageTab = {
  readonly account: string;
  readonly origin: string;
  readonly create: Effect.Effect<string, BrowserFailure | SessionUnavailable>;
  readonly prepare: (sessionId: string) => Effect.Effect<unknown, BrowserFailure | SessionUnavailable>;
};

export type OpenTab = {
  readonly targetId: string;
  readonly session: Session;
  readonly frameId: string;
  readonly worldName: string;
  readonly activity: Activity;
  readonly denied: (operation: string) => Effect.Effect<never, OriginDenied>;
  readonly over: Effect.Effect<never, SessionUnavailable>;
};

export type Point = { readonly x: number; readonly y: number };

export const answerWithin = Duration.seconds(5);

const frameWithin = { least: 1_000, most: 5_000 };

const nextFrame = "new Promise((resolve) => requestAnimationFrame(() => resolve(true)))";

const isDialog = Schema.is(Schema.Struct({ type: Schema.String }));

const causeOf = (failure: BrowserFailure | SessionUnavailable) => `${failure._tag}${"method" in failure ? ` of ${failure.method}` : ""}${"detail" in failure ? `, ${failure.detail}` : ""}`;

export const openedTab = (generation: Generation, { account, origin, create, prepare }: PageTab): Effect.Effect<OpenTab, SessionUnavailable, Scope.Scope> =>
  Effect.gen(function* () {
    const unavailable = new SessionUnavailable({ account });
    const crashed = yield* Deferred.make<void>();
    const { targetId, left, gone } = yield* guardedTab(generation, origin, create);
    const session = yield* attach(generation, targetId);
    const frameId = (yield* session.send("Page.getFrameTree", {})).frameTree.frame.id;
    const activity = activityOf(session.id, frameId, origin);
    const worldName = `ownmcp-${crypto.randomUUID()}`;
    const events = yield* generation.events;
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          const event = yield* PubSub.take(events);
          activity.hears(event, yield* Clock.currentTimeMillis);
          if (event.sessionId !== session.id) return;
          if (event.method === "Inspector.targetCrashed") yield* Deferred.succeed(crashed, undefined);
          if (event.method === "Page.javascriptDialogOpening" && isDialog(event.params)) yield* Effect.forkScoped(Effect.ignore(session.send("Page.handleJavaScriptDialog", { accept: event.params.type === "beforeunload" })));
        }),
      ),
    );
    yield* session.send("Page.enable", {});
    yield* session.send("Network.enable", {});
    yield* session.send("Network.setBypassServiceWorker", { bypass: true });
    yield* prepare(session.id);
    const over = Effect.flatMap(
      Effect.raceAll([Effect.as(gone, "it was closed"), Effect.as(Deferred.await(crashed), "it crashed"), Effect.map(generation.ended, causeOf)]),
      (cause) => Effect.andThen(Effect.logWarning(`the page tab of account ${account} ended: ${cause}`), unavailable),
    );
    return { targetId, session, frameId, worldName, activity, denied: (operation) => Effect.andThen(left, new OriginDenied({ operation })), over } satisfies OpenTab;
  }).pipe(
    Effect.tapError((failure) => Effect.logWarning(`the page tab of account ${account} not opened: ${causeOf(failure)}`)),
    Effect.mapError(() => new SessionUnavailable({ account })),
  );

const worldOf = ({ session, frameId, worldName }: OpenTab, within = answerWithin) => Effect.map(session.send("Page.createIsolatedWorld", { frameId, worldName }, within), ({ executionContextId }) => executionContextId);

export const navigated = ({ session, activity }: OpenTab, { operation, url }: { readonly operation: string; readonly url: string }, within: Duration.Duration): Effect.Effect<Refusal | undefined, ReplyLost> =>
  Effect.gen(function* () {
    const lost = new ReplyLost({ operation });
    const { loaderId, errorText } = yield* Effect.mapError(session.send("Page.navigate", { url, transitionType: "auto_toplevel" }, within), () => lost);
    if (loaderId === undefined) return yield* lost;
    const answered = yield* Effect.timeoutOption(
      Effect.gen(function* () {
        while (!activity.answered(loaderId)) yield* Effect.sleep(Duration.millis(10));
      }),
      Duration.seconds(1),
    );
    const refused = activity.refusal(loaderId);
    if (refused === undefined && (Option.isNone(answered) || errorText !== undefined)) return yield* lost;
    return refused;
  });

export const drawn = (tab: OpenTab, operation: string, notAfter: number) => {
  const within = Effect.map(Clock.currentTimeMillis, (now) => Duration.millis(Math.max(frameWithin.least, Math.min(notAfter - now, frameWithin.most))));
  return Effect.flatMap(Effect.all([worldOf(tab), within]), ([contextId, time]) => tab.session.send("Runtime.evaluate", { expression: nextFrame, contextId, awaitPromise: true, returnByValue: true }, time)).pipe(
    Effect.retry({ while: (failure) => failure._tag === "Refused", times: 3 }),
    Effect.mapError((failure) => (failure._tag === "NoAnswer" ? new PageNotDrawn({ operation }) : new ReplyLost({ operation }))),
  );
};

export const asked = <A>(tab: OpenTab, expression: string, answer: Schema.Codec<A, unknown>, within = answerWithin) =>
  Effect.gen(function* () {
    const { loaderId } = (yield* tab.session.send("Page.getFrameTree", {}, within)).frameTree.frame;
    const contextId = yield* worldOf(tab, within);
    const { result } = yield* tab.session.send("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true }, within);
    return { loaderId, answer: yield* Schema.decodeUnknownEffect(answer)(result.value) };
  }).pipe(Effect.orElseSucceed(() => undefined));

export const mouse = ({ session }: OpenTab, type: "mouseMoved" | "mousePressed" | "mouseReleased", { x, y }: Point) =>
  session.send("Input.dispatchMouseEvent", { type, x, y, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) }, answerWithin);

const keys = { Backspace: { windowsVirtualKeyCode: 8, commands: ["deleteBackward"] }, Escape: { windowsVirtualKeyCode: 27 } } as const;

export const key = ({ session }: OpenTab, name: keyof typeof keys) => {
  const { windowsVirtualKeyCode, ...down } = keys[name];
  const shared = { key: name, code: name, windowsVirtualKeyCode };
  return Effect.andThen(session.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...shared, ...down }, answerWithin), session.send("Input.dispatchKeyEvent", { type: "keyUp", ...shared }, answerWithin));
};
