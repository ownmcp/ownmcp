import { rmSync } from "node:fs";
import * as BunServices from "@effect/platform-bun/BunServices";
import { type Candidate as InstalledChrome, InstalledChromes } from "@ownmcp.dev/browser/locator";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { type AccountConnectRequest, AccountConnectState, type ConnectPhase } from "@ownmcp.dev/contracts/connect";
import { AccountList } from "@ownmcp.dev/contracts/grant";
import { type Executor, SessionChanged, type SessionRequest, SessionUnavailable } from "@ownmcp.dev/core/executor";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Clock, Deferred, Duration, Effect, Layer, Option, Result, Schema, Scope } from "effect";
import { Bridges, type BridgeStops } from "../src/bridge/stops.ts";
import { layerRegistered } from "../src/account-registry.ts";
import { AccountSource, Recipes } from "../src/accounts.ts";
import { Candidates } from "../src/candidates.ts";
import { AccountLease, ChromeMissing, FolderKept, noPause, type SignInPause, type SignInRefusal, type SignInReport, type WindowEnd, WindowOpen } from "../src/dispatch.ts";
import type { Endpoint } from "../src/endpoint.ts";
import type { Enrolment } from "../src/engine.ts";
import { type Instrument, layerChromeLease, type SignIn } from "../src/lease.ts";
import type { FenceStore } from "../src/platform.ts";
import type { RecipeFollower } from "../src/recipe-changes.ts";
import { layerRegistryRecipes, RegistryLine } from "../src/registry.ts";
import { SignInSources } from "../src/sign-in-steps.ts";
import { ShellControl } from "../src/supervised.ts";
import { type CheckAnswer, signInArrivals, windowEndOf } from "../src/sign-in-arrival.ts";
import { scratch } from "./harness.ts";
import { evaluateIn } from "./fixture/person.ts";
import { actionOver, callAction, childTarget, type FixtureOptions, fixtureRecipe, fixtureRecipes, fixtureSite, integration, json, platformAt, recipesFrom, runDaemon, type Special, testEndpoint, watching } from "./platform-engine.ts";
import { gate } from "./registered-accounts.ts";
import { signedInAs, signIn } from "./saved-accounts.ts";

export const decodeState = Schema.decodeUnknownSync(Schema.toType(AccountConnectState));

const decodeList = Schema.decodeUnknownSync(AccountList);

export const stableChrome: InstalledChrome = { executable: process.execPath, channel: "stable", version: () => "999.0.0.0" };

type Gate = ReturnType<typeof gate>;

type Shown = { readonly key: string; readonly folder: string; raised: number; readonly end: (why: WindowEnd) => void; readonly goes: (address: string) => void };

const origins = [...fixtureRecipe.origins.keys()];

