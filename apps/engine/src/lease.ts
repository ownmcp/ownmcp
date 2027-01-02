import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type AppChromeExecutor, type Binding, bindAppChromeTab } from "@ownmcp.dev/browser/executor";
import { clearDisplay } from "@ownmcp.dev/browser/display";
import { startExtension } from "@ownmcp.dev/browser/empty-extension";
import type { BrowserFailure, Refused } from "@ownmcp.dev/browser/errors";
import { locate } from "@ownmcp.dev/browser/locator";
import { gateOf, type GateRules } from "@ownmcp.dev/browser/address-gate";
import { pagePresser } from "@ownmcp.dev/browser/page-presser";
import { inTurn, type PageTab, pageReader } from "@ownmcp.dev/browser/page-reader";
import { processTable } from "@ownmcp.dev/browser/processes";
import { accountLayout, accountLayouts, clearLeftovers, type Layout, legacyLayout, type ProcessTable, readRecord, resetProfiles, settledRows } from "@ownmcp.dev/browser/profile";
import { type Generation, generation, type Options, type Place, type StopSteps, stopSteps } from "@ownmcp.dev/browser/supervisor";
import { markOf } from "@ownmcp.dev/core/account";
import { asksToWait, cooldownUntil } from "@ownmcp.dev/core/dispatcher";
import { AccountPaused, type ExecutorFailure, type Identity, isSilent, type LeaseFailure, type PageExecutor, ReplyLost, SessionChanged, type SessionReply, SessionUnavailable } from "@ownmcp.dev/core/executor";
import type { HandOver, PressVisit } from "@ownmcp.dev/core/page-press";
import { said } from "@ownmcp.dev/core/log";
import { compileRecipe } from "@ownmcp.dev/core/recipe";
import { type CompiledRecipe, normalizeOrigin } from "@ownmcp.dev/format/document";
import { Array as Arr, Clock, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, PubSub, Result, Schedule, Schema, Scope, Semaphore, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { AccountRegistry, AccountSource, Recipes } from "./accounts.ts";
import { removed } from "./browser-folder.ts";
import { Candidates } from "./candidates.ts";
import { askEvery, type ChromeWatch, chromeWatch } from "./chrome-watch.ts";
import { AccountLease, ChromeMissing, FolderKept, noPause, NoSignIn, type PageLoads, type PersonAnswers, type PersonDoubt, type RecordingStanding, type SignInPause, type SignInRefusal, type SignInReport, type SignInWindow, type WindowEnd, type WindowFailure, WindowOpen } from "./dispatch.ts";
import { reported } from "./identity.ts";
import { FenceStore } from "./platform.ts";
import { type Call, departures, leaveWithin, type RunningCalls, runningCalls } from "./running-calls.ts";
import { type SignInArrivals, signInArrivals, windowEndOf } from "./sign-in-arrival.ts";
import { askedBeside, type HiddenTab } from "./sign-in-check.ts";
import { signInOrigin } from "./sign-in-finding.ts";
import { signInKept, type SignInsKept } from "./sign-in-kept.ts";
import { siteFolder, type SitePlace, siteProfiles } from "./site-profiles.ts";
import { watchingAt } from "./witness.ts";

export type Tab = { readonly origin: string; readonly subject: string; readonly evaluate: (expression: string) => Effect.Effect<unknown, SessionUnavailable> };

export type SignIn = (tab: Tab) => Effect.Effect<void, SessionUnavailable>;

export type Instrument = (account: string, chrome: Generation) => Effect.Effect<Generation, never, Scope.Scope>;

type FirstTabs = { readonly executors: ReadonlyMap<string, PageExecutor>; readonly reports: (pause: SignInPause) => Effect.Effect<ReadonlyMap<string, SignInReport>, SessionUnavailable>; readonly complete: boolean };

type Chrome = { readonly generation: Generation; readonly firstTabs: (loads: PageLoads) => Effect.Effect<FirstTabs, LeaseFailure>; readonly servesTools: () => boolean; readonly own: OwnPages; readonly beside: Beside; readonly settled: Effect.Effect<void>; readonly calls: RunningCalls; readonly idle: Effect.Effect<void>; readonly prepared: Effect.Effect<void>; readonly end: Effect.Effect<void> };

const Created = Schema.Struct({ targetId: Schema.String });
const Attached = Schema.Struct({ sessionId: Schema.String });
const Framed = Schema.Struct({ frameTree: Schema.Struct({ frame: Schema.Struct({ loaderId: Schema.String, url: Schema.String, unreachableUrl: Schema.optionalKey(Schema.String) }) }) });
const Carried = Schema.Struct({ cookies: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String, domain: Schema.String, path: Schema.String })) });
const Unreached = Schema.Struct({ frameTree: Schema.Struct({ frame: Schema.Struct({ unreachableUrl: Schema.String }) }) });
const Visited = Schema.Struct({ currentIndex: Schema.Number, entries: Schema.Array(Schema.Struct({ url: Schema.String })) });
const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });
const Measured = Schema.Struct({ result: Schema.Struct({ value: Schema.Tuple([Schema.Number, Schema.Number]) }) });
const PageCreated = Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.Literal("page"), openerId: Schema.optionalKey(Schema.String) }) });

const PageShown = Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.Literal("page"), subtype: Schema.optionalKey(Schema.Never), url: Schema.String }) });

const isPageCreated = Schema.is(PageCreated);

const isPageShown = Schema.is(PageShown);

const isDestroyed = Schema.is(Created);
const isAttached = Schema.is(Attached);

const isLogged = Schema.is(Schema.Struct({ entry: Schema.Struct({ text: Schema.String }) }));

const Targets = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, subtype: Schema.optionalKey(Schema.String) })) });

const requestsAtOnce = Number.MAX_SAFE_INTEGER;

const loadWithin = Duration.seconds(10);

const recoverWithin = Duration.seconds(1);

const answerWithin = Duration.seconds(5);

const firstAnswer = Duration.seconds(20);

const secondAnswer = Duration.seconds(30);

const silentSteps: StopSteps = { ...stopSteps, close: Duration.seconds(1), terminate: Duration.seconds(1) };

const hiddenWithin = Duration.seconds(5);

const hiddenLateWithin = Duration.minutes(5);

const hiddenRetry = Schedule.spaced(Duration.millis(25));

const pagesAskedAgain = Schedule.spaced(Duration.seconds(1));

const sizeWithoutScreen = { width: 1280, height: 720 };

type Doubt = { before: SignInsKept | undefined; isSameAt: ((origin: string) => boolean) | undefined; readonly proven: Set<string>; readonly sinceStart: boolean };

const refusedBy = (reply: SessionReply): Effect.Effect<SignInRefusal | undefined> => {
  if (reply.status !== 403 && reply.status < 500 && !asksToWait(reply)) return Effect.undefined;
  return reply.headers["retry-after"] === undefined ? Effect.succeed({ _tag: "Denied" }) : Effect.map(cooldownUntil(reply), (cooldown) => ({ _tag: "Throttled", ...cooldown }));
};

const withoutFolder = (text: string) => text.replaceAll(/(?<=[\\/]browser[\\/])(?:[0-9a-f]{2})+/g, "[folder]");

const recovered = (layout: Layout, name: string, rows: ProcessTable, fresh: ProcessTable, deadline: number) =>
  Effect.matchEffect(
    Effect.flatMap(Clock.currentTimeMillis, (now) => clearLeftovers(layout, process.platform, rows, Duration.millis(Math.max(0, deadline - now)), Duration.zero, fresh)),
    {
      onFailure: (failure) => Effect.logWarning(`chrome of ${name} not recovered: ${failure._tag}, ${failure._tag === "ProfileHeld" ? failure.reason : withoutFolder(failure.detail)}`),
      onSuccess: (ended) => (ended === 0 ? Effect.void : Effect.logInfo(`chrome of ${name} recovered: ${ended} processes ended`)),
    },
  );

const unseen: PageLoads = () => Effect.void;

const pipeOpen = (chrome: Generation) =>
  Effect.match(chrome.call("Browser.getVersion", undefined, undefined, answerWithin), { onFailure: (failure) => failure._tag === "NoAnswer", onSuccess: () => true });

const unvisited: ReadonlySet<string | undefined> = new Set(["", "about:blank"]);

const connectionLost = /^(?:DNS_PROBE_|ERR_(?:ADDRESS_UNREACHABLE|CONNECTION_|EMPTY_RESPONSE|INTERNET_DISCONNECTED|NAME_|NETWORK_|PROXY_CONNECTION_FAILED|SOCKS_CONNECTION_|TIMED_OUT|TUNNEL_CONNECTION_FAILED))/u;

