import type { ToDesktop, ToExtension } from "@ownmcp.dev/protocol/companion";
import { Deferred, Duration, Effect, Fiber, FiberSet, Schema } from "effect";
import { type Access, originOf } from "./access.ts";
import type { Browser } from "./browser.ts";
import { withoutPostData } from "./frames.ts";
import { type Frame, openHolding } from "./holding.ts";
import type { Seats } from "./seats.ts";
import type { Command, Ended, Link } from "./state.ts";
import type { Update } from "./update.ts";

type OutcomeOf<T extends ToExtension["tag"]> = Extract<ToExtension, { readonly tag: T; readonly kind: "answer" }>["outcome"];

type FrameNote = Pick<Extract<ToDesktop, { readonly tag: "recordFrame" }>, "recording" | "sequence" | "method" | "params" | "body">;

export type Desk = {
  readonly start: (recording: string, origin: string) => Deferred.Deferred<OutcomeOf<"recordStart"> | undefined>;
  readonly stop: (recording: string) => Deferred.Deferred<OutcomeOf<"recordStop"> | undefined>;
  readonly frame: (note: FrameNote) => boolean;
};

export type Recorder = {
  readonly offer: (desk: Desk) => void;
  readonly withdraw: (desk: Desk) => void;
  readonly obey: (command: Command) => void;
};

const debuggerVersion = "1.3";

const sizes = { maxPostDataSize: 2_088_960, maxResourceBufferSize: 16_777_216, maxTotalBufferSize: 67_108_864 };

const patience = Duration.seconds(10);

const FrameTree = Schema.decodeUnknownEffect(Schema.Struct({ frameTree: Schema.Struct({ frame: Schema.Struct({ id: Schema.String, url: Schema.String }) }) }));

type Live = {
  readonly tab: number;
  readonly desk: Desk;
  readonly clicked: Deferred.Deferred<void>;
  readonly broken: Deferred.Deferred<void>;
  readonly breakOff: () => void;
  isDisconnected: boolean;
  drop: () => void;
};

type Around = {
  readonly browser: Browser;
  readonly access: Access;
  readonly seats: Seats;
  readonly update: Update;
  readonly show: (link: Partial<Link>) => void;
  readonly run: (effect: Effect.Effect<void>) => Fiber.Fiber<void>;
};