export const scriptedBrowser = (root: string, special: Special = () => undefined) => {
  const site = fixtureSite((request) => (request.operation === "stations" ? json(200, { viewer: "nobody", stations: [] }) : (special(request) ?? (request.operation === "session" ? json(200, { account: { id: request.account, name: request.account, urn: request.account } }) : undefined))));
  const windows: Array<Shown> = [];
  const asked: Array<string> = [];
  const retired: Array<string> = [];
  const rested: Array<string> = [];
  const open = new Map<string, Shown | undefined>();
  const script: { opening?: Gate | undefined; closing?: Gate | undefined; asking?: Gate | undefined; answered?: Gate | undefined; forgetting?: Gate | undefined; reading?: Gate | undefined; retiring?: Gate | undefined; chromeMissing?: boolean; report?: SignInReport | "no answer" | "silent Chrome" | undefined; beside?: ((account: string, pause: SignInPause) => Effect.Effect<CheckAnswer>) | undefined } = {};
  const leaving = new Map<string, Deferred.Deferred<void, SessionUnavailable>>();
  const reportOf = (folder: string): SignInReport | undefined => {
    if (script.report !== undefined) return typeof script.report === "string" ? undefined : script.report;
    const subject = signedInAs(root, folder);
    return subject === undefined ? { _tag: "SignedOut" } : { _tag: "Subject", subject };
  };
  const through = (held: Gate | undefined) => held?.wait ?? Effect.void;
  const lease = Layer.effect(AccountLease)(
    Effect.gen(function* () {
      const source = yield* AccountSource;
      const candidates = yield* Candidates;
      const recipes = yield* Recipes;
      const lifetime = yield* Scope.fork(yield* Effect.scope, "parallel");
      const knownAs = (key: string) =>
        Effect.gen(function* () {
          const held = (yield* source.current).find(({ account }) => account === key) ?? (yield* candidates.current).find(({ account }) => account === key);
          return held?.folder === undefined ? yield* new SessionUnavailable({ account: key }) : { ...held, folder: held.folder };
        });
      const window: AccountLease["Service"]["window"] = (key, origin, pause = noPause) =>
        Effect.gen(function* () {
          const { folder, integration: site } = yield* knownAs(key);
          if (script.chromeMissing === true) return yield* new ChromeMissing({ account: key, reason: "absent" });
          const ended = yield* Deferred.make<WindowEnd>();
          const asksNoMore = yield* Deferred.make<SignInRefusal | undefined>();
          const { document } = Option.getOrThrow(recipes.of(site));
          const arrivals = signInArrivals(document, origin);
          const context = yield* Effect.context();
          yield* Effect.acquireRelease(
            Effect.suspend(() => (open.has(key) ? Effect.fail(new WindowOpen({ account: key })) : Effect.sync(() => void open.set(key, undefined)))),
            () => Effect.andThen(through(script.closing), Effect.sync(() => void open.delete(key))),
          );
          yield* through(script.opening);
          yield* pause.over;
          const goes = (address: string) => Effect.runSyncWith(context)(arrivals.shows("page", new URL(address, origin).href));
          const shown: Shown = { key, folder, raised: 0, end: (why) => void (open.delete(key), Deferred.doneUnsafe(ended, Effect.succeed(why)), asking.interruptUnsafe()), goes };
          goes("/");
          const beside = script.beside?.(key, pause) ?? Effect.sync(() => reportOf(folder) ?? { _tag: "Unanswered" as const });
          const asking = yield* Effect.forkScoped(Effect.map(arrivals.verdict(beside, pause.begins), (verdict) => (verdict._tag === "AsksNoMore" ? Deferred.doneUnsafe(asksNoMore, Effect.succeed(verdict.refusal)) : shown.end(windowEndOf[verdict._tag]))));
          open.set(key, shown);
          windows.push(shown);
          return { ended: Deferred.await(ended), asksNoMore: Deferred.await(asksNoMore), raise: Effect.sync(() => void (shown.raised += 1)) };
        });
      const identify: AccountLease["Service"]["identify"] = (key) =>
        Effect.gen(function* () {
          const { folder } = yield* knownAs(key);
          asked.push(key);
          const gone = yield* Deferred.make<void, SessionUnavailable>();
          leaving.set(key, gone);
          yield* Effect.raceFirst(through(script.asking), Deferred.await(gone));
          const report = reportOf(folder);
          if (report === undefined) return yield* new SessionUnavailable({ account: key, ...(script.report === "silent Chrome" ? { reason: "chromeSilent" } : {}) });
          yield* through(script.answered);
          return new Map(origins.map((origin) => [origin, report]));
        });
      const executorOf = (account: string): Executor => {
        const asSaved = <A, E, R>(request: SessionRequest, work: (request: SessionRequest) => Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const { folder, bindings } = yield* knownAs(account);
            const subject = signedInAs(root, folder);
            if (subject !== bindings[0]?.subject) return yield* new SessionChanged({ account });
            return yield* work({ ...request, account: subject ?? account });
          });
        return { prepare: (request) => asSaved(request, site.executor.prepare), read: (request) => asSaved(request, (sent) => Effect.andThen(through(script.reading), site.executor.read(sent))), write: (request) => asSaved(request, site.executor.write) };
      };
      return {
        leaseOf: (account) => ({ acquire: () => Effect.succeed(executorOf(account)) }),
        window,
        recording: (account) => Effect.fail(new SessionUnavailable({ account })),
        siteRecording: ({ origin }) => Effect.fail(new SessionUnavailable({ account: origin })),
        identify,
        forget: (key) =>
          Effect.gen(function* () {
            const { folder } = yield* knownAs(key);
            if (open.has(key)) return yield* new FolderKept({ account: key });
            yield* through(script.forgetting);
            rmSync(accountLayout(root, folder).root, { recursive: true, force: true });
          }),
        rest: (key) => Effect.sync(() => void rested.push(key)),
        retire: (key) =>
          Effect.andThen(
            through(script.retiring),
            Effect.sync(() => {
              retired.push(key);
              open.get(key)?.end("scopeClosed");
              const gone = leaving.get(key);
              if (gone !== undefined) Deferred.doneUnsafe(gone, Effect.fail(new SessionUnavailable({ account: key })));
            }),
          ),
        renew: (_, change) => Effect.sync(() => change?.()),
        fork: (_, work) => Effect.forkIn(work, lifetime),
      };
    }),
  );
  const last = () => {
    const shown = windows.at(-1);
    if (shown === undefined) throw new Error("No sign-in window opened.");
    return shown;
  };
  return {
    script,
    site,
    lease,
    windows,
    asked,
    retired,
    rested,
    openWindows: () => open.size,
    signsIn: (subject: string) => signIn(root, last().folder, subject),
    goes: (address: string) => last().goes(address),
    closes: (why: WindowEnd = "personClosed") => last().end(why),
  };
};