const loadedTab = (chrome: Generation, origin: string, targetId: string, sessionId: string, unavailable: SessionUnavailable, opening: Effect.Effect<unknown, BrowserFailure> = Effect.void) =>
  Effect.gen(function* () {
    const evaluate = (expression: string) =>
      Effect.map(Effect.flatMap(chrome.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId), Schema.decodeUnknownEffect(Evaluated)), ({ result }) => result.value);
    const page = Effect.orElseSucceed(
      evaluate(`document.readyState === "complete" && location.origin === ${JSON.stringify(origin)} || (location.protocol === "chrome-error:" ? document.querySelector(".error-code")?.textContent : location.href)`),
      () => undefined,
    );
    const unreached = Effect.map(Effect.flatMap(chrome.call("Page.getFrameTree", {}, sessionId), Schema.decodeUnknownEffect(Unreached)), ({ frameTree }) => URL.parse(frameTree.frame.unreachableUrl)?.origin);
    const unopened = Effect.map(Effect.flatMap(chrome.call("Page.getNavigationHistory", {}, sessionId, answerWithin), Schema.decodeUnknownEffect(Visited)), ({ currentIndex, entries }) => unvisited.has(entries[currentIndex]?.url));
    const lost = new ReplyLost({ operation: "page" });
    const ready = yield* Effect.timeoutOption(
      Effect.gen(function* () {
        yield* opening;
        for (let shown = yield* page; shown !== true; shown = yield* page) {
          if (typeof shown === "string" && connectionLost.test(shown) && (yield* unreached) === origin) return yield* lost;
          yield* Effect.sleep(Duration.millis(100));
        }
      }),
      loadWithin,
    );
    if (Option.isNone(ready)) return yield* (yield* Effect.orElseSucceed(unopened, () => false)) ? lost : unavailable;
    return { targetId, sessionId, evaluate: (expression: string) => Effect.mapError(evaluate(expression), () => unavailable) };
  });

const attached = (chrome: Generation, targetId: string) => Effect.flatMap(chrome.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Attached));

const screenOf = (chrome: Generation, sessionId: string) =>
  chrome.call("Runtime.evaluate", { expression: "[screen.width, screen.height]", returnByValue: true }, sessionId).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Measured)),
    Effect.map(({ result: { value: [width, height] } }) => (width > 0 && height > 0 ? { width, height } : sizeWithoutScreen)),
  );

const sized = (chrome: Generation, sessionId: string) =>
  Effect.flatMap(screenOf(chrome, sessionId), (size) =>
    Effect.catchTag(chrome.call("Emulation.setVisibleSize", size, sessionId), "Refused", () => chrome.call("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 0, mobile: false }, sessionId)),
  );

type OwnPages = { readonly lock: Semaphore.Semaphore; readonly ids: Set<string>; readonly recorded: Set<string> };

const ownPages = Effect.map(Semaphore.make(1), (lock): OwnPages => ({ lock, ids: new Set(), recorded: new Set() }));

const isOwnTab = (own: OwnPages) => (targetId: string) => own.lock.withPermit(Effect.sync(() => own.ids.has(targetId)));

const hiddenTarget = (chrome: Generation, unavailable: SessionUnavailable, own: OwnPages) =>
  Effect.gen(function* () {
    const asked: { waits: boolean; refusal: Refused | undefined } = { waits: true, refusal: undefined };
    const creating = Effect.flatMap(chrome.call("Target.createTarget", { url: "about:blank", background: true, hidden: true }, undefined, hiddenLateWithin), Schema.decodeUnknownEffect(Created)).pipe(
      Effect.tap(({ targetId }) => Effect.suspend(() => (asked.waits ? Effect.sync(() => own.ids.add(targetId)) : Effect.ignore(chrome.call("Target.closeTarget", { targetId }))))),
      Effect.tapError((failure) => Effect.sync(() => (asked.refusal = failure._tag === "Refused" ? failure : undefined))),
      Effect.retry({ while: (failure) => asked.waits && failure._tag === "Refused", schedule: hiddenRetry }),
      Effect.mapError((failure) => (failure._tag === "Refused" ? failure : unavailable)),
    );
    const answered = yield* Effect.forkDetach(Effect.raceFirst(creating, Effect.andThen(chrome.stopped, unavailable)));
    const created = yield* Effect.ensuring(
      Effect.timeoutOption(Fiber.join(answered), hiddenWithin),
      Effect.sync(() => (asked.waits = false)),
    );
    return Option.isSome(created) ? created.value : yield* asked.refusal ?? unavailable;
  });

const unlessLost = (unavailable: SessionUnavailable) => (failure: unknown) => (failure instanceof ReplyLost ? failure : unavailable);

export const programless = "ownmcp-no-program:";

const desktopTarget = (chrome: Generation, url: string, own: OwnPages, shown: { readonly windowState?: "minimized" } = {}) =>
  own.lock.withPermit(
    Effect.tap(Effect.flatMap(chrome.call("Target.createTarget", { url, newWindow: true, background: true, ...shown }), Schema.decodeUnknownEffect(Created)), (created) => Effect.sync(() => own.ids.add(created.targetId))),
  );

const programsRefused = (chrome: Generation, unavailable: SessionUnavailable, { targetId }: typeof Created.Type) =>
  Effect.gen(function* () {
    const events = yield* chrome.events;
    const { sessionId } = yield* attached(chrome, targetId);
    yield* chrome.call("Log.enable", {}, sessionId);
    const refused = Effect.gen(function* () {
      for (;;) {
        const event = yield* PubSub.take(events);
        if (event.sessionId === sessionId && event.method === "Log.entryAdded" && isLogged(event.params) && event.params.entry.text.includes(programless)) return;
      }
    });
    const asking = Effect.forever(Effect.andThen(chrome.call("Runtime.evaluate", { expression: `void (location.href = ${JSON.stringify(programless)})` }, sessionId), Effect.sleep(Duration.millis(20))));
    yield* Effect.raceFirst(refused, asking);
    return Effect.asVoid(Effect.mapError(chrome.call("Target.closeTarget", { targetId }, undefined, answerWithin), () => unavailable));
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({ duration: answerWithin, orElse: () => Effect.fail(unavailable) }),
    Effect.mapError(() => unavailable),
  );

const hiddenTabOn = (chrome: Generation, origin: string, unavailable: SessionUnavailable, own: OwnPages) =>
  Effect.gen(function* () {
    const empty = yield* hiddenTarget(chrome, unavailable, own);
    const close = yield* programsRefused(chrome, unavailable, empty);
    const { targetId } = yield* hiddenTarget(chrome, unavailable, own);
    yield* close;
    return yield* Effect.gen(function* () {
      const { sessionId } = yield* attached(chrome, targetId);
      yield* chrome.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
      yield* sized(chrome, sessionId);
      return yield* loadedTab(chrome, origin, targetId, sessionId, unavailable, chrome.call("Page.navigate", { url: `${origin}/`, transitionType: "auto_toplevel" }, sessionId));
    }).pipe(Effect.mapError(unlessLost(unavailable)));
  });

const desktopTabOn = (chrome: Generation, origin: string, unavailable: SessionUnavailable, own: OwnPages, opened: Effect.Effect<void, SessionUnavailable> = Effect.void) =>
  Effect.gen(function* () {
    const { targetId } = yield* desktopTarget(chrome, `${origin}/`, own);
    yield* opened;
    const { sessionId } = yield* attached(chrome, targetId);
    yield* chrome.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
    return yield* loadedTab(chrome, origin, targetId, sessionId, unavailable);
  }).pipe(Effect.mapError(unlessLost(unavailable)));

const desktopSiteOn = (chrome: Generation, origin: string, unavailable: SessionUnavailable, own: OwnPages) =>
  Effect.gen(function* () {
    const empty = yield* Effect.mapError(desktopTarget(chrome, "about:blank", own), () => unavailable);
    const close = yield* programsRefused(chrome, unavailable, empty);
    return yield* desktopTabOn(chrome, origin, unavailable, own, close);
  });

type Beside = Pick<PageTab, "create" | "prepare">;

type StartedFor = { readonly pause: SignInPause; readonly records: boolean };

const forCalls: StartedFor = { pause: noPause, records: false };

const focused = (chrome: Generation) => (sessionId: string) => chrome.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);

const hiddenBeside = (chrome: Generation, unavailable: SessionUnavailable, own: OwnPages): Beside => ({
  create: Effect.map(hiddenTarget(chrome, unavailable, own), ({ targetId }) => targetId),
  prepare: (sessionId) => Effect.andThen(focused(chrome)(sessionId), Effect.mapError(sized(chrome, sessionId), () => unavailable)),
});

const desktopBeside = (chrome: Generation, unavailable: SessionUnavailable, own: OwnPages): Beside => ({
  create: Effect.mapBoth(desktopTarget(chrome, "about:blank", own), { onFailure: () => unavailable, onSuccess: ({ targetId }) => targetId }),
  prepare: focused(chrome),
});

type TabPlace = { readonly open: typeof hiddenTabOn | typeof desktopSiteOn; readonly beside: typeof hiddenBeside; readonly targetType: Binding["targetType"]; readonly place: Place };

const tabPlaces: { readonly [system in NodeJS.Platform]?: TabPlace } = {
  darwin: { open: hiddenTabOn, beside: hiddenBeside, targetType: "other", place: "userDesktop" },
  win32: { open: desktopSiteOn, beside: desktopBeside, targetType: "page", place: "ownDesktop" },
  linux: { open: desktopSiteOn, beside: desktopBeside, targetType: "page", place: "ownDesktop" },
};

const tabPlace = tabPlaces[process.platform];

const hiddenAllowed = (chrome: Generation, layout: Layout, account: string, unavailable: SessionUnavailable, own: OwnPages) =>
  startExtension(chrome, path.join(layout.root, "stub")).pipe(
    Effect.catch((failure) =>
      Effect.gen(function* () {
        yield* Effect.logWarning(`the extension of account ${account} not started: ${failure._tag}${"detail" in failure ? `, ${withoutFolder(failure.detail)}` : ""}`);
        const window = yield* desktopTarget(chrome, "about:blank", own, { windowState: "minimized" });
        yield* hiddenTarget(chrome, unavailable, own);
        yield* chrome.call("Target.closeTarget", window, undefined, answerWithin);
      }),
    ),
    Effect.mapError(() => unavailable),
  );

const emptied = (layout: Layout, table: ProcessTable, unavailable: SessionUnavailable) =>
  Effect.gen(function* () {
    yield* clearLeftovers(layout, process.platform, table);
    const reset = yield* resetProfiles([layout], process.platform, table);
    if (reset._tag === "Pending" || existsSync(layout.profile)) return yield* unavailable;
  });

const foreignPages = (chrome: Generation, own: OwnPages, end: Effect.Effect<void>, beside: Scope.Scope) =>
  Effect.gen(function* () {
    const events = yield* chrome.events;
    yield* chrome.call("Target.setDiscoverTargets", { discover: true, filter: [{}] });
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        for (;;) {
          const event = yield* PubSub.take(events);
          if (event.method !== "Target.targetCreated" || !isPageCreated(event.params)) continue;
          const { targetId, openerId } = event.params.targetInfo;
          if (openerId !== undefined && own.recorded.has(openerId)) continue;
          if (yield* isOwnTab(own)(targetId)) continue;
          yield* Effect.ignore(chrome.call("Target.closeTarget", { targetId }));
          return yield* Effect.asVoid(Effect.forkIn(end, beside));
        }
      }),
    );
  });

