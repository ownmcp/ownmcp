import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { Clock, Deferred, Duration, Effect, Option, PubSub, Schema, type Scope, Stream } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { type BrowserFailure, NoAnswer, PipeEnded, QueueOverflow, Refused, SetupFailed } from "./errors.ts";
import { frameBudget, nulFrame, nulFrames } from "./framing.ts";
import { launch, type Launched } from "./launch.ts";
import { clearLeftovers, type Layout, profileReleased, removeRecord, writeRecord } from "./profile.ts";
import { processTable } from "./processes.ts";

export type Stopped = {
  readonly step: 1 | 2 | 3;
  readonly leaderMs: number | undefined;
  readonly zeroMs: number | undefined;
  readonly helpersKilled: boolean;
};

export type Version = { readonly product: string; readonly revision: string; readonly protocolVersion: string };

export type Event = { readonly method: string; readonly params?: unknown; readonly sessionId?: string };

export type Generation = {
  readonly pid: number;
  readonly directory: string;
  readonly crashDumps: string;
  readonly version: Version;
  readonly call: (method: string, params?: object, sessionId?: string, within?: Duration.Duration) => Effect.Effect<unknown, BrowserFailure>;
  readonly ended: Effect.Effect<BrowserFailure>;
  readonly stopped: Effect.Effect<Stopped>;
  readonly events: Effect.Effect<PubSub.Subscription<Event>, never, Scope.Scope>;
};

export type Options = {
  readonly executable: string;
  readonly layout: Layout;
  readonly budget?: number;
  readonly firstAnswer?: Duration.Duration;
  readonly inFlight?: number;
};

export const inFlightLimit = 1024;

export const stopSteps = { close: Duration.seconds(5), terminate: Duration.seconds(5), settle: Duration.seconds(25) } as const;

const Reply = Schema.Struct({
  id: Schema.Number,
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
});

const EventMessage = Schema.Struct({ method: Schema.String, params: Schema.optionalKey(Schema.Unknown), sessionId: Schema.optionalKey(Schema.String) });

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([Reply, EventMessage])));

const VersionReply = Schema.Struct({ product: Schema.String, revision: Schema.String, protocolVersion: Schema.String });

const strictText = new TextDecoder("utf-8", { fatal: true });

const textOf = (frame: Uint8Array) => {
  try {
    return strictText.decode(frame);
  } catch {
    return undefined;
  }
};

const waitFor = (holds: Effect.Effect<boolean>, within: Duration.Duration, since: number) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(within);
    for (;;) {
      const now = yield* Clock.currentTimeMillis;
      if (yield* holds) return now - since;
      if (now >= deadline) return undefined;
      yield* Effect.sleep(Duration.millis(50));
    }
  });

const stopBrowser = (launched: Launched, released: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const gone = Effect.map(launched.alive, (alive) => !alive);
    const empty = Effect.flatMap(launched.members, (count) => (count === 0 ? released : Effect.succeed(false)));
    yield* Effect.ignore(launched.send(nulFrame({ id: 0, method: "Browser.close" })));
    let step: Stopped["step"] = 1;
    let leaderMs = yield* waitFor(gone, stopSteps.close, started);
    if (leaderMs === undefined) {
      step = 2;
      yield* launched.closePipes;
      yield* launched.terminate;
      leaderMs = yield* waitFor(gone, stopSteps.terminate, started);
    }
    if (leaderMs === undefined) {
      step = 3;
      yield* launched.kill;
      leaderMs = yield* waitFor(gone, stopSteps.settle, started);
    }
    const exited = yield* Clock.currentTimeMillis;
    let zeroMs = yield* waitFor(empty, stopSteps.close, started);
    const helpersKilled = zeroMs === undefined;
    if (helpersKilled) {
      yield* launched.kill;
      zeroMs = yield* waitFor(empty, Duration.millis(Math.max(0, exited + Duration.toMillis(stopSteps.settle) - (yield* Clock.currentTimeMillis))), started);
    }
    yield* launched.closePipes;
    return { step, leaderMs, zeroMs, helpersKilled } satisfies Stopped;
  });

const creationOf = (pid: number) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 50; attempt++) {
      const row = (yield* processTable()).find((entry) => entry.pid === pid);
      if (row?.created !== undefined) return row.created;
      yield* Effect.sleep(Duration.millis(100));
    }
    return yield* new SetupFailed({ setup: "the process record", detail: `no creation time for process ${pid}` });
  });

export const chromeArguments = (layout: Layout) => [
  `--user-data-dir=${layout.profile}`,
  "--remote-debugging-pipe",
  "--no-first-run",
  "--no-default-browser-check",
  "--no-startup-window",
  "--disable-background-networking",
];

