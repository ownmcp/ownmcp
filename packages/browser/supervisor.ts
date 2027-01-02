import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Clock, Deferred, Duration, Effect, Exit, Option, PubSub, Schedule, Schema, type Scope, Stream } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { AnswerTooLarge, type BrowserFailure, FrameTooLarge, NoAnswer, PipeEnded, QueueOverflow, Refused, SetupFailed } from "./errors.ts";
import { frameBudget, nulFrame, nulFrames, type Skipped, type SkippedEvent } from "./framing.ts";
import { launch, type Launched, type Place } from "./launch.ts";
import { pausedMethod, pausedReader, type SignInPage } from "./paused.ts";
import { clearLeftovers, fileTimeOf, type Layout, profileReleased, removeRecord, writeRecord } from "./profile.ts";
import { processTable, type Row } from "./processes.ts";

export type { Place };

export type Stopped = {
  readonly step: 1 | 2 | 3;
  readonly leaderMs: number | undefined;
  readonly zeroMs: number | undefined;
  readonly helpersKilled: boolean;
  readonly resolved: boolean;
};

export type Version = { readonly product: string; readonly revision: string; readonly protocolVersion: string };

export type Event = { readonly method: string; readonly params?: unknown; readonly sessionId?: string; readonly skipped?: never } | SkippedEvent;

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

export type Options<E> = {
  readonly executable: string;
  readonly layout: Layout;
  readonly admission: Effect.Effect<void, E>;
  readonly place?: Place;
  readonly keepsSignIn?: boolean;
  readonly budget?: number;
  readonly firstAnswer?: Duration.Duration;
  readonly inFlight?: number;
  readonly table?: Effect.Effect<ReadonlyArray<Row>, SetupFailed>;
  readonly steps?: Effect.Effect<StopSteps>;
  readonly signIn?: SignInPage;
};

export const inFlightLimit = 1024;

export const stopSteps = { close: Duration.seconds(5), terminate: Duration.seconds(5), settle: Duration.seconds(25) } as const;

export type StopSteps = { readonly [S in keyof typeof stopSteps]: Duration.Duration };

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

const waitFor = (holds: Effect.Effect<boolean>, deadline: number, since: number) =>
  Effect.gen(function* () {
    for (;;) {
      if ((yield* Clock.currentTimeMillis) >= deadline) return undefined;
      const held = yield* holds;
      const observed = yield* Clock.currentTimeMillis;
      if (held) return observed <= deadline ? observed - since : undefined;
      yield* Effect.sleep(Duration.millis(50));
    }
  });

export const stopBrowser = (launched: Launched, released: Effect.Effect<boolean>, steps: StopSteps = stopSteps) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const after = (duration: Duration.Duration) => Effect.map(Clock.currentTimeMillis, (now) => now + Duration.toMillis(duration));
    const gone = Effect.map(launched.alive, (alive) => !alive);
    const empty = Effect.flatMap(launched.members, (count) => (count === 0 ? released : Effect.succeed(false)));
    yield* Effect.ignore(launched.send(nulFrame({ id: 0, method: "Browser.close" })));
    let step: Stopped["step"] = 1;
    let leaderMs = yield* waitFor(gone, started + Duration.toMillis(steps.close), started);
    if (leaderMs === undefined) {
      step = 2;
      yield* launched.closePipes;
      leaderMs = yield* waitFor(gone, yield* after(steps.terminate), started);
    }
    if (leaderMs === undefined) {
      step = 3;
      yield* launched.kill;
      leaderMs = yield* waitFor(gone, yield* after(steps.settle), started);
    }
    if (leaderMs === undefined) {
      yield* launched.closePipes;
      return { step, leaderMs, zeroMs: undefined, helpersKilled: false, resolved: false } satisfies Stopped;
    }
    const exited = started + leaderMs;
    let zeroMs = yield* waitFor(empty, exited + Duration.toMillis(steps.close), started);
    const helpersKilled = zeroMs === undefined;
    if (helpersKilled) {
      yield* launched.kill;
      zeroMs = yield* waitFor(empty, exited + Duration.toMillis(steps.settle), started);
    }
    yield* launched.closePipes;
    return { step, leaderMs, zeroMs, helpersKilled, resolved: zeroMs !== undefined } satisfies Stopped;
  });

const creationOf = (pid: number, table: Effect.Effect<ReadonlyArray<Row>, SetupFailed>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 50; attempt++) {
      const row = (yield* table).find((entry) => entry.pid === pid);
      if (row?.created !== undefined) return row.created;
      yield* Effect.sleep(Duration.millis(100));
    }
    return yield* new SetupFailed({ setup: "the process record", detail: `no creation time for process ${pid}` });
  });