const lostTab = (chrome: Generation, tabs: ReadonlySet<string>, end: Effect.Effect<void>, beside: Scope.Scope) =>
  Effect.gen(function* () {
    const events = yield* chrome.events;
    yield* chrome.call("Target.setDiscoverTargets", { discover: true, filter: [{}] });
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        for (;;) {
          const event = yield* PubSub.take(events);
          if (event.method === "Target.targetDestroyed" && isDestroyed(event.params) && tabs.has(event.params.targetId)) return yield* Effect.asVoid(Effect.forkIn(end, beside));
        }
      }),
    );
  });

const continueAtStartup = `(async () => {
  const name = "session.restore_on_startup";
  const read = () => new Promise((resolve) => chrome.settingsPrivate.getPref(name, ({ value }) => resolve(value)));
  if ((await read()) !== 1) await new Promise((resolve) => chrome.settingsPrivate.setPref(name, 1, "", resolve));
  return (await read()) === 1;
})()`;

const keepSignIn = (chrome: Generation, account: string, own: OwnPages, reading: boolean) =>
  Effect.gen(function* () {
    const { targetId, evaluate } = yield* desktopTabOn(chrome, "chrome://settings", new SessionUnavailable({ account }), own);
    const written = yield* Effect.option(evaluate(continueAtStartup));
    if (reading) yield* Effect.ignore(chrome.call("Target.closeTarget", { targetId }));
    return Option.contains(written, true);
  }).pipe(
    Effect.orElseSucceed(() => false),
    Effect.flatMap((written) => (written ? Effect.void : Effect.logWarning(`the startup setting of account ${account} not written`))),
  );

const pagesOf = (chrome: Generation) =>
  Effect.map(Effect.flatMap(chrome.call("Target.getTargets", { filter: [{}] }), Schema.decodeUnknownEffect(Targets)), ({ targetInfos }) =>
    targetInfos.flatMap(({ targetId, type, subtype }) => (type === "page" && subtype === undefined ? [targetId] : [])),
  );

const closedOwn = (chrome: Generation, own: OwnPages) =>
  Effect.suspend(() => Effect.forEach([...own.ids], (targetId) => Effect.andThen(Effect.sync(() => own.ids.delete(targetId)), Effect.ignore(chrome.call("Target.closeTarget", { targetId }, undefined, answerWithin))), { discard: true }));

export const besideTab = (chrome: Generation, origin: string, unavailable: SessionUnavailable) =>
  Effect.map(ownPages, (own): HiddenTab => ({ open: hiddenTabOn(chrome, origin, unavailable, own), close: closedOwn(chrome, own) }));

const allowedToFront = ({ pid }: Generation) => (process.platform === "win32" ? Effect.promise(async () => (await import("@ownmcp.dev/browser/windows")).allowForeground(pid)) : Effect.void);

const signInPage = (chrome: Generation, address: string, end: (why: WindowEnd) => Effect.Effect<void>, arrivals: Pick<SignInArrivals, "shows" | "gone">) =>
  Effect.gen(function* () {
    const events = yield* chrome.events;
    yield* chrome.call("Target.setDiscoverTargets", { discover: true, filter: [{}] });
    const { targetId } = yield* Effect.flatMap(chrome.call("Target.createTarget", { url: address, newWindow: true }), Schema.decodeUnknownEffect(Created));
    yield* Effect.forkScoped(Effect.andThen(chrome.ended, end("chromeEnded")));
    const opened = new Set([targetId]);
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        for (;;) {
          const event = yield* PubSub.take(events);
          if (event.method === "Target.targetCreated" && isPageCreated(event.params)) opened.add(event.params.targetInfo.targetId);
          if (isPageShown(event.params)) yield* arrivals.shows(event.params.targetInfo.targetId, event.params.targetInfo.url);
          if (event.method !== "Target.targetDestroyed") continue;
          if (isDestroyed(event.params)) {
            opened.delete(event.params.targetId);
            yield* arrivals.gone(event.params.targetId);
          }
          if ((yield* Effect.retry(pagesOf(chrome), pagesAskedAgain)).length === 0) return yield* end("personClosed");
        }
      }),
    );
    const open = Effect.suspend(() => (opened.size === 0 ? pagesOf(chrome) : Effect.succeed([...opened])));
    return Effect.ignore(Effect.flatMap(open, (pages) => Option.match(Arr.last(pages), { onNone: () => Effect.void, onSome: (latest) => Effect.andThen(allowedToFront(chrome), chrome.call("Target.activateTarget", { targetId: latest })) })));
  });