export const generation = (options: Options): Effect.Effect<Generation, BrowserFailure, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const { layout } = options;
    yield* clearLeftovers(layout);
    const directory = path.join(layout.generations, crypto.randomUUID());
    const crashDumps = path.join(directory, "crash-dumps");
    yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          mkdirSync(crashDumps, { recursive: true });
          mkdirSync(layout.profile, { recursive: true });
        },
        catch: (cause) => new SetupFailed({ setup: "the generation directory", detail: cause instanceof Error ? cause.message : String(cause) }),
      }),
      () => Effect.sync(() => rmSync(directory, { recursive: true, force: true })),
    );
    const launched = yield* launch(options.executable, chromeArguments(layout), { BREAKPAD_DUMP_LOCATION: crashDumps });
    const ended = yield* Deferred.make<never, BrowserFailure>();
    const published = yield* PubSub.unbounded<Event>();
    const stopped = yield* Deferred.make<Stopped>();
    const waiters = new Map<number, Deferred.Deferred<unknown, BrowserFailure>>();
    const settle = (failure: BrowserFailure) =>
      Effect.gen(function* () {
        yield* Deferred.fail(ended, failure);
        for (const waiter of waiters.values()) yield* Deferred.fail(waiter, failure);
        waiters.clear();
      });
    const deliver = (frame: Uint8Array) =>
      Effect.gen(function* () {
        const message = Option.flatMap(Option.fromUndefinedOr(textOf(frame)), decodeMessage);
        if (Option.isNone(message)) return yield* settle(new PipeEnded({ detail: "a frame that is neither a reply nor an event" }));
        if (!("id" in message.value)) return yield* Effect.asVoid(PubSub.publish(published, message.value));
        const reply = message.value;
        const waiter = waiters.get(reply.id);
        if (waiter === undefined) return;
        waiters.delete(reply.id);
        yield* reply.error === undefined ? Deferred.succeed(waiter, reply.result) : Deferred.fail(waiter, new Refused({ method: String(reply.id), detail: reply.error.message }));
      });
    yield* Effect.forkScoped(
      launched.incoming.pipe(
        nulFrames(options.budget ?? frameBudget),
        Stream.runForEach(deliver),
        Effect.matchEffect({ onSuccess: () => settle(new PipeEnded({ detail: "end of input" })), onFailure: settle }),
      ),
    );
    let next = 0;
    const call = (method: string, params?: object, sessionId?: string, within: Duration.Duration = Duration.seconds(15)) =>
      Effect.gen(function* () {
        const finished = yield* Deferred.poll(ended);
        if (Option.isSome(finished)) return yield* finished.value;
        const limit = options.inFlight ?? inFlightLimit;
        if (waiters.size >= limit) {
          const overflow = new QueueOverflow({ limit });
          yield* settle(overflow);
          return yield* overflow;
        }
        const id = ++next;
        const waiter = yield* Deferred.make<unknown, BrowserFailure>();
        waiters.set(id, waiter);
        const sent = yield* Effect.exit(launched.send(nulFrame({ id, method, ...(params === undefined ? {} : { params }), ...(sessionId === undefined ? {} : { sessionId }) })));
        if (sent._tag === "Failure") {
          const failure = new PipeEnded({ detail: "the request could not be written" });
          yield* settle(failure);
          return yield* failure;
        }
        const answer = yield* Effect.timeoutOption(Deferred.await(waiter), within);
        waiters.delete(id);
        if (Option.isNone(answer)) return yield* new NoAnswer({ method });
        return answer.value;
      }).pipe(Effect.mapError((failure) => (failure._tag === "Refused" ? new Refused({ method, detail: failure.detail }) : failure)));
    const created = yield* creationOf(launched.pid);
    yield* writeRecord(layout, { pid: launched.pid, created, profile: layout.profile });
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const result = yield* stopBrowser(launched, profileReleased(layout));
        yield* Deferred.succeed(stopped, result);
        if (result.zeroMs !== undefined) yield* removeRecord(layout);
      }),
    );
    const version = yield* call("Browser.getVersion", undefined, undefined, options.firstAnswer ?? Duration.seconds(60)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(VersionReply)),
      Effect.mapError((failure) => new SetupFailed({ setup: "the first answer of Chrome", detail: failure._tag === "SchemaError" ? failure.message : failure._tag })),
    );
    return {
      pid: launched.pid,
      directory,
      crashDumps,
      version,
      call,
      ended: Effect.flip(Deferred.await(ended)),
      stopped: Deferred.await(stopped),
      events: PubSub.subscribe(published),
    } satisfies Generation;
  });