const removeIfFree = (directory: string) => Effect.ignore(Effect.try(() => rmSync(directory, { recursive: true, force: true })));

const removeDumps = (crashDumps: string) =>
  Effect.gen(function* () {
    const names = yield* Effect.orElseSucceed(Effect.try(() => readdirSync(crashDumps, { recursive: true, encoding: "utf8" })), () => []);
    for (const name of names.filter((entry) => /\.dmp$/i.test(entry))) yield* Effect.ignore(Effect.try(() => rmSync(path.join(crashDumps, name))));
  });

const sessionFolders = ["Sessions", "Sessions_Encrypted"];

const sessionsRemovedWithin = Duration.seconds(1);

const setupFailed = (setup: string) => (cause: unknown) => new SetupFailed({ setup, detail: cause instanceof Error ? cause.message : String(cause) });

const removeSessions = (layout: Layout) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(sessionsRemovedWithin);
    yield* Effect.try({
      try: () => {
        for (const entry of readdirSync(layout.profile, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const profile = path.join(layout.profile, entry.name);
          for (const name of readdirSync(profile)) if (sessionFolders.includes(name)) rmSync(path.join(profile, name), { recursive: true });
        }
      },
      catch: setupFailed("the removal of old tabs"),
    }).pipe(Effect.retry({ while: () => Effect.map(Clock.currentTimeMillis, (now) => now < deadline), schedule: Schedule.spaced(Duration.millis(50)) }));
  });

export const skipBlankPasswordSignIn = (layout: Layout) =>
  Effect.gen(function* () {
    const checked = String(fileTimeOf(yield* Clock.currentTimeMillis) / 10n);
    yield* Effect.try(() => {
      if (process.platform !== "win32" || readdirSync(layout.profile).length > 0) return;
      writeFileSync(path.join(layout.profile, "Local State"), JSON.stringify({ password_manager: { os_password_blank: false, os_password_last_changed: checked } }));
    });
  }).pipe(Effect.ignore);

const isSettings = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const settingsText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return "{}";
    throw cause;
  }
};

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const settingsIn = (file: string) => {
  const settings = parsed(settingsText(file));
  if (isSettings(settings)) return { settings, damaged: false };
  renameSync(file, `${file}.bad`);
  return { settings: {}, damaged: true };
};

type Settings = Readonly<Record<string, unknown>>;

export const ownSettings = {
  net: { network_prediction_options: 2 },
  autofill: { profile_enabled: false, credit_card_enabled: false },
  credentials_enable_service: false,
  credentials_enable_autosignin: false,
} as const satisfies Settings;

const settled = (settings: Settings, own: Settings): Settings => ({ ...settings, ...Object.fromEntries(Object.entries(own).map(([name, value]) => [name, isSettings(value) ? settled(isSettings(settings[name]) ? settings[name] : {}, value) : value])) });

const withOwnSettings = (layout: Layout) =>
  Effect.try({
    try: () => {
      const profile = path.join(layout.profile, "Default");
      const file = path.join(profile, "Preferences");
      const { settings, damaged }: { readonly settings: Settings; readonly damaged: boolean } = settingsIn(file);
      const next = JSON.stringify(settled(settings, ownSettings));
      if (next === JSON.stringify(settings)) return damaged;
      mkdirSync(profile, { recursive: true });
      writeFileSync(`${file}.ownmcp`, next, { mode: 0o600 });
      renameSync(`${file}.ownmcp`, file);
      return damaged;
    },
    catch: setupFailed("the settings of the profile"),
  }).pipe(
    Effect.retry({ times: 20, schedule: Schedule.spaced(Duration.millis(50)) }),
    Effect.tap((damaged) => (damaged ? Effect.logWarning("the settings of a Chrome profile were damaged: moved to Preferences.bad, the sign-in stays") : Effect.void)),
  );

const chromeArguments = (layout: Layout, keepsSignIn: boolean) => [
  `--user-data-dir=${layout.profile}`,
  "--profile-directory=Default",
  "--remote-debugging-pipe",
  "--no-first-run",
  "--no-default-browser-check",
  "--no-startup-window",
  "--disable-background-networking",
  "--disable-blink-features=AutomationControlled",
  ...(process.platform === "darwin" ? ["--noerrdialogs"] : []),
  ...(keepsSignIn ? ["--restore-last-session"] : []),
];