export const layerChromeLease = (data: string, signIn: SignIn = () => Effect.void, table: ProcessTable = processTable(), instrument: Instrument = (_, chrome) => Effect.succeed(chrome), every: Duration.Duration = askEvery) =>
  Layer.effect(AccountLease)(
    Effect.gen(function* () {
      const fence = yield* FenceStore;
      const accounts = yield* accountLayouts(data);
      const identities = yield* Effect.orElseSucceed(fence.use((held) => held.identities), () => []);
      const ownerOf = (folder: string) => Option.match(Arr.findFirst(identities, (held) => held.folder === folder), { onNone: () => "no known account", onSome: ({ account }) => `account ${account}` });
      const layouts: ReadonlyArray<readonly [Layout, string]> = [...accounts.map((layout) => [layout, ownerOf(layout.account)] as const), [legacyLayout(data), "the legacy profile"]];
      const recorded = yield* Effect.filter(layouts, ([layout]) => Effect.map(readRecord(layout), Option.isSome));
      const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(recoverWithin);
      let latest: Option.Option<Effect.Success<ProcessTable>> = Option.none();
      const listed = Effect.tap(table, (rows) => Effect.sync(() => (latest = Option.some(rows))));
      const rows = yield* Effect.cached(settledRows(process.platform, recorded.map(([layout]) => layout), recoverWithin, listed));
      yield* Effect.forEach(recorded, ([layout, name]) => recovered(layout, name, rows, listed, deadline), { concurrency: "unbounded", discard: true });
      const lastListed = Effect.flatMap(Clock.currentTimeMillis, (now) => Option.match(latest, { onNone: () => settledRows(process.platform, [], Duration.millis(Math.max(0, deadline - now)), listed), onSome: Effect.succeed }));
      if (process.platform === "linux")
        for (const layout of accounts) yield* Effect.catch(clearDisplay(layout, lastListed), ({ setup, detail }) => Effect.logWarning(`display of ${ownerOf(layout.account)} not recovered: ${setup}, ${withoutFolder(detail)}`));
      const source = yield* AccountSource;
      const recipes = yield* Recipes;
      const candidates = yield* Candidates;
      const registry = yield* AccountRegistry;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const lifetime = yield* Scope.fork(yield* Effect.scope, "parallel");
      const stopping = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(stopping, undefined));
      const accountScopes = new Map<string, Scope.Scope>();
      const chromes = new Map<string, Deferred.Deferred<Chrome, LeaseFailure>>();
      const live = new Map<string, Generation>();
      const windows = new Set<string>();
      const closing = new Map<string, Effect.Effect<void>>();
      const recordings = new Set<string>();
      const recordedTabs = new Map<string, number>();
      const doubts = new Map<string, Doubt>();
      const answered = new Set<string>();
      const sites = new Set<string>();
      const profiles = siteProfiles(data, table);
      yield* Effect.forkScoped(profiles.swept((folder) => sites.has(folder)));
      const closers = new Map<string, Effect.Effect<void>>();
      const forgetting = new Set<string>();
      const retiring = new Set<string>();
      const leaving = departures();
      const barred = (account: string) => forgetting.has(account) || retiring.has(account);
      const readable = (account: string) => (windows.has(account) ? undefined : live.get(account));

      const scopeOf = (account: string) => {
        const made = accountScopes.get(account) ?? Scope.forkUnsafe(lifetime, "sequential");
        accountScopes.set(account, made);
        return made;
      };

      const knownAs = (account: string) =>
        Effect.gen(function* () {
          const holds = (held: { readonly account: string }) => held.account === account;
          return (yield* source.current).find(holds) ?? (yield* candidates.current).find(holds);
        });

      const planOf = (account: string) =>
        Effect.gen(function* () {
          const unavailable = new SessionUnavailable({ account });
          if (sites.has(account)) return { anonymous: false, bindings: [], recipe: undefined, layout: accountLayout(data, account) };
          const known = yield* knownAs(account);
          const recipe = known === undefined ? Option.none() : recipes.of(known.integration);
          if (known?.folder === undefined || Option.isNone(recipe)) return yield* unavailable;
          const anonymous = recipe.value.document.auth.kind === "anonymous";
          const bindings = yield* Effect.forEach([...recipe.value.origins.keys()], (origin) =>
            Effect.gen(function* () {
              const subject = known.bindings.find((binding) => binding.origin === origin)?.subject;
              const compiled = compileRecipe(recipe.value, { account, device: source.device, generation: 0, subject });
              if (Result.isFailure(compiled)) return yield* Effect.die(said`The recipe does not compile`.because({ _tag: compiled.failure._tag }));
              const proof = compiled.success.probes[origin];
              if (proof === undefined) return yield* Effect.die(new Error(`The recipe of ${recipe.value.document.id} declares no probe for ${origin}.`));
              const identity: Identity | undefined = anonymous ? { _tag: "Anonymous" } : subject === undefined ? undefined : { _tag: "Subject", subject };
              return { origin, identity, proof, watching: watchingAt(origin, recipe.value, recipes, registry, account, Effect.asVoid(resting(account))) };
            }),
          );
          return { anonymous, bindings, recipe: recipe.value, layout: accountLayout(data, known.folder) };
        });

      const pausedOnce = (account: string) =>
        Effect.flatMap(Stream.runHead(Stream.filter(source.changes, (rows) => rows.some((row) => row.account === account && row.paused === true))), (rows) => (Option.isSome(rows) ? Effect.fail(new AccountPaused({ account })) : Effect.never));

      const watched = (account: string, executor: AppChromeExecutor, end: Effect.Effect<void>, running: Semaphore.Semaphore, preparing: Semaphore.Semaphore, beside: Scope.Scope, { called, written }: ChromeWatch, sessionId: string, proven: (doubt: Doubt | undefined) => Effect.Effect<void>): PageExecutor => {
        const proving = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.suspend(() => Effect.tap(effect, proven(doubtOf(account))));
        const ending = <A, E, R>(effect: Effect.Effect<A, E | ExecutorFailure, R>) => Effect.tapError(effect, (failure) => (failure instanceof SessionChanged ? Effect.asVoid(Effect.forkIn(end, beside)) : Effect.void));
        return {
          name: executor.name,
          prepare: (request) => preparing.withPermit(called(sessionId, proving(ending(executor.prepare(request))))),
          read: (request) => running.withPermit(called(sessionId, proving(ending(executor.read(request))))),
          write: (request) => running.withPermit(called(sessionId, written(sessionId, request, proving(ending(executor.write(request)))))),
          visits: (call, walk) => Effect.raceFirst(called(sessionId, ending(executor.visits(call, walk))), pausedOnce(account)),
          presses: <E>(visit: PressVisit, handOver: HandOver<E>) =>
            Effect.flatMap(Deferred.make<void>(), (submitted) => {
              const paused = Effect.raceFirst(Effect.asSome(Effect.flip(pausedOnce(account))), Effect.as(Deferred.await(submitted), Option.none()));
              const pressed = executor.presses<E>(visit, (submit) => handOver((notAfter) => Effect.andThen(Deferred.succeed(submitted, undefined), submit(notAfter))));
              return Effect.raceFirst(called(sessionId, ending(pressed)), Effect.flatMap(paused, (stop) => (Option.isSome(stop) ? Effect.fail(stop.value) : Effect.never)));
            }),
        };
      };

      const launchedIn = (scope: Scope.Scope, account: string, layout: Layout, place: Place, fresh: boolean, { steps = Effect.succeed(stopSteps), ...limits }: Pick<Options<never>, "firstAnswer" | "steps"> = {}) =>
        Effect.gen(function* () {
          const unavailable = new SessionUnavailable({ account });
          const { executable } = yield* Effect.mapError(locate, ({ reason }) => new ChromeMissing({ account, reason }));
          const admitted = Effect.flatMap(fence.open, (open) => (open ? Effect.void : Effect.fail(unavailable)));
          let launched: Generation | undefined;
          let answers = true;
          yield* Scope.addFinalizer(
            scope,
            Effect.suspend(() =>
              launched === undefined ? Effect.void : Effect.flatMap(launched.stopped, ({ step, resolved }) => Effect.logInfo(`chrome of account ${account} stopped at step ${step}${resolved ? "" : ", processes left"}`)),
            ),
          );
          launched = yield* generation({ executable, layout, table, admission: fresh ? Effect.andThen(admitted, emptied(layout, table, unavailable)) : admitted, place, keepsSignIn: !fresh, ...limits, steps: Effect.suspend(() => (answers ? steps : Effect.succeed(silentSteps))) }).pipe(
            Effect.tapError((failure) => Effect.logWarning(`chrome of account ${account} not started: ${failure._tag === "SetupFailed" ? `${failure.setup}, ${withoutFolder(failure.detail)}` : failure._tag}`)),
            Effect.mapError((failure) => {
              answers = failure._tag !== "NoAnswer";
              return answers ? unavailable : new SessionUnavailable({ account, reason: "chromeSilent" });
            }),
          );
          return yield* instrument(account, launched);
        }).pipe(Scope.provide(scope), Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const isMarked = (account: string) => Effect.map(Effect.orElseSucceed(registry.known, () => []), (rows) => markOf(rows.find((row) => row.account === account)?.held) !== undefined);

      const isPaused = (account: string) => Effect.map(Effect.orElseSucceed(source.known, () => []), (rows) => rows.some((row) => row.account === account && row.state === "paused"));

      const isSigningIn = (account: string) => Effect.map(candidates.current, (signingIn) => signingIn.some((held) => held.account === account));

      const isStopped = (account: string) => Effect.flatMap(isSigningIn(account), (signingIn) => (signingIn ? Effect.succeed(false) : isMarked(account)));

      const isClosed = (account: string) => barred(account) || windows.has(account);

      const started = (account: string, made: Deferred.Deferred<Chrome, LeaseFailure>, { pause, records }: StartedFor, answersWithin: Duration.Duration) =>
        Effect.gen(function* () {
          const unavailable = new SessionUnavailable({ account });
          if (tabPlace === undefined || (!records && (yield* isStopped(account))) || isClosed(account) || (yield* Deferred.isDone(stopping))) return yield* unavailable;
          yield* Effect.mapError(pause.over, () => unavailable);
          const { anonymous, bindings, recipe, layout } = yield* planOf(account);
          const beside = scopeOf(account);
          const scope = yield* Scope.fork(beside, "sequential");
          return yield* Effect.gen(function* () {
            let steps: StopSteps = stopSteps;
            const chrome = yield* Effect.mapError(launchedIn(scope, account, layout, tabPlace.place, anonymous, { firstAnswer: answersWithin, steps: Effect.sync(() => steps) }), (failure) => (failure._tag === "ChromeMissing" ? unavailable : failure));
            const retired = yield* Effect.cached(
              Effect.uninterruptible(
                Effect.andThen(
                  Scope.close(scope, Exit.void),
                  Effect.sync(() => {
                    if (chromes.get(account) === made) chromes.delete(account);
                  }),
                ),
              ),
            );
            const calls = runningCalls();
            const endBy = (stopped: Effect.Effect<void>) =>
              Effect.andThen(
                Effect.andThen(
                  Effect.sync(() => {
                    if (live.get(account) === chrome) live.delete(account);
                  }),
                  calls.over,
                ),
                stopped,
              );
            const end = endBy(retired);
            const current = Effect.sync(() => Option.fromUndefinedOr(readable(account)));
            const own = yield* ownPages;
            const place = tabPlace.beside(chrome, unavailable, own);
            const tabs = new Set<string>();
            const silentEnd = Effect.flatMap(Effect.forkIn(endBy(Effect.andThen(Effect.sync(() => (steps = silentSteps)), retired)), beside), Fiber.join);
            const watch = chromeWatch(chrome, { scope, every, ends: { network: silentEnd, page: renew([account]) } });
            const running = yield* Semaphore.make(requestsAtOnce);
            const preparing = yield* Semaphore.make(requestsAtOnce);
            if (anonymous) yield* Effect.mapError(Scope.provide(foreignPages(chrome, own, end, beside), scope), () => unavailable);
            yield* Effect.mapError(Scope.provide(lostTab(chrome, tabs, end, beside), scope), () => unavailable);
            if (process.platform === "darwin") yield* hiddenAllowed(chrome, layout, account, unavailable, own);
            yield* Effect.mapError(chrome.call("Browser.setDownloadBehavior", { behavior: "deny" }), () => unavailable);
            const settled = yield* Effect.cached(Effect.suspend(() => (!anonymous && tabPlace.place === "ownDesktop" ? keepSignIn(chrome, account, own, true) : Effect.void)));
            const opening = (loads: PageLoads) =>
              Effect.gen(function* () {
                const executors = new Map<string, PageExecutor>();
                const identities = new Map<string, (pause: SignInPause) => Effect.Effect<SignInReport, SessionUnavailable>>();
                let pages: Generation | undefined;
                for (const { origin, identity, proof, watching } of bindings) {
                  yield* loads(origin);
                  const tab = yield* Effect.mapError(tabPlace.open(chrome, origin, unavailable, own), unlessLost(unavailable));
                  tabs.add(tab.targetId);
                  pages ??= watch.heard(tab.sessionId);
                  const pageTab: PageTab = { account, origin, ...place };
                  if (identity?._tag === "Subject") yield* signIn({ origin, subject: identity.subject, evaluate: tab.evaluate });
                  const { identify, executorFor } = yield* bindAppChromeTab({ generation: watch.heard(tab.sessionId), current, target: tab.targetId, targetType: tabPlace.targetType, account, origin, proof, reader: pageReader(pages, pageTab), presser: pagePresser(pages, pageTab), whilePressing: (work) => running.withPermit(work), ...watching, moved: Effect.asVoid(Effect.forkIn(end, beside)) });
                  identities.set(origin, (pause) => reported(identify(pause.at(origin)), unavailable));
                  if (identity !== undefined) executors.set(origin, watched(account, executorFor(identity), end, running, preparing, beside, watch, tab.sessionId, (doubt) => (identity._tag === "Subject" ? provenIn(account, doubt, [origin], bindings) : Effect.void)));
                }
                yield* settled;
                const reports: FirstTabs["reports"] = (pause) => running.withPermit(Effect.map(Effect.forEach(identities, ([origin, report]) => Effect.map(report(pause), (found) => [origin, found] as const)), (found) => new Map(found)));
                return { executors, reports, complete: !isPartial } satisfies FirstTabs;
              });
            const first = yield* Deferred.make<FirstTabs, LeaseFailure>();
            let isAsked = false;
            const isPartial = bindings.some(({ identity }) => identity === undefined);
            const firstTabs = (loads: PageLoads) =>
              Effect.suspend(() => {
                if (isAsked) return Deferred.await(first);
                isAsked = true;
                const opened = Effect.flatMap(Effect.exit(Effect.tapError(opening(loads), () => end)), (exit) => Deferred.done(first, exit));
                return Effect.andThen(Effect.forkIn(opened, beside), Deferred.await(first));
              });
            if (!records) yield* firstTabs(unseen);
            live.set(account, chrome);
            yield* Effect.forkIn(Effect.andThen(chrome.ended, end), beside);
            return { generation: chrome, firstTabs, servesTools: () => isAsked && !isPartial, own, beside: place, settled, calls, idle: running.withPermits(requestsAtOnce)(Effect.void), prepared: preparing.withPermits(requestsAtOnce)(Effect.void), end } satisfies Chrome;
          }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
        });

      const prepared = (held: Scope.Scope, account: string, layout: Layout, place: Place, pause: SignInPause) => {
        const within = (answersWithin: Duration.Duration) =>
          Effect.acquireUseRelease(
            Scope.fork(held, "sequential"),
            (scope) => Effect.flatMap(launchedIn(scope, account, layout, place, false, { firstAnswer: answersWithin }), (chrome) => Effect.flatMap(ownPages, (own) => keepSignIn(chrome, account, own, false))),
            (scope) => Scope.close(scope, Exit.void),
          );
        return Effect.ignore(Effect.catchIf(within(firstAnswer), isSilent, () => Effect.andThen(pause.over, within(secondAnswer))));
      };

      const startedAgain = (account: string, made: Deferred.Deferred<Chrome, LeaseFailure>, wanted: StartedFor) =>
        Effect.gen(function* () {
          if ((yield* isPaused(account)) && !(yield* isSigningIn(account))) return yield* new AccountPaused({ account });
          return yield* started(account, made, wanted, secondAnswer);
        });

      const chromeOf = (account: string, since: number, wanted: StartedFor): Effect.Effect<Chrome, LeaseFailure> =>
        Effect.suspend(() => {
          if (isClosed(account)) return Effect.fail(new SessionUnavailable({ account }));
          const next = Effect.flatMap(leaving.over(account, since), (over) => (over ? chromeOf(account, since, wanted) : Effect.fail(new SessionUnavailable({ account }))));
          if (leaving.has(account)) return next;
          const known = chromes.get(account);
          const ready = (made: Deferred.Deferred<Chrome, LeaseFailure>) =>
            Effect.flatMap(Deferred.await(made), (chrome): Effect.Effect<Chrome, LeaseFailure> => {
              if (leaving.has(account)) return next;
              return live.get(account) === chrome.generation ? Effect.succeed(chrome) : Effect.andThen(chrome.end, chromeOf(account, since, wanted));
            });
          if (known !== undefined) return ready(known);
          const made = Deferred.makeUnsafe<Chrome, LeaseFailure>();
          chromes.set(account, made);
          const start = Effect.flatMap(Effect.exit(Effect.catchIf(started(account, made, wanted, firstAnswer), isSilent, () => startedAgain(account, made, wanted))), (exit) =>
            Effect.andThen(
              Effect.sync(() => {
                if (Exit.isFailure(exit) && chromes.get(account) === made) chromes.delete(account);
              }),
              Deferred.done(made, exit),
            ),
          );
          return Effect.andThen(Effect.forkIn(start, scopeOf(account)), ready(made));
        });

      const openChromeOf = (account: string, wanted = forCalls) => (since: number) =>
        Effect.flatMap(chromeOf(account, since, wanted), (chrome) => Effect.flatMap(pipeOpen(chrome.generation), (open) => (open ? Effect.succeed(chrome) : Effect.andThen(Effect.flatMap(Effect.forkIn(chrome.end, scopeOf(account)), Fiber.join), chromeOf(account, since, wanted)))));

      const endedWhile = (stopped: Effect.Effect<boolean>, account: string, chrome: Chrome) =>
        Effect.andThen(
          Effect.andThen(chrome.prepared, chrome.idle),
          Effect.flatMap(stopped, (ends) => (ends && !windows.has(account) ? chrome.end : Effect.void)),
        );

      const endedWhilePaused = (account: string, chrome: Chrome) => endedWhile(isPaused(account), account, chrome);

      const keptIn = (chrome: Generation, recipe: CompiledRecipe) => Effect.orElseSucceed(Effect.map(chrome.call("Storage.getCookies", {}), signInKept(recipe)), () => undefined);

      const doubtedBy = (account: string, { recipe }: Effect.Success<ReturnType<typeof planOf>>) => {
        if (recipe === undefined) return () => Effect.void;
        const known = doubts.get(account);
        const former = known?.sinceStart === true ? undefined : known;
        const doubt: Doubt = { before: former?.before, isSameAt: undefined, proven: new Set(), sinceStart: false };
        doubts.set(account, doubt);
        return (chrome: Generation) => (former === undefined ? Effect.map(keptIn(chrome, recipe), (kept) => void (doubt.before = kept)) : Effect.void);
      };

      const doubtOf = (account: string) => {
        if (sites.has(account)) return undefined;
        if (!doubts.has(account) && !answered.has(account)) doubts.set(account, { before: undefined, isSameAt: () => true, proven: new Set(), sinceStart: true });
        return doubts.get(account);
      };

      const settledBy = (account: string, doubt: Doubt | undefined) =>
        Effect.sync(() => {
          if (doubt === undefined || doubts.get(account) !== doubt) return;
          doubts.delete(account);
          answered.add(account);
        });

      const provenIn = (account: string, doubt: Doubt | undefined, origins: ReadonlyArray<string>, bindings: ReadonlyArray<{ readonly origin: string }>) =>
        Effect.suspend(() => {
          for (const origin of origins) doubt?.proven.add(origin);
          return bindings.every(({ origin }) => doubt?.proven.has(origin)) ? settledBy(account, doubt) : Effect.void;
        });

      const shownIn = <A>(account: string, layout: Layout, pause: SignInPause, pageIn: (chrome: Generation, end: (why: WindowEnd) => Effect.Effect<void>) => Effect.Effect<A, BrowserFailure | Schema.SchemaError, Scope.Scope>): Effect.Effect<{ readonly ended: Effect.Effect<WindowEnd>; readonly raise: A }, WindowFailure, Scope.Scope> =>
        Effect.gen(function* () {
          const unavailable = new SessionUnavailable({ account });
          if (tabPlace === undefined) return yield* unavailable;
          if (windows.has(account)) return yield* new WindowOpen({ account });
          yield* pause.over;
          const ended = yield* Deferred.make<WindowEnd>();
          let reason: WindowEnd | undefined;
          const claimed = Effect.gen(function* () {
            if (!sites.has(account) && (yield* knownAs(account)) === undefined) return yield* unavailable;
            if (windows.has(account)) return yield* new WindowOpen({ account });
            if (barred(account)) return yield* unavailable;
            windows.add(account);
            const held = yield* Scope.fork(scopeOf(account), "sequential");
            yield* Scope.addFinalizer(
              held,
              Effect.suspend(() => {
                windows.delete(account);
                closing.delete(account);
                closers.delete(account);
                return Deferred.succeed(ended, reason ?? "chromeEnded");
              }),
            );
            const scope = yield* Scope.fork(held, "sequential");
            const closed = yield* Effect.cached(Effect.uninterruptible(Scope.close(held, Exit.void)));
            const close = (why: WindowEnd) =>
              Effect.suspend(() => {
                reason ??= why;
                return closed;
              });
            closers.set(account, close("scopeClosed"));
            return { held, scope, close };
          });
          const { held, scope, close } = yield* Effect.acquireRelease(claimed, (made) => made.close("scopeClosed"));
          const end = (why: WindowEnd) => Effect.asVoid(Effect.forkIn(close(why), scopeOf(account)));
          const raise = yield* Effect.gen(function* () {
            const reading = chromes.get(account);
            const invisible = reading === undefined ? Option.none() : yield* Effect.option(Deferred.await(reading));
            yield* Option.match(invisible, { onSome: (chrome) => Effect.andThen(chrome.idle, chrome.end), onNone: () => (tabPlace.place === "ownDesktop" ? prepared(scope, account, layout, tabPlace.place, pause) : Effect.void) });
            yield* pause.over;
            const shown = launchedIn(scope, account, layout, "userDesktop", false);
            const first = Effect.flatMap(Scope.fork(scope, "sequential"), (tried) => Effect.onError(launchedIn(tried, account, layout, "userDesktop", false, { firstAnswer }), () => Scope.close(tried, Exit.void)));
            const before = doubtedBy(account, yield* planOf(account));
            const chrome = yield* tabPlace.place === "ownDesktop" ? shown : Effect.catchIf(first, isSilent, () => Effect.andThen(pause.over, shown));
            yield* before(chrome);
            const isOpen = Effect.suspend(() => (reason === undefined ? pipeOpen(chrome) : Effect.succeed(false)));
            closing.set(account, Effect.flatMap(isOpen, (open) => (open ? Effect.void : Effect.asVoid(Deferred.await(ended)))));
            return yield* Scope.provide(pageIn(chrome, end), scope);
          }).pipe(
            Effect.mapError((failure) => (failure._tag === "ChromeMissing" || failure._tag === "SignInPaused" ? failure : unavailable)),
            Effect.forkIn(held),
            Effect.flatMap((opening) => Effect.flatMap(Fiber.await(opening), (exit) => (Exit.hasInterrupts(exit) ? Effect.fail(unavailable) : exit))),
            Effect.onError(() => close("chromeEnded")),
          );
          return { ended: Deferred.await(ended), raise };
        });

      const raisedBy = ({ ended, raise }: { readonly ended: Effect.Effect<WindowEnd>; readonly raise: Effect.Effect<void> }) => ({ ended, raise: Effect.raceFirst(Effect.asVoid(ended), Effect.andThen(Effect.yieldNow, raise)) });

      const signInWindow = (account: string, origin: string, pause = noPause): Effect.Effect<SignInWindow, WindowFailure, Scope.Scope> =>
        Effect.gen(function* () {
          const unavailable = new SessionUnavailable({ account });
          const { anonymous, bindings, recipe, layout } = yield* planOf(account);
          if (anonymous) return yield* new NoSignIn({ account });
          const binding = bindings.find((held) => held.origin === origin);
          if (binding === undefined || recipe === undefined) return yield* unavailable;
          const asksNoMore = yield* Deferred.make<SignInRefusal | undefined>();
          const arrivalsIn = (chrome: Generation, end: (why: WindowEnd) => Effect.Effect<void>) =>
            Effect.gen(function* () {
              const arrivals = signInArrivals(recipe.document, origin);
              const check = askedBeside(binding, { generation: chrome, account, targetType: "other" }, yield* besideTab(chrome, origin, unavailable), pause);
              yield* Effect.forkScoped(Effect.flatMap(arrivals.verdict(check, pause.begins), (verdict) => (verdict._tag === "AsksNoMore" ? Deferred.succeed(asksNoMore, verdict.refusal) : end(windowEndOf[verdict._tag]))));
              return arrivals;
            });
          const shown = yield* shownIn(account, layout, pause, (chrome, end) => Effect.flatMap(arrivalsIn(chrome, end), (arrivals) => signInPage(chrome, `${origin}/`, end, arrivals)));
          return { ...raisedBy(shown), asksNoMore: Deferred.await(asksNoMore) };
        });

      const standingOf = (account: string, { generation: held, target, targetType }: Pick<Binding, "generation" | "target" | "targetType">, session: string) => {
        const unavailable = new SessionUnavailable({ account });
        let last: { readonly page: string; readonly standing: RecordingStanding } | undefined;
        let quietUntil = 0;
        const frame = Effect.map(Effect.flatMap(held.call("Page.getFrameTree", {}, session), Schema.decodeUnknownEffect(Framed)), ({ frameTree }) => frameTree.frame);
        const carriedTo = (url: string) =>
          Effect.map(Effect.flatMap(held.call("Network.getCookies", { urls: [url] }, session), Schema.decodeUnknownEffect(Carried)), ({ cookies }) =>
            cookies.map(({ domain, path, name, value }) => JSON.stringify([domain, path, name, value])).sort(),
          );
        const asked = (origin: string | undefined): Effect.Effect<RecordingStanding, SessionChanged | SessionUnavailable> =>
          Effect.gen(function* () {
            const { anonymous, bindings } = yield* planOf(account);
            const binding = bindings.find((each) => each.origin === origin);
            if (anonymous || bindings.length === 0) return "none";
            if (binding === undefined) return "unknown";
            const { identity, proof, watching } = binding;
            const sessions: Array<string> = [];
            const own: Generation = {
              ...held,
              call: (method, params, sessionId, within) => Effect.tap(held.call(method, params, sessionId, within), (reply) => Effect.sync(() => void (method === "Target.attachToTarget" && isAttached(reply) && sessions.push(reply.sessionId)))),
            };
            yield* Effect.addFinalizer(() => Effect.forEach(sessions, (sessionId) => Effect.ignore(held.call("Target.detachFromTarget", { sessionId })), { discard: true }));
            const { identify } = yield* bindAppChromeTab({ generation: own, current: Effect.succeedSome(held), target, targetType, account, origin: binding.origin, proof });
            const report = yield* reported(identify({}), unavailable);
            if (report._tag === "Throttled") quietUntil = report.until;
            const seen = yield* watching.witness ?? Effect.succeed(() => Effect.void);
            if (report._tag === "SignedOut") {
              yield* seen("signedOut");
              return "signedOut";
            }
            if (report._tag !== "Subject" || identity?._tag !== "Subject") return "unknown";
            if (report.subject !== identity.subject) return "otherAccount";
            yield* seen("signedIn");
            return "signedIn";
          }).pipe(Effect.scoped);
        return Effect.gen(function* () {
          const { loaderId, url } = yield* frame;
          const page = createHash("sha256").update(JSON.stringify([loaderId, URL.parse(url)?.origin, yield* carriedTo(url)])).digest("hex");
          if (last?.page === page) return last.standing;
          last = undefined;
          if ((yield* Clock.currentTimeMillis) < quietUntil) return "unknown";
          const standing: RecordingStanding = yield* asked(URL.parse(url)?.origin);
          if ((yield* frame).loaderId !== loaderId) return "unknown";
          if (standing !== "unknown") last = { page, standing };
          return standing;
        }).pipe(Effect.orElseSucceed((): RecordingStanding => "unknown"));
      };

      const unwatched: Pick<SignInArrivals, "shows" | "gone"> = { shows: () => Effect.void, gone: () => Effect.void };

      const leftByRecording = (account: string) =>
        Effect.suspend(() => {
          const made = chromes.get(account);
          if (made === undefined) return Effect.void;
          const ending = (chrome: Chrome) =>
            Effect.suspend(() => {
              if (live.get(account) !== chrome.generation) return chrome.end;
              if (chrome.servesTools() || recordedTabs.has(account) || leaving.has(account)) return Effect.void;
              return Effect.flatMap(leaves(account, Effect.succeed(chrome), leaveWithin), Fiber.join);
            });
          const ended = Effect.forkIn(Effect.ignore(Effect.flatMap(Deferred.await(made), ending)), lifetime);
          return Effect.flatMap(Effect.zip(Deferred.isDone(made), ended), ([isStarted, work]) => (isStarted ? Fiber.join(work) : Effect.void));
        });

      const recordsIn = (account: string) =>
        Effect.acquireRelease(
          Effect.sync(() => recordedTabs.set(account, (recordedTabs.get(account) ?? 0) + 1)),
          () =>
            Effect.suspend(() => {
              const left = (recordedTabs.get(account) ?? 1) - 1;
              if (left > 0) return Effect.sync(() => void recordedTabs.set(account, left));
              recordedTabs.delete(account);
              return leftByRecording(account);
            }),
        );

      const recordingTab = (account: string, rules: Pick<GateRules, "opens" | "shows">) =>
        Effect.gen(function* () {
          const unavailable = new SessionUnavailable({ account });
          yield* Effect.suspend(() => closing.get(account) ?? Effect.void);
          yield* recordsIn(account);
          const chrome = yield* Effect.flatMap(Clock.currentTimeMillis, openChromeOf(account, { pause: noPause, records: true }));
          const { generation: held, own, beside: place } = chrome;
          const gate = yield* Effect.mapError(gateOf(held, { ...rules, isOwn: isOwnTab(own) }), () => unavailable);
          const events = yield* held.events;
          const created = Effect.mapError(Effect.tap(place.create, (made) => Effect.sync(() => own.recorded.add(made))), () => unavailable);
          const target = yield* Effect.acquireRelease(inTurn(held, created), (made) =>
            Effect.gen(function* () {
              yield* Effect.ignore(held.call("Target.closeTarget", { targetId: made }, undefined, answerWithin));
              own.recorded.delete(made);
              own.ids.delete(made);
            }),
          );
          const session = yield* Effect.gen(function* () {
            const { sessionId } = yield* attached(held, target);
            yield* held.call("Page.enable", {}, sessionId);
            yield* place.prepare(sessionId);
            yield* gate.guards({ target, session: sessionId });
            return sessionId;
          }).pipe(Effect.mapError(() => unavailable));
          yield* chrome.settled;
          const closed = yield* Effect.forkScoped(
            Effect.gen(function* () {
              for (;;) {
                const event = yield* PubSub.take(events);
                if (event.method === "Target.targetDestroyed" && isDestroyed(event.params) && event.params.targetId === target) return;
              }
            }),
          );
          const standing = standingOf(account, { generation: held, target, targetType: tabPlace?.targetType ?? "page" }, session);
          const page = Effect.mapBoth(Effect.flatMap(held.call("Page.getFrameTree", {}, session), Schema.decodeUnknownEffect(Framed)), {
            onFailure: () => unavailable,
            onSuccess: ({ frameTree: { frame: { url, unreachableUrl } } }) => ({ address: unreachableUrl ?? url, origin: normalizeOrigin(URL.parse(url)?.origin ?? ""), isEmpty: url === "about:blank" || url === "" }),
          });
          return { generation: held, target, page, standing, current: Effect.sync(() => Option.fromUndefinedOr(readable(account))), refused: gate.refused, gone: Effect.raceFirst(Fiber.join(closed), Effect.asVoid(held.ended)) };
        });

      const recording = (account: string) =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.suspend(() => (recordings.has(account) ? Effect.fail(new SessionUnavailable({ account })) : Effect.sync(() => recordings.add(account)))),
            () => Effect.andThen(Effect.sync(() => recordings.delete(account)), resting(account)),
          );
          return {
            tab: (rules: Pick<GateRules, "opens" | "shows">) => recordingTab(account, rules),
            doubt: Effect.sync((): PersonDoubt | undefined => {
              const doubt = doubtOf(account);
              return doubt === undefined ? undefined : { settled: settledBy(account, doubt) };
            }),
            doubted: Effect.sync(() => void (sites.has(account) || doubts.set(account, { before: undefined, isSameAt: () => false, proven: new Set(), sinceStart: false }))),
            answers: (loads: PageLoads) => answersIn(account, loads),
            show: (address: string) => Effect.flatMap(planOf(account), ({ layout }) => Effect.map(shownIn(account, layout, noPause, (chrome, end) => signInPage(chrome, address, end, unwatched)), raisedBy)),
            holdsSignIn: Effect.succeed(true),
          };
        });

      const sameSignInOf = (account: string, doubt: Doubt | undefined, recipe: CompiledRecipe) =>
        Effect.gen(function* () {
          if (doubt === undefined) return () => true;
          const chrome = readable(account);
          const kept = doubt.isSameAt !== undefined || chrome === undefined ? undefined : yield* keptIn(chrome, recipe);
          if (kept !== undefined) doubt.isSameAt ??= (origin) => doubt.before !== undefined && doubt.before.get(origin) === kept.get(origin);
          return doubt.isSameAt ?? (() => false);
        });

      const answersIn = (account: string, loads: PageLoads): Effect.Effect<PersonAnswers, LeaseFailure> =>
        Effect.gen(function* () {
          const { anonymous, bindings, recipe } = yield* planOf(account);
          if (anonymous || recipe === undefined) return new Map();
          const isSameAt = yield* sameSignInOf(account, doubtOf(account), recipe);
          const refusals = new Map<string, SignInRefusal>();
          const listening: SignInPause = { ...noPause, at: (origin) => ({ heard: (reply) => Effect.map(refusedBy(reply), (refusal) => void (refusal !== undefined && refusals.set(origin, refusal))) }) };
          const reports = yield* Effect.catchTag(identify(account, listening, { ...forCalls, records: true }, loads), "NoSignIn", () => new SessionUnavailable({ account }));
          return new Map(
            bindings.map(({ origin, identity }) => {
              const report = reports.get(origin);
              return [origin, { report: (report?._tag === "Changed" ? refusals.get(origin) : undefined) ?? report, known: identity?._tag === "Subject" ? identity.subject : undefined, isSameSignIn: isSameAt(origin) }] as const;
            }),
          );
        });

      const siteRecording = (site: SitePlace) =>
        Effect.gen(function* () {
          const folder = siteFolder(site);
          yield* Effect.acquireRelease(
            Effect.suspend(() => (sites.has(folder) ? Effect.fail(new SessionUnavailable({ account: folder })) : Effect.sync(() => sites.add(folder)))),
            () =>
              Effect.gen(function* () {
                yield* retire(folder);
                yield* (yield* profiles.isKept(folder)) ? Effect.ignore(profiles.stays(folder, site.origin)) : profiles.goes(folder);
                sites.delete(folder);
              }),
          );
          yield* profiles.swept((held) => held !== folder && sites.has(held));
          const unavailable = new SessionUnavailable({ account: folder });
          if (yield* profiles.isLeftOver(folder)) return yield* unavailable;
          const lease = yield* recording(folder);
          return { ...lease, show: (address: string) => Effect.andThen(Effect.mapError(profiles.stays(folder, site.origin), () => unavailable), lease.show(address)), holdsSignIn: profiles.isKept(folder) };
        });

      const countedOn = (account: string, opened: (since: number) => Effect.Effect<Chrome, LeaseFailure>) =>
        Effect.flatMap(Clock.currentTimeMillis, (since) => {
          const counted: Effect.Effect<{ readonly chrome: Chrome; readonly call: Call }, LeaseFailure, Scope.Scope> = Effect.flatMap(opened(since), (chrome) =>
            Effect.flatMap(chrome.calls.entered(() => !leaving.has(account)), (call) => (call === undefined ? counted : Effect.succeed({ chrome, call }))),
          );
          return counted;
        });

      const identify = (account: string, pause = noPause, wanted = forCalls, loads = unseen) =>
        Effect.gen(function* () {
          const unavailable = new SessionUnavailable({ account });
          const { anonymous, bindings } = yield* planOf(account);
          if (anonymous) return yield* new NoSignIn({ account });
          const doubt = doubtOf(account);
          const opened = openChromeOf(account, { ...wanted, pause });
          const asked = Effect.flatMap(
            Effect.mapError(wanted.records ? Effect.flatMap(Clock.currentTimeMillis, opened) : Effect.map(countedOn(account, opened), ({ chrome }) => chrome), (failure) => (failure._tag === "SessionUnavailable" ? failure : unavailable)),
            (chrome) =>
              Effect.flatMap(Effect.mapError(chrome.firstTabs(loads), () => unavailable), ({ reports, complete }) => {
                const ended = Effect.andThen(chrome.idle, chrome.end);
                if (!complete)
                  return Effect.ensuring(
                    reports(pause),
                    Effect.suspend(() => (recordedTabs.has(account) ? Effect.void : ended)),
                  );
                return reports(pause).pipe(
                  Effect.tapError(() => ended),
                  Effect.tap(() => Effect.forkIn(endedWhilePaused(account, chrome), lifetime)),
                );
              }),
          );
          const reports = yield* wanted.records ? Effect.scoped(asked) : Effect.flatMap(Effect.forkIn(Effect.scoped(asked), lifetime), Fiber.join);
          const named = bindings.filter(({ origin, identity }) => {
            const report = reports.get(origin);
            return report?._tag === "Subject" && identity?._tag === "Subject" && report.subject === identity.subject;
          });
          yield* provenIn(account, doubt, named.map(({ origin }) => origin), bindings);
          return reports;
        });

      const withChrome = (account: string, use: (chrome: Chrome) => Effect.Effect<void>) =>
        Effect.suspend(() => {
          const reading = chromes.get(account);
          return reading === undefined ? Effect.void : Effect.ignore(Effect.flatMap(Deferred.await(reading), use));
        });

      const endedIdle = (chrome: Chrome) => Effect.andThen(chrome.idle, chrome.end);

      const resting = (account: string) =>
        Effect.forkIn(
          withChrome(account, (chrome) => endedWhile(Effect.flatMap(isPaused(account), (paused) => (paused || recordings.has(account) ? Effect.succeed(paused) : isMarked(account))), account, chrome)),
          lifetime,
        );

      const rest = (account: string) => Effect.flatMap(resting(account), Fiber.join);

      const retire = (account: string) => {
        const closed = Effect.suspend(() => closers.get(account) ?? Effect.void);
        const work = Effect.acquireUseRelease(
          Effect.sync(() => retiring.add(account)),
          () => Effect.andThen(closed, withChrome(account, (chrome) => chrome.end)),
          () => Effect.sync(() => retiring.delete(account)),
        );
        return Effect.flatMap(Effect.forkIn(work, lifetime), Fiber.join);
      };

      const forget = (account: string) =>
        Effect.gen(function* () {
          const folder = (yield* knownAs(account))?.folder;
          if (folder === undefined) return yield* new SessionUnavailable({ account });
          const kept = new FolderKept({ account });
          const blocked = Effect.suspend(() => (windows.has(account) || forgetting.has(account) ? Effect.fail(kept) : Effect.sync(() => forgetting.add(account))));
          const gone = Effect.andThen(withChrome(account, endedIdle), Effect.mapError(removed(accountLayout(data, folder), table), () => kept));
          const work = Effect.acquireUseRelease(blocked, () => gone, () => Effect.sync(() => forgetting.delete(account)));
          yield* Effect.flatMap(Effect.forkIn(work, lifetime), Fiber.join);
        });

      const leaves = (account: string, old: Effect.Effect<Chrome, LeaseFailure>, within: Duration.Duration) => {
        const over = leaving.begun(account);
        const left = Effect.ignore(Effect.flatMap(old, (chrome) => Effect.andThen(chrome.calls.left(within), chrome.end)));
        return Effect.forkIn(Effect.ensuring(Effect.interruptible(left), over), lifetime);
      };

      const renew = (accounts: ReadonlyArray<string>, change: () => void = () => {}, within: Duration.Duration = leaveWithin) =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            change();
            const olds = accounts.flatMap((account) => {
              const old = leaving.has(account) ? undefined : chromes.get(account);
              return old === undefined ? [] : [leaves(account, Deferred.await(old), within)];
            });
            return Effect.asVoid(Effect.all(olds));
          }),
        );

      const enrolledChromeOf = (account: string) => (since: number) =>
        Effect.flatMap(source.current, (enrolled) => (enrolled.some((held) => held.account === account) ? openChromeOf(account)(since) : Effect.fail(new SessionUnavailable({ account }))));

      const borrowed = (account: string, origin: string) =>
        Effect.flatMap(countedOn(account, enrolledChromeOf(account)), ({ chrome: { firstTabs, calls }, call }) =>
          Effect.flatMap(firstTabs(unseen), ({ executors }) => {
            const unavailable = new SessionUnavailable({ account });
            const executor = executors.get(origin);
            return executor === undefined ? Effect.fail(unavailable) : Effect.succeed(calls.lent(call, executor, unavailable));
          }),
        );

      return {
        leaseOf: (account) => ({ acquire: (origin) => borrowed(account, origin) }),
        window: signInWindow,
        recording,
        siteRecording,
        identify,
        forget,
        rest,
        retire,
        renew,
        fork: (account, work) => Effect.forkIn(work, scopeOf(account)),
      };
    }),
  );
