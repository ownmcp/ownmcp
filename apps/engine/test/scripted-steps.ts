import type { OfferedStep } from "@ownmcp.dev/bridge-sdk/attempt";
import type { AccountConnectState, ConnectPhase } from "@ownmcp.dev/contracts/connect";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Cause, Context, DateTime, Effect, Exit, Latch, Layer, Logger, Option, Redacted, Result, Scope } from "effect";
import { TestClock } from "effect/testing";
import { AccountRegistry } from "../src/accounts.ts";
import { installationIn } from "../src/clients/installation.ts";
import { Connects, type ConnectTarget, type Guest, PersonSteps, type View } from "../src/connect.ts";
import { platformOf } from "../src/engine.ts";
import { type RunningSignIn, type SignInPerson, type SignInPlace, type SignInSource, SignInSources, type SourceEnd, type StepNews, type StepOffer } from "../src/sign-in-steps.ts";
import { SavedAccounts } from "../src/saved-accounts.ts";
import { enrolmentWith, scriptedBrowser } from "./connect-engine.ts";
import { scratch } from "./harness.ts";
import { type FixtureOptions, platformAt } from "./platform-engine.ts";

export const began = Date.UTC(2027, 0, 1, 12);

const place = (destination: string) => ({ device: "other_device" as const, destination, action: "Do what the app asks.", outcome: "You are signed in." });

export const codeStep = (qr: string, lasts?: number, open?: string): OfferedStep => ({
  _tag: "Display",
  place: place("Linked devices"),
  code: { qr },
  ...(open === undefined ? {} : { open }),
  ...(lasts === undefined ? {} : { expiresAt: DateTime.makeUnsafe(began + lasts * 1_000) }),
});

export const pinStep = (refused = false): OfferedStep => ({ _tag: "Input", place: place("PIN"), fields: [{ name: "pin", label: "PIN", secret: true }], ...(refused ? { refused: true as const } : {}) });

export const numberStep = (kind = "phone"): OfferedStep => ({ _tag: "Input", place: place("Phone number"), fields: [{ name: "number", label: "Phone number", secret: false, kind }] });

export const typedCodeStep = (length?: number, lasts?: number): OfferedStep => ({
  _tag: "Input",
  place: place("Code"),
  fields: [{ name: "code", label: "Code", secret: false, kind: "code", ...(length === undefined ? {} : { length }) }],
  ...(lasts === undefined ? {} : { expiresAt: DateTime.makeUnsafe(began + lasts * 1_000) }),
});

export const pageStep = (address = "https://school.example/login?passport=p-1"): OfferedStep => ({ _tag: "Browser", place: { ...place("Sign-in page"), device: "this_device" }, address, scheme: "schoolapp" });

export const withWays = (step: OfferedStep, ...ids: readonly [string, ...Array<string>]): OfferedStep => {
  const [first, ...others] = ids;
  const way = (id: string) => ({ id, label: `Use the ${id} instead` });
  return { ...step, ways: [way(first), ...others.map(way)] };
};

const openPlaces: SignInSource["places"] = { pages: ["https://school.example"], schemes: ["schoolapp"] };

const silentWindow: SignInSource["handlers"]["Browser"] = () => Effect.succeed({ outcome: Effect.never });

type Told = { readonly offer: number; readonly cause: string; readonly seen: string };

type Run = SignInPlace & SignInPerson & {
  readonly offers: (step: OfferedStep) => void;
  readonly withdraws: () => void;
  readonly ends: (end: SourceEnd) => void;
  readonly answers: Array<readonly [number, Readonly<Record<string, string>> | string]>;
  readonly told: Array<Told>;
  closed: boolean;
};

export type BridgeScript = Partial<Pick<SignInSource, "accounts" | "places">> & { readonly handlers?: Partial<SignInSource["handlers"]>; readonly order?: Array<string>; readonly instead?: Partial<RunningSignIn> & { readonly begin?: Effect.Effect<never> } };