export const openRecorder = ({ browser, access, seats, update, show, run }: Around): Recorder => {
  let desk: Desk | undefined;
  let live: Live | undefined;
  let see: ((method: string, params: unknown) => void) | undefined;
  let look: (() => void) | undefined;

  const showEnd = (origin: string, ended: Ended, missing = 0) => show({ recording: { state: "ended", origin, missing, ...ended } });

  const detach = (tabId: number) => Effect.isSuccess(Effect.tryPromise(() => browser.debugger.detach({ tabId })));

  const swept = run(
    Effect.gen(function* () {
      const targets = yield* Effect.promise(() => browser.debugger.getTargets());
      for (const { tabId, url } of targets) if (tabId !== undefined && (yield* detach(tabId))) showEnd(originOf(url) ?? "", { outcome: "notSaved" });
    }),
  );

  browser.debugger.onEvent.addListener(({ tabId, sessionId }, method, params) => {
    if (tabId === live?.tab && sessionId === undefined) see?.(method, params);
  });
  browser.debugger.onDetach.addListener(({ tabId }) => {
    if (tabId !== undefined && tabId === live?.tab) live.breakOff();
  });
  browser.tabs.onUpdated.addListener((tab) => {
    if (tab === live?.tab) look?.();
  });

  const record = (mine: Live, origin: string) =>
    Effect.gen(function* () {
      const { tab, desk: at, clicked, broken, breakOff } = mine;
      const target = { tabId: tab };
      const recording = crypto.randomUUID();
      const runHere = yield* FiberSet.makeRuntime<never, void, never>();
      const command = (method: string, params?: Record<string, unknown>) => Effect.tryPromise(() => browser.debugger.sendCommand(target, method, params));
      const isReleased = Effect.map(access.read, ({ origins }) => origins.has(origin));
      let mainFrame: string | undefined;
      let missing = 0;
      let looks = 0;

      const send = ({ sequence, event, body }: Frame) => {
        const isSent = at.frame({ recording, sequence, method: event.method, params: event.params, ...(body === undefined ? {} : { body }) });
        if (!isSent) at.frame({ recording, sequence, method: event.method, params: withoutPostData(event).params });
      };

      const holding = openHolding({
        origin,
        mainFrame: () => mainFrame,
        bodyOf: (requestId) => Effect.orElseSucceed(command("Network.getResponseBody", { requestId }), () => undefined),
        send,
        leave: breakOff,
        run: runHere,
      });
      mine.drop = () => {
        missing += holding.drop();
      };

      const lookAtFrame = Effect.gen(function* () {
        looks += 1;
        const mineToTell = looks;
        holding.pass(false);
        const { frame } = (yield* Effect.flatMap(command("Page.getFrameTree"), FrameTree)).frameTree;
        const isThere = originOf(frame.url) === origin && (yield* isReleased);
        if (looks !== mineToTell) return isThere;
        mainFrame = frame.id;
        if (isThere) holding.pass(true);
        return isThere;
      }).pipe(Effect.orElseSucceed(() => false));

      const isAtOrigin = Effect.gen(function* () {
        const { url } = yield* Effect.tryPromise(() => browser.tabs.get(tab));
        return originOf(url) === origin && (yield* isReleased);
      }).pipe(Effect.orElseSucceed(() => false));

      const begin = Effect.gen(function* () {
        yield* seats.free(tab);
        if (!(yield* isAtOrigin)) return false;
        yield* Effect.tryPromise(() => browser.debugger.attach(target, debuggerVersion));
        see = holding.see;
        look = () => void runHere(Effect.map(lookAtFrame, (isThere) => (isThere ? undefined : breakOff())));
        if (!(yield* lookAtFrame)) return false;
        yield* command("Network.enable", sizes);
        return true;
      }).pipe(Effect.orElseSucceed(() => false));

      const interrupted = Effect.raceFirst(Deferred.await(clicked), Deferred.await(broken));
      const isInterrupted = () => Deferred.isDoneUnsafe(broken) || Deferred.isDoneUnsafe(clicked);
      const patiently = <A>(answer: Deferred.Deferred<A | undefined>) => Effect.raceFirst(Deferred.await(answer), Effect.as(Effect.sleep(patience), undefined));

      const end = Effect.gen(function* (): Effect.fn.Return<Ended> {
        yield* Fiber.await(swept);
        if (!(yield* isAtOrigin) || isInterrupted()) return { outcome: "notStarted" };
        const asked = at.start(recording, origin);
        const answer = yield* Effect.raceFirst(patiently(asked), Effect.as(interrupted, undefined));
        if (answer === undefined) {
          run(Effect.map(Deferred.await(asked), (late) => (late?.kind === "started" ? void at.stop(recording) : undefined)));
          if (mine.isDisconnected) return { outcome: "notSaved" };
          return { outcome: isInterrupted() ? "notStarted" : "unanswered" };
        }
        if (answer.kind === "refused") return { outcome: "refused", reason: answer.reason };
        const hasBegun = yield* Effect.raceFirst(begin, Effect.as(interrupted, false));
        if (hasBegun) {
          show({ recording: { state: "running", origin } });
          yield* interrupted;
        }
        show({ recording: { state: "stopping", origin } });
        if (hasBegun && !Deferred.isDoneUnsafe(broken)) yield* Effect.raceFirst(holding.settle, Deferred.await(broken));
        mine.drop();
        yield* detach(tab);
        if (mine.isDisconnected) return { outcome: "notSaved" };
        const stopped = yield* patiently(at.stop(recording));
        if (!hasBegun) return { outcome: "notStarted" };
        if (stopped === undefined) return { outcome: "unconfirmed" };
        return stopped.kind === "saved" ? { outcome: "saved" } : { outcome: "lost", reason: stopped.reason };
      });

      yield* access.onLost(origin, breakOff);
      return { ended: yield* end, missing };
    }).pipe(Effect.scoped);

  const start = (tab: number, origin: string) => {
    if (live !== undefined) return;
    if (desk === undefined) return showEnd(origin, { outcome: "notStarted" });
    const broken = Deferred.makeUnsafe<void>();
    const mine: Live = {
      tab,
      desk,
      clicked: Deferred.makeUnsafe(),
      broken,
      isDisconnected: false,
      drop: () => undefined,
      breakOff: () => {
        mine.drop();
        Deferred.doneUnsafe(broken, Effect.void);
      },
    };
    live = mine;
    seats.bar(tab);
    update.enter();
    show({ recording: { state: "starting", origin } });
    run(
      Effect.map(record(mine, origin), ({ ended, missing }) => {
        [live, see, look] = [undefined, undefined, undefined];
        seats.unbar(tab);
        showEnd(origin, ended, missing);
        update.leave();
      }),
    );
  };

  return {
    offer: (offered) => {
      desk = offered;
    },
    withdraw: (withdrawn) => {
      if (desk === withdrawn) desk = undefined;
      if (live?.desk !== withdrawn) return;
      live.isDisconnected = true;
      live.breakOff();
    },
    obey: (command) => {
      if (command.command === "startRecording") return start(command.tab, command.origin);
      if (live !== undefined) Deferred.doneUnsafe(live.clicked, Effect.void);
    },
  };
};