export type ScriptedBrowser = ReturnType<typeof scriptedBrowser>;

export const heldClock = (heldMs = 10_000, standsAt?: number) => {
  const real = Clock.Clock.defaultValue();
  const sleeping = new Set<{ readonly until: number; readonly wake: () => void }>();
  let offset = 0;
  const millis = () => (standsAt ?? real.currentTimeMillisUnsafe()) + offset;
  const nanos = () => (standsAt === undefined ? real.currentTimeNanosUnsafe() : BigInt(standsAt) * 1_000_000n) + BigInt(offset) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: Effect.sync(() => real.monotonicTimeNanosUnsafe()),
    sleep: (duration) => {
      if (Duration.toMillis(duration) < heldMs) return real.sleep(duration);
      return Effect.callback<void>((resume) => {
        const sleeper = { until: millis() + Duration.toMillis(duration), wake: () => resume(Effect.void) };
        sleeping.add(sleeper);
        return Effect.sync(() => void sleeping.delete(sleeper));
      });
    },
  };
  const pass = async (seconds: number) => {
    offset += seconds * 1_000;
    for (const sleeper of [...sleeping])
      if (sleeper.until <= millis()) {
        sleeping.delete(sleeper);
        sleeper.wake();
      }
    await Bun.sleep(100);
  };
  const due = (seconds: number) => [...sleeping].filter(({ until }) => until <= millis() + seconds * 1_000).length;
  return { clock, pass, due };
};

export const standingClock = () => heldClock(undefined, Date.now());

export type Reply = AccountConnectState | { readonly error: string; readonly reason?: string | undefined; readonly paths?: ReadonlyArray<string> | undefined };

type Lease = { readonly lease: Layer.Layer<AccountLease, never, AccountSource | Recipes | Candidates | FenceStore> };

export const chromeBrowser = (root: string, instrument?: Instrument, signsIn?: SignIn): Lease => ({ lease: layerChromeLease(root, signsIn, undefined, instrument).pipe(Layer.provide(BunServices.layer)) });

export type ConnectOptions = { readonly chromes?: ReadonlyArray<InstalledChrome> | Effect.Effect<ReadonlyArray<InstalledChrome>> | "installed"; readonly clock?: Clock.Clock; readonly endpointIn?: string; readonly home?: string; readonly fixture?: FixtureOptions; readonly recipes?: ReadonlyMap<string, CompiledRecipe>; readonly follow?: RecipeFollower; readonly shell?: ShellControl; readonly line?: number; readonly bridges?: BridgeStops; readonly sources?: SignInSources };

const phaseIn = (reply: Reply) => ("state" in reply && (reply.state === "opening" || reply.state === "waiting" || reply.state === "checking") ? reply.state : undefined);

const isRunning = (reply: Reply) => phaseIn(reply) !== undefined;

export const enrolmentWith = ({ lease }: Lease, chromes: NonNullable<ConnectOptions["chromes"]>, recipes = fixtureRecipes, installed: Layer.Layer<Recipes> = recipesFrom(recipes)): Enrolment => {
  const registered = Layer.merge(layerRegistered, installed);
  return lease.pipe(Layer.provideMerge(chromes === "installed" ? registered : Layer.merge(registered, Layer.succeed(InstalledChromes)(Effect.isEffect(chromes) ? chromes : Effect.succeed(chromes)))));
};