export const generation = <E>(options: Options<E>): Effect.Effect<Generation, BrowserFailure | E, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const { layout } = options;
    const budget = options.budget ?? frameBudget;
    const table = options.table ?? processTable();
    yield* options.admission;
    yield* clearLeftovers(layout, process.platform, table);
    const directory = path.join(layout.generations, crypto.randomUUID());
    const crashDumps = path.join(directory, "crash-dumps");
    yield* removeIfFree(layout.generations);
    yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          mkdirSync(crashDumps, { recursive: true });
          mkdirSync(layout.profile, { recursive: true });
        },
        catch: setupFailed("the generation directory"),
      }),
      () => removeIfFree(directory),
    );
    yield* skipBlankPasswordSignIn(layout);
    yield* withOwnSettings(layout);
    const keepsSignIn = options.keepsSignIn ?? false;
    if (keepsSignIn) yield* removeSessions(layout);
    const launched = yield* launch(options.executable, layout, chromeArguments(layout, keepsSignIn), { BREAKPAD_DUMP_LOCATION: crashDumps }, options.place ?? "userDesktop");
    yield* writeRecord(layout, { pid: launched.pid, profile: layout.profile });
    if (process.platform === "win32") yield* Effect.forkScoped(Effect.forever(Effect.andThen(removeDumps(crashDumps), Effect.sleep(Duration.millis(500)))));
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
    yield* Effect.forkScoped(Effect.flatMap(launched.broken, settle));
    const answered = (id: number, answer: Exit.Exit<unknown, BrowserFailure>) =>
      Effect.suspend(() => {
        const waiter = waiters.get(id);
        waiters.delete(id);
        return waiter === undefined ? Effect.void : Effect.asVoid(Deferred.done(waiter, answer));
      });
    const readPaused = options.signIn === undefined ? undefined : pausedReader(options.signIn);
    const heard = (event: typeof EventMessage.Type) => {
      if (event.method !== pausedMethod || readPaused === undefined) return Effect.asVoid(PubSub.publish(published, event));
      const paused = readPaused(event.params);
      return paused === undefined ? settle(new PipeEnded({ detail: "a held request without an id" })) : Effect.asVoid(PubSub.publish(published, { ...event, params: paused }));
    };
    const deliver = (frame: Uint8Array | Skipped) =>
      Effect.gen(function* () {
        if (!(frame instanceof Uint8Array)) return yield* "id" in frame ? answered(frame.id, Exit.fail(new AnswerTooLarge({ budget }))) : Effect.asVoid(PubSub.publish(published, frame));
        const message = Option.flatMap(Option.fromUndefinedOr(textOf(frame)), decodeMessage);
        if (Option.isNone(message)) return yield* settle(new PipeEnded({ detail: "a frame that is neither a reply nor an event" }));
        if (!("id" in message.value)) return yield* heard(message.value);
        const { id, result, error } = message.value;
        yield* answered(id, error === undefined ? Exit.succeed(result) : Exit.fail(new Refused({ method: String(id), detail: error.message })));
      });
    yield* Effect.forkScoped(
      launched.incoming.pipe(
        nulFrames(budget),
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
        const frame = nulFrame({ id, method, ...(params === undefined ? {} : { params }), ...(sessionId === undefined ? {} : { sessionId }) });
        if (frame.length > budget) return yield* new FrameTooLarge({ budget });
        const waiter = yield* Deferred.make<unknown, BrowserFailure>();
        waiters.set(id, waiter);
        const sent = yield* Effect.exit(launched.send(frame));
        if (sent._tag === "Failure") {
          const failure = new PipeEnded({ detail: "the request could not be written" });
          yield* settle(failure);
          return yield* failure;
        }
        const answer = yield* Effect.ensuring(
          Effect.timeoutOption(Deferred.await(waiter), within),
          Effect.sync(() => waiters.delete(id)),
        );
        if (Option.isNone(answer)) return yield* new NoAnswer({ method });
        return answer.value;
      }).pipe(Effect.mapError((failure) => (failure._tag === "Refused" ? new Refused({ method, detail: failure.detail }) : failure)));
    const created = yield* creationOf(launched.pid, table);
    yield* writeRecord(layout, { pid: launched.pid, created, profile: layout.profile });
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const result = yield* stopBrowser(launched, profileReleased(layout), yield* options.steps ?? Effect.succeed(stopSteps));
        yield* Deferred.succeed(stopped, result);
        if (result.resolved) yield* Effect.andThen(Effect.ignore(removeSessions(layout)), removeRecord(layout));
      }),
    );
    const version = yield* call("Browser.getVersion", undefined, undefined, options.firstAnswer ?? Duration.seconds(60)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(VersionReply)),
      Effect.catch((failure): Effect.Effect<never, NoAnswer | SetupFailed> => {
        if (failure._tag === "NoAnswer") return Effect.fail(failure);
        const reason = failure._tag === "SchemaError" ? failure.message : failure._tag;
        return Effect.flatMap(launched.lastWords, (words) => Effect.fail(new SetupFailed({ setup: "the first answer of Chrome", detail: words === "" ? reason : `${reason}: ${words}` })));
      }),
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