export const scriptedBridge = ({ accounts = "one", places = openPlaces, handlers = {}, order = [], instead = {} }: BridgeScript = {}) => {
  const runs: Array<Run> = [];
  let sees: (attempt: string) => Effect.Effect<string> = () => Effect.succeed("unseen");
  const source: SignInSource = {
    accounts,
    places,
    handlers: { Browser: silentWindow, ...handlers },
    away: (_, work) => work,
    begin: ({ attempt, site, account, folder }) =>
      Effect.gen(function* () {
        if (instead.begin !== undefined) return yield* instead.begin;
        let offer = -1;
        let news: StepNews | undefined;
        let end: SourceEnd | undefined;
        let changed = Latch.makeUnsafe();
        const tells = (change: () => void) => {
          change();
          const before = changed;
          changed = Latch.makeUnsafe();
          before.openUnsafe();
        };
        const ends = (given: SourceEnd) => tells(() => (end ??= given));
        const next = (handled?: StepNews): Effect.Effect<StepNews | SourceEnd> =>
          Effect.suspend(() => {
            if (end !== undefined) return Effect.succeed(end);
            return news !== undefined && news !== handled ? Effect.succeed(news) : Effect.andThen(changed.await, next(handled));
          });
        const run: Run = {
          attempt,
          site,
          account,
          folder,
          offers: (step) => tells(() => (news = { _tag: "Offer", offer: (offer += 1), step: Redacted.make(step) } satisfies StepOffer)),
          withdraws: () => tells(() => (news = { _tag: "Withdrawn", offer })),
          ends,
          answers: [],
          told: [],
          closed: false,
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => (order.push("source opens"), runs.push(run))),
          () => Effect.sync(() => (order.push("source closes"), (run.closed = true))),
        );
        return {
          next,
          answer: (given, answer) => Effect.sync(() => void run.answers.push([given, answer._tag === "Way" ? `way ${answer.way}` : answer._tag === "Address" ? Redacted.value(answer.address) : Object.fromEntries(Object.entries(answer.values).map(([name, value]) => [name, Redacted.value(value)]))])),
          over: (given, cause) =>
            Effect.flatMap(sees(attempt), (seen) =>
              Effect.sync(() => {
                run.told.push({ offer: given, cause, seen });
                ends({ _tag: "WaitEnded", cause });
              }),
            ),
          session: () => Redacted.make({ format: 1, site, folder, held: new Map() }),
          ...instead,
        };
      }),
  };
  const last = () => {
    const run = runs.at(-1);
    if (run === undefined) throw new Error("No sign-in has begun.");
    return run;
  };
  return { source, runs, last, watchedBy: (watch: typeof sees) => void (sees = watch) };
};

export type ScriptedBridge = ReturnType<typeof scriptedBridge>;

export type Seen = AccountConnectState | CatalogError;

const seenOf = (work: Effect.Effect<AccountConnectState, CatalogError>): Effect.Effect<Seen> => Effect.map(Effect.result(work), (result) => (Result.isSuccess(result) ? result.success : result.failure));

export const wordOf = (seen: Seen): string => ("state" in seen ? seen.state : seen._tag);

export const stepOf = (seen: Seen) => ("state" in seen && (seen.state === "step" || seen.state === "checking") ? seen.step : undefined);

const briefly = Effect.promise(() => Bun.sleep(1));

export const until = (holds: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (const deadline = performance.now() + 20_000; performance.now() < deadline; yield* briefly) if (yield* holds) return;
    throw new Error("The awaited state did not come.");
  });

export const settled = Effect.promise(() => Bun.sleep(30));

export type WorldPlace = { readonly root?: string; readonly at?: number; readonly fixture?: FixtureOptions };