export const connectEngineAt = async (root: string, browser: Lease, { chromes = [stableChrome], clock, endpointIn = scratch("connect-endpoint"), home, fixture, recipes, follow: follower, shell, line, bridges, sources }: ConnectOptions = {}) => {
  const target = home === undefined ? testEndpoint(endpointIn) : childTarget(home);
  const fromRegistry = layerRegistryRecipes(root).pipe(Layer.provide(Layer.mergeAll(line === undefined ? Layer.empty : Layer.succeed(RegistryLine)(line), bridges === undefined ? Layer.empty : Layer.succeed(Bridges)(bridges), shell === undefined ? Layer.empty : Layer.succeed(ShellControl)(shell))));
  const enrolment = enrolmentWith(browser, chromes, recipes, shell === undefined ? undefined : fromRegistry);
  const daemon = runDaemon(platformAt(root, fixture).place, target, undefined, sources === undefined ? enrolment : Layer.merge(enrolment, Layer.succeed(SignInSources)(sources)), clock, follower, shell);
  await daemon.announced;
  let stopping: Promise<unknown> | undefined;
  const replies: Array<string> = [];
  const send = async (request: AccountConnectRequest): Promise<Reply> => {
    const result = await actionOver(target, "account connect", request);
    replies.push(JSON.stringify(Result.isSuccess(result) ? result.success : result.failure));
    if (Result.isSuccess(result)) return decodeState(result.success);
    const { _tag: error, ...fields } = result.failure;
    return { error, ...("reason" in fields ? { reason: fields.reason } : {}), ...("paths" in fields ? { paths: fields.paths } : {}) };
  };
  const follow = (attempt: string, state?: ConnectPhase) => send({ form: "follow", attempt, ...(state === undefined ? {} : { state }) });
  const reaches = async (attempt: string, wanted: (reply: Reply) => boolean, within = 20_000) => {
    let reply = await follow(attempt);
    for (const deadline = Date.now() + within; Date.now() < deadline; reply = await follow(attempt, phaseIn(reply))) if (wanted(reply)) return reply;
    throw new Error(`The sign-in did not reach the awaited state within ${within / 1_000} s.`);
  };
  const start = async (request: { readonly integration: string; readonly label?: string } | { readonly account: string }) => {
    const reply = await send(request);
    if (!("attempt" in reply)) throw new Error(`The sign-in did not start: ${reply.error}.`);
    return reply.attempt;
  };
  const isWaiting = (reply: Reply) => ("state" in reply && reply.state === "waiting") || !isRunning(reply);
  return {
    target,
    logs: daemon.logs,
    tell: daemon.tell,
    replies,
    send,
    start,
    follow,
    cancel: (attempt: string) => send({ form: "cancel", attempt }),
    waits: (attempt: string) => reaches(attempt, isWaiting),
    ends: (attempt: string, within?: number) => reaches(attempt, (reply) => !isRunning(reply), within),
    list: async () => decodeList(await callAction(target, "account list", {})),
    stop: () => (stopping ??= daemon.stop()),
  };
};

export type ConnectEngine = Awaited<ReturnType<typeof connectEngineAt>>;

export const connectedAs = async (engine: ConnectEngine, browser: ScriptedBrowser, subject: string, label?: string, site = integration) => {
  const attempt = await engine.start({ integration: site, ...(label === undefined ? {} : { label }) });
  await engine.waits(attempt);
  browser.signsIn(subject);
  browser.closes();
  const reply = await engine.ends(attempt);
  if (!("state" in reply) || reply.state !== "connected" || reply.account === undefined) throw new Error(`The account did not connect: ${JSON.stringify(reply)}.`);
  return reply.account;
};

export const savedWithoutChrome = async (root: string, person: string, recipes = fixtureRecipes, site = integration) => {
  const browser = scriptedBrowser(root);
  const engine = await connectEngineAt(root, browser, { recipes });
  const account = await connectedAs(engine, browser, person, undefined, site);
  await engine.stop();
  rmSync(accountLayout(root, account).root, { recursive: true, force: true });
  return account;
};

if (import.meta.main) {
  const [root, given] = process.argv.slice(2);
  if (root === undefined || given === undefined) process.exit(2);
  const target: Endpoint = JSON.parse(given);
  const watch = watching();
  const engine = runDaemon(platformAt(root).place, target, undefined, enrolmentWith(chromeBrowser(root, watch.instrument), "installed"));
  await engine.announced;
  console.log("listening");
  let window: Parameters<typeof evaluateIn>[0] | undefined;
  for await (const expression of console) {
    const generation = watch.watched().at(-1);
    const page = generation?.made.at(-1);
    if (window === undefined && generation !== undefined && page !== undefined) window = { generation, page };
    console.log(window === undefined ? "no window" : String(await evaluateIn(window, expression).catch(String)));
  }
  await engine.exit;
}