const worldIn = (label: string, bridges: Readonly<Record<string, ScriptedBridge>>, logs: ReadonlyArray<string>, { root = scratch(label), at = began, fixture }: WorldPlace) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at);
    const scope = yield* Scope.make();
    const sources = Layer.succeed(SignInSources)({ of: (integration) => Option.map(Option.fromNullishOr(bridges[integration]), ({ source }) => source) });
    const context = yield* Scope.provide(Layer.build(platformOf(platformAt(root, fixture).place, installationIn(root), enrolmentWith(scriptedBrowser(root), [])).pipe(Layer.provide(sources))), scope);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        while (closing.pollUnsafe() === undefined) yield* Effect.andThen(TestClock.adjust(1_000), briefly);
      }),
    );
    const connects = Context.get(context, Connects);
    const person = Context.get(context, PersonSteps);
    const saved = Context.get(context, SavedAccounts);
    const registry = Context.get(context, AccountRegistry);
    const follow = (attempt: string, known?: ConnectPhase, step?: string) => seenOf(connects.follow(attempt, known, step));
    for (const bridge of Object.values(bridges)) bridge.watchedBy((attempt) => Effect.map(follow(attempt), wordOf));
    const reaches = (attempt: string, wanted: (seen: Seen) => boolean) =>
      Effect.gen(function* () {
        yield* until(Effect.map(follow(attempt), wanted));
        return yield* follow(attempt);
      });
    const attemptOf = (work: Effect.Effect<AccountConnectState, CatalogError>) => Effect.map(work, ({ attempt }) => attempt);
    const start = (target: ConnectTarget) => attemptOf(connects.start(target));
    const begins = (bridge: ScriptedBridge, work: Effect.Effect<AccountConnectState, CatalogError>) =>
      Effect.gen(function* () {
        const before = bridge.runs.length;
        const attempt = yield* attemptOf(work);
        yield* until(Effect.sync(() => bridge.runs.length > before));
        return { attempt, run: bridge.last() };
      });
    const connected = (bridge: ScriptedBridge, target: Exclude<ConnectTarget, { readonly account: string }>, subject: string) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, connects.start(target));
        run.ends({ _tag: "Proven", identity: { authority: target.site ?? "relay.example", subject } });
        const seen = yield* reaches(attempt, (state) => wordOf(state) === "connected");
        if (!("state" in seen) || seen.state !== "connected" || seen.account === undefined) throw new Error("The account did not connect.");
        return seen.account;
      });
    return {
      root,
      logs,
      connects,
      person,
      registry,
      follow,
      start,
      asks: (target: ConnectTarget, attempt?: string) => seenOf(connects.start(target, attempt)),
      asksFor: (guest: Guest, target: ConnectTarget, attempt?: string) => seenOf(connects.startFor(guest, target, attempt)),
      followsFor: (guest: Guest, attempt: string, known?: ConnectPhase, step?: string) => seenOf(connects.followFor(guest, attempt, known, step)),
      cancels: (attempt: string) => seenOf(connects.cancel(attempt)),
      begins: (bridge: ScriptedBridge, target: ConnectTarget, attempt?: string) => begins(bridge, connects.start(target, attempt)),
      beginsFor: (bridge: ScriptedBridge, guest: Guest, target: ConnectTarget, attempt?: string) => begins(bridge, connects.startFor(guest, target, attempt)),
      reaches,
      word: (attempt: string, word: string) => reaches(attempt, (seen) => wordOf(seen) === word),
      step: (attempt: string, known?: string) =>
        Effect.map(
          reaches(attempt, (seen) => wordOf(seen) === "step" && stepOf(seen)?.id !== known),
          (seen) => stepOf(seen)?.id ?? "",
        ),
      answer: (attempt: string, step: string, values: Readonly<Record<string, string>>) => seenOf(person.answer(attempt, step, Object.fromEntries(Object.entries(values).map(([name, value]) => [name, Redacted.make(value)])))),
      choose: (attempt: string, step: string, way: string) => seenOf(person.choose(attempt, step, way)),
      code: (attempt: string, step: string) => Effect.map(Effect.result(person.show(attempt, step)), (shown) => (Result.isSuccess(shown) ? Redacted.value(shown.success) : shown.failure._tag)),
      accounts: Effect.map(Effect.orDie(registry.known), (rows) => rows.map(({ account }) => account)),
      connected,
      disconnect: (account: string) => Effect.asVoid(registry.apply(account, { _tag: "Disconnect" })),
      settles: (account: string) => saved.inSettledTurn(account, Effect.void),
      signsOut: (account: string) => Effect.flatMap(registry.known, (rows) => Effect.asVoid(registry.apply(account, { _tag: "SignedOutSeen", connection: rows.find((row) => row.account === account)?.held?.connection ?? 0 }))),
      close: Scope.close(scope, Exit.void),
    };
  });

export type StepsWorld = Effect.Success<ReturnType<typeof worldIn>>;

export const withBridges = <A>(label: string, bridges: Readonly<Record<string, ScriptedBridge>>, body: (world: StepsWorld) => Effect.Effect<A, Seen, Scope.Scope>, place: WorldPlace = {}) =>
  Effect.suspend(() => {
    const logs: Array<string> = [];
    const logger = Logger.layer([Logger.make(({ message, cause }) => void logs.push(`${Bun.inspect(message)} ${Cause.pretty(cause)}`))]);
    return Effect.scoped(Effect.flatMap(worldIn(label, bridges, logs, place), body)).pipe(Effect.provide(Layer.merge(TestClock.layer(), logger)));
  }).pipe(Effect.runPromise);

export const guestWith = (profile: string, manages: ReadonlyArray<string>, sees: ReadonlyArray<string> = manages): Guest => {
  const view: View = { sees: (account) => sees.includes(account), manages: (account) => manages.includes(account) };
  return { profile, view: Effect.succeed(view), leaves: Effect.never };
};
