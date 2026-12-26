import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Logger, Option, Result, Scope } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import { holdersOf, processTable } from "../../../../packages/browser/processes.ts";
import { accountLayout } from "../../../../packages/browser/profile.ts";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import { stations } from "../../../../packages/browser/test/chrome.ts";
import { suspended } from "../../../../packages/browser/test/hold.ts";
import type { Enrolled } from "../../src/accounts.ts";
import type { Grant } from "@ownmcp/contracts/grant";
import { AccountTurns } from "../../src/account-turns.ts";
import { Connects } from "../../src/connect.ts";
import { AccountLease } from "../../src/dispatch.ts";
import type { Endpoint } from "../../src/endpoint.ts";
import { installationIn } from "../../src/clients/installation.ts";
import { platformOf } from "../../src/engine.ts";
import type { Instrument, SignIn } from "../../src/lease.ts";
import { isConnected } from "../../src/publication-rule.ts";
import { chromeBrowser, connectEngineAt, enrolmentWith, savedWithoutChrome } from "../connect-engine.ts";
import { actionOver, chromeEnrolment, enrolled, enrolledOpen, errorClassOf, type FixtureOptions, fixtureRecipe, grantOver, integration, mcpAt, passing, platformAt, runDaemon, seedAccounts, sourceWith, testEndpoint, watching } from "../platform-engine.ts";
import { inRegistry } from "../registered-accounts.ts";
import { foldersIn, inFenceFile, keysIn, storesIn } from "../saved-accounts.ts";
import { siteRecipeWith } from "../edited-recipe.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "./person.ts";

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

const temporary = () => {
  const root = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-stop-"));
  roots.push(root);
  return root;
};

const onSite = <A, E>(effect: Effect.Effect<A, E, FixtureSite | Scope.Scope>) => Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])))));

const waitForCalls = 4_500;

const onSiteWith = <A, E>(use: (time: ReturnType<typeof passing>) => Effect.Effect<A, E, FixtureSite | Scope.Scope>) => {
  const time = passing();
  return onSite(Effect.provideService(use(time), Clock.Clock, time.clock));
};

const pastHanging = <A, E, R>(time: ReturnType<typeof passing>, stop: Effect.Effect<A, E, R>, chromes = 1) =>
  Effect.map(Effect.all([stop, Effect.promise(() => time.passStopOfHanging(chromes))], { concurrency: "unbounded" }), ([stopped]) => stopped);

const engineOn = (root: string, accounts: ReadonlyArray<Enrolled>, instrument?: Instrument) =>
  Effect.gen(function* () {
    const chromes: Array<{ readonly account: string; readonly chrome: Generation }> = [];
    const counted: Instrument = (account, chrome) => Effect.andThen(Effect.sync(() => chromes.push({ account, chrome })), instrument?.(account, chrome) ?? Effect.succeed(chrome));
    const scope = yield* Effect.acquireRelease(Scope.make(), (made) => Scope.close(made, Exit.void));
    const lease = Context.get(yield* Scope.provide(Layer.build(chromeEnrolment(root, sourceWith(accounts), counted, undefined, () => Effect.void).enrolment), scope), AccountLease);
    return { lease, chromes, stop: Effect.exit(Scope.close(scope, Exit.void)) };
  });

const processesOf = (root: string, accounts: ReadonlyArray<Enrolled>) => Effect.map(processTable(), (rows) => accounts.flatMap(({ account }) => holdersOf(process.platform, rows, accountLayout(root, account).profile).holders.map(({ pid }) => pid)));

const within = Duration.seconds(60);

const three = ["open-1", "open-2", "open-3"].map(enrolledOpen);

const stepsOf = (chromes: ReadonlyArray<{ readonly chrome: Generation }>) =>
  Effect.forEach(chromes, ({ chrome }) => Effect.map(Effect.timeoutOption(chrome.stopped, Duration.zero), (stopped) => Option.getOrUndefined(stopped)?.resolved ?? false));

describe("the stop of an engine with several accounts", () => {
  test("two accounts end while the Chrome of a third hangs and its stop waits, and no Chrome is left", async () => {
    const root = temporary();
    const observed = await onSiteWith((time) =>
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const others: Array<Generation> = [];
        const beside = yield* Deferred.make<boolean>();
        const engine = yield* engineOn(root, three, (account, chrome) => {
          if (account !== "open-3") return Effect.as(Effect.sync(() => others.push(chrome)), chrome);
          const ended = Effect.timeoutOption(Effect.forEach(others, ({ stopped }) => stopped, { discard: true, concurrency: "unbounded" }), within);
          return Effect.as(Effect.addFinalizer(() => Effect.flatMap(ended, (seen) => Deferred.succeed(beside, Option.isSome(seen)))), chrome);
        });
        for (const { account } of three) yield* engine.lease.leaseOf(account).acquire(site.origin);
        yield* Effect.asVoid(suspended(engine.chromes.find(({ account }) => account === "open-3")?.chrome.pid ?? 0));
        const stopping = yield* Effect.forkScoped(engine.stop);
        yield* Effect.timeoutOption(Effect.forEach(others, ({ stopped }) => stopped, { discard: true }), within);
        yield* pastHanging(time, Fiber.join(stopping));
        return { others: others.length, endedBeside: yield* Deferred.await(beside), resolved: yield* stepsOf(engine.chromes), left: yield* processesOf(root, three) };
      }),
    );
    expect(observed).toEqual({ others: 2, endedBeside: true, resolved: [true, true, true], left: [] });
  }, 240_000);

  test("a failure in the stop of one account leaves no Chrome of the others", async () => {
    const root = temporary();
    const observed = await onSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const engine = yield* engineOn(root, three, (account, chrome) => Effect.as(account === "open-1" ? Effect.addFinalizer(() => Effect.die(new Error("The stop of open-1 fails."))) : Effect.void, chrome));
        for (const { account } of three) yield* engine.lease.leaseOf(account).acquire(site.origin);
        const stopped = yield* engine.stop;
        return { failed: Exit.isFailure(stopped), resolved: yield* stepsOf(engine.chromes), left: yield* processesOf(root, three) };
      }),
    );
    expect(observed).toEqual({ failed: true, resolved: [true, true, true], left: [] });
  }, 120_000);
});

describe("the stop of an engine that forgets an account", () => {
  const [open = enrolledOpen("open-1")] = three;

  const forgotten = (root: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { lease } = yield* engineOn(root, [open]);
        yield* lease.forget(open.account);
        return existsSync(accountLayout(root, open.account).root);
      }),
    );

  test("while forget waits for a read leaves no Chrome, and the next forget removes the folder", async () => {
    const root = temporary();
    const observed = await onSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const engine = yield* engineOn(root, [open]);
        const executor = yield* engine.lease.leaseOf(open.account).acquire(site.origin);
        const held = yield* site.hold("status", "before");
        yield* Effect.forkScoped(Effect.exit(executor.read(stations({ account: open.account }))));
        yield* held.reached;
        const forgetting = yield* Effect.forkScoped(Effect.exit(engine.lease.forget(open.account)));
        yield* Effect.sleep(Duration.millis(500));
        const waiting = forgetting.pollUnsafe() === undefined;
        yield* engine.stop;
        const left = yield* processesOf(root, [open]);
        const kept = existsSync(accountLayout(root, open.account).profile);
        yield* held.release;
        return { waiting, resolved: yield* stepsOf(engine.chromes), left, kept, afterwards: yield* forgotten(root) };
      }),
    );
    expect(observed).toEqual({ waiting: true, resolved: [true], left: [], kept: true, afterwards: false });
  }, 120_000);

  test("while forget ends a Chrome that hangs leaves no Chrome, and the folder is gone after the next forget", async () => {
    const root = temporary();
    const observed = await onSiteWith((time) =>
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const ending = yield* Deferred.make<void>();
        const engine = yield* engineOn(root, [open], (_, chrome) => Effect.as(Effect.addFinalizer(() => Deferred.succeed(ending, undefined)), chrome));
        yield* engine.lease.leaseOf(open.account).acquire(site.origin);
        yield* Effect.asVoid(suspended(engine.chromes[0]?.chrome.pid ?? 0));
        yield* Effect.forkScoped(Effect.exit(engine.lease.forget(open.account)));
        yield* Deferred.await(ending);
        yield* pastHanging(time, engine.stop);
        return { resolved: yield* stepsOf(engine.chromes), left: yield* processesOf(root, [open]), afterwards: yield* forgotten(root) };
      }),
    );
    expect(observed).toEqual({ resolved: [true], left: [], afterwards: false });
  }, 120_000);
});

describe("the stop of an engine while a sign-in window opens", () => {
  const account = enrolled("a");

  const opening = (root: string, matches: (method: string, params: object) => boolean) =>
    onSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const reached = yield* Deferred.make<void>();
        const engine = yield* engineOn(root, [account], (_, chrome) =>
          Effect.succeed({
            ...chrome,
            call: (method, params = {}, sessionId, within_) => {
              const call = chrome.call(method, params, sessionId, within_);
              return matches(method, params) ? Effect.tap(call, () => Effect.andThen(Deferred.succeed(reached, undefined), chrome.ended)) : call;
            },
          }),
        );
        const window = yield* Effect.forkScoped(Effect.exit(Effect.scoped(engine.lease.window(account.account, site.origin))));
        yield* Deferred.await(reached);
        const started = engine.chromes.length;
        yield* engine.stop;
        return { window: Exit.isFailure(yield* Fiber.join(window)), startedSince: engine.chromes.length - started, resolved: (yield* stepsOf(engine.chromes)).every(Boolean), left: yield* processesOf(root, [account]) };
      }),
    );

  test("after its page opened leaves no window and no Chrome", async () => {
    expect(await opening(temporary(), (method, params) => method === "Target.createTarget" && Reflect.get(params, "background") !== true)).toEqual({ window: true, startedSince: 0, resolved: true, left: [] });
  }, 120_000);

  test("after it opened asks a Chrome that hangs for nothing before it ends that Chrome, and leaves none", async () => {
    const root = temporary();
    const observed = await onSiteWith((time) =>
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const asked: Array<string> = [];
        let recording = false;
        const engine = yield* engineOn(root, [account], (_, chrome) =>
          Effect.as(
            Effect.addFinalizer(() => Effect.sync(() => (recording = false))),
            {
              ...chrome,
              call: (method, ...rest) => {
                if (recording) asked.push(method);
                return chrome.call(method, ...rest);
              },
            },
          ),
        );
        yield* engine.lease.window(account.account, site.origin);
        const running = engine.chromes.at(-1)?.chrome.pid ?? 0;
        yield* Effect.asVoid(suspended(running));
        recording = true;
        yield* pastHanging(time, engine.stop);
        return { asked, resolved: (yield* stepsOf(engine.chromes)).every(Boolean), left: yield* processesOf(root, [account]) };
      }),
    );
    expect(observed).toEqual({ asked: [], resolved: true, left: [] });
  }, 120_000);

  test.skipIf(process.platform === "darwin")("while the Chrome that writes the startup setting runs starts no Chrome for the window and leaves none", async () => {
    expect(await opening(temporary(), (method, params) => method === "Target.createTarget" && Reflect.get(params, "url") === "chrome://settings/")).toEqual({ window: true, startedSince: 0, resolved: true, left: [] });
  }, 120_000);
});

describe("a write that lies in the pipe of a Chrome that hangs when the engine stops", () => {
  const everyAccount: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

  const text = "in the pipe";

  const write = { conversation: "c-1", text };

  const attempt = { tool: "send_message", account: "a", intentId: "i-1" };

  const callers = {
    "the owner": (target: Endpoint) => {
      const asked = async (name: string, input: unknown) => Result.match(await actionOver(target, name, input), { onFailure: ({ _tag }) => _tag, onSuccess: (answer) => answer });
      return { send: () => asked("tool call", { ...attempt, input: write }), show: () => asked("attempt show", attempt) };
    },
    "an assistant": async (target: Endpoint) => {
      const client = await mcpAt(target, "default");
      const asked = async (name: string, input: Parameters<typeof client.called>[1]) => {
        const reply = await client.called(name, input);
        return errorClassOf(reply) ?? reply.result?.["structuredContent"];
      };
      return { send: () => asked(attempt.tool, { ...write, account: attempt.account, intentId: attempt.intentId }), show: () => asked("ownmcp_attempt_show", attempt) };
    },
  };

  const carriesWrite = (method: string, params: object = {}) => method === "Runtime.evaluate" && ['"send":true', text].every((part) => String(Reflect.get(params, "expression")).includes(part));

  const servedOn = async (root: string, instrument?: Instrument, clock?: Clock.Clock) => {
    const directory = temporary();
    const target = testEndpoint(directory);
    const daemon = runDaemon(platformAt(root).place, target, undefined, chromeEnrolment(root, sourceWith([enrolled("a")]), instrument).enrolment, clock);
    await daemon.announced;
    await grantOver(target, everyAccount);
    return { target, stop: daemon.stop };
  };

  test.each([
    { caller: "the owner", chrome: "goes on before the engine ends it", answer: "OutcomeUnknown", arrived: [1] },
    { caller: "the owner", chrome: "goes on while the engine ends it", answer: "OutcomeUnknown", arrived: [0, 1] },
    { caller: "the owner", chrome: "never goes on", answer: "OutcomeUnknown", arrived: [0] },
    { caller: "an assistant", chrome: "goes on before the engine ends it", answer: "OutcomeUnknown", arrived: [1] },
  ] as const)("of $caller may have arrived in the answer and after the next start, when Chrome $chrome", async ({ caller, chrome: when, answer: expected, arrived: possible }) => {
    const root = temporary();
    await seedAccounts(root, ["a"]);
    const observed = await onSiteWith((time) =>
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const written = yield* Deferred.make<Effect.Effect<void>>();
        const ending = yield* Deferred.make<void>();
        const scope = yield* Effect.scope;
        const applied = Effect.map(site.messages("a", "c-1"), (messages) => messages.filter((message) => message.text === text).length);
        const reply = yield* site.hold("send", "after");
        const engine = yield* Effect.promise(() =>
          servedOn(root, (_, chrome) =>
            Effect.as(
              Effect.addFinalizer(() => Deferred.succeed(ending, undefined)),
              {
                ...chrome,
                call: (method, params, ...rest) => {
                  const call = chrome.call(method, params, ...rest);
                  return carriesWrite(method, params) ? Effect.andThen(Effect.flatMap(Scope.provide(suspended(chrome.pid), scope), (resume) => Deferred.succeed(written, resume)), call) : call;
                },
              },
            ),
            time.clock,
          ),
        );
        const { send } = yield* Effect.promise(async () => callers[caller](engine.target));
        const sending = send();
        const resume = yield* Deferred.await(written);
        const stopping = engine.stop();
        if (when === "goes on before the engine ends it") yield* Effect.andThen(resume, reply.reached);
        yield* Effect.promise(() => time.pass(waitForCalls));
        if (when === "goes on while the engine ends it") yield* Effect.andThen(Deferred.await(ending), resume);
        if (when === "never goes on") yield* Effect.andThen(Deferred.await(ending), Effect.promise(() => time.passStopOfHanging()));
        yield* Effect.promise(() => stopping);
        const answer = yield* Effect.promise(() => Promise.race([sending, Bun.sleep(1_000).then(() => "the connection ends")]));
        const arrived = yield* applied;
        yield* reply.release;
        const next = yield* Effect.promise(() => servedOn(root));
        const later = yield* Effect.promise(async () => callers[caller](next.target));
        const shown = yield* Effect.promise(later.show);
        const again = yield* Effect.promise(later.send);
        const sentAgain = (yield* applied) - arrived;
        yield* Effect.promise(next.stop);
        const state = Reflect.get(Object(shown), "state");
        console.log(`a write in the pipe of ${caller}, Chrome ${when}: ${JSON.stringify({ applied: arrived, journal: state, answer, again })}`);
        return { answer, state, again, sentAgain, arrived: possible.some((count) => count === arrived) };
      }),
    );
    expect(observed).toEqual({ answer: expected, state: "maybe_committed", again: "OutcomeUnknown", sentAgain: 0, arrived: true });
  }, 240_000);
});

describe("the stop of an engine while a person signs in", () => {
  type Time = { readonly account: string; began: number | undefined; ended: number | undefined };

  const timed = () => {
    const watch = watching();
    const times: Array<Time> = [];
    const asked: Array<string> = [];
    let since: number | undefined;
    let hanging: ((pid: number) => Effect.Effect<unknown>) | undefined;
    const instrument: Instrument = (account, chrome) =>
      Effect.gen(function* () {
        const time: Time = { account, began: undefined, ended: undefined };
        times.push(time);
        yield* Effect.forkDetach(Effect.andThen(chrome.stopped, Effect.sync(() => (time.ended = performance.now()))));
        yield* Effect.addFinalizer(() => Effect.sync(() => (time.began = performance.now())));
        const seen = yield* watch.instrument(account, chrome);
        return {
          ...seen,
          call: (method, params, ...rest) => {
            if (since !== undefined) asked.push(method);
            const call = seen.call(method, params, ...rest);
            return hanging === undefined || method !== "Runtime.evaluate" ? call : Effect.andThen(hanging(chrome.pid), call);
          },
        };
      });
    const last = () => {
      const generation = watch.watched().at(-1);
      if (generation === undefined) throw new Error("No Chrome started.");
      return generation;
    };
    return {
      instrument,
      asked,
      last,
      hangs: Effect.asVoid(Effect.suspend(() => suspended(last().pid))),
      allHang: Effect.suspend(() => Effect.forEach(watch.watched().filter(({ stopped }) => !stopped), ({ pid }) => suspended(pid), { discard: true })),
      hangsAtNextProbe: Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const scope = yield* Effect.scope;
        hanging = (pid) => Effect.andThen(Scope.provide(suspended(pid), scope), Deferred.succeed(reached, undefined));
        return Deferred.await(reached);
      }),
      ends: () => times.filter(({ began }) => began !== undefined && since !== undefined && began >= since),
      stopped: (name: string, stop: Effect.Effect<unknown>) =>
        Effect.gen(function* () {
          const from = performance.now();
          const begun = yield* Clock.currentTimeMillis;
          since = from;
          yield* stop;
          const took = (yield* Clock.currentTimeMillis) - begun;
          const after = (at: number | undefined) => (at === undefined ? "never" : Math.round(at - from));
          console.log(`the stop ${name} took ${Math.round(took)} ms, Chromes ended from and to ${JSON.stringify(times.flatMap(({ began, ended }) => (began === undefined || began < from ? [] : [[after(began), after(ended)]])))}`);
          return took;
        }),
    };
  };

  const engineAt = (root: string, instrument?: Instrument, fixture?: FixtureOptions) =>
    Effect.gen(function* () {
      const scope = yield* Effect.acquireRelease(Scope.make(), (made) => Scope.close(made, Exit.void));
      const context = yield* Scope.provide(Layer.build(platformOf(platformAt(root, fixture).place, installationIn(root), enrolmentWith(chromeBrowser(root, instrument), "installed"))), scope);
      const connects = Context.get(context, Connects);
      const passes = (attempt: string, phase: "opening" | "waiting") => Effect.repeat(connects.follow(attempt, phase), { while: ({ state }) => state === phase });
      return { connects, passes, turns: Context.get(context, AccountTurns), stop: Effect.exit(Scope.close(scope, Exit.void)) };
    });

  const leftIn = (root: string) => ({ folders: foldersIn(root), stores: storesIn(root), keys: keysIn(root), rows: ["candidate", "removal"].map((table) => inFenceFile(root, `SELECT count(*) FROM ${table}`)[0]?.[0]) });

  const nothing = { folders: [], stores: [], keys: [], rows: [0, 0] };

  const onlyOf = (account: string) => ({ folders: [account], stores: [account], keys: [account], rows: [0, 0] });

  const holdersIn = (root: string, folder: string) => Effect.map(processTable(), (rows) => holdersOf(process.platform, rows, accountLayout(root, folder).profile).holders.map(({ pid }) => pid));

  const afterNextStart = (root: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* engineAt(root);
        yield* Effect.promise(() => settles(async () => leftIn(root).rows.every((count) => count === 0), "The end of what an attempt left").catch(() => undefined));
        return leftIn(root);
      }),
    );

  const savedOf = async (root: string) => ({ rows: await inRegistry(root, ({ known }) => known), identities: inFenceFile(root, "SELECT * FROM identity") });

  const others = { a: "site-of-a", b: "site-of-b" } as const;

  const recipes = new Map([
    [integration, fixtureRecipe],
    [others.a, fixtureRecipe],
    [others.b, siteRecipeWith({ tools: { whoami_of_b: fixtureRecipe.document.tools["whoami"] } })],
  ]);

  const signInOf: SignIn = ({ subject, evaluate }) => (subject === "a" || subject === "b" ? Effect.asVoid(evaluate(signedInAs(subject))) : Effect.void);

  const signsIn = async (seen: ReturnType<typeof timed>, origin: string) => {
    const generation = seen.last();
    const at = { generation, page: generation.made.at(-1) ?? "" };
    await settles(async () => (await evaluateIn(at, "location.origin")) === origin, "The page of the sign-in window");
    await evaluateIn(at, signedInAs("a"));
    return () => closeByPerson(generation, at.page);
  };

  const closesUntil = (closes: () => Promise<void>, reached: Effect.Effect<unknown>) => Effect.raceFirst(reached, Effect.forever(Effect.andThen(Effect.promise(() => closes().catch(() => undefined)), Effect.sleep(Duration.seconds(1)))));

  test("after the person cancelled it waits for the Chrome that hangs, and leaves no Chrome and no file of the attempt", async () => {
    const root = temporary();
    const seen = timed();
    const observed = await onSiteWith((time) =>
      Effect.gen(function* () {
        const engine = yield* engineAt(root, seen.instrument);
        const { attempt } = yield* engine.connects.start({ integration });
        yield* engine.passes(attempt, "opening");
        const [folder = ""] = foldersIn(root);
        yield* seen.hangs;
        const open = (yield* holdersIn(root, folder)).length > 0;
        yield* engine.connects.cancel(attempt);
        yield* Effect.sleep(Duration.millis(500));
        yield* seen.stopped("after a cancel", pastHanging(time, engine.stop));
        return { open, left: yield* holdersIn(root, folder), files: leftIn(root) };
      }),
    );
    expect(observed).toEqual({ open: true, left: [], files: nothing });
  }, 240_000);

  test.each(["an account is added", "an account is repaired"] as const)("with an open window while %s answers follow before a Chrome that hangs has ended, asks that Chrome for nothing and leaves only what was saved", async (purpose) => {
    const root = temporary();
    const repaired = purpose === "an account is repaired" ? await savedWithoutChrome(root, "a", recipes) : undefined;
    const before = repaired === undefined ? undefined : await savedOf(root);
    const seen = timed();
    const observed = await onSiteWith((time) =>
      Effect.gen(function* () {
        const engine = yield* engineAt(root, seen.instrument);
        const { attempt } = yield* engine.connects.start(repaired === undefined ? { integration } : { account: repaired });
        yield* engine.passes(attempt, "opening");
        const [folder = ""] = foldersIn(root);
        yield* seen.hangs;
        const following = yield* Effect.forkScoped(engine.connects.follow(attempt, "waiting"));
        yield* Effect.sleep(Duration.millis(200));
        const stopping = yield* Effect.forkScoped(seen.stopped(`while ${purpose}`, engine.stop));
        const { attempt: _, ...end } = yield* Fiber.join(following);
        const early = seen.ends().every(({ ended }) => ended === undefined) && stopping.pollUnsafe() === undefined;
        yield* pastHanging(time, Fiber.join(stopping));
        return { end, early, asked: seen.asked, left: yield* holdersIn(root, folder), files: leftIn(root), next: yield* afterNextStart(root) };
      }),
    );
    const files = repaired === undefined ? nothing : onlyOf(repaired);
    expect(observed).toEqual({ end: { state: "cancelled", by: "engine" }, early: true, asked: [], left: [], files, next: files });
    if (before !== undefined) expect<unknown>(await savedOf(root)).toEqual({ ...before, rows: before.rows.map((row) => ({ ...row, held: { ...row.held, unauthorizedAt: expect.any(Number) } })) });
  }, 240_000);

  test.each([["at the start page of the site", false], ["during a check beside the window", true]] as const)("ends its Chrome %s in less than 18 seconds beside the Chromes of two other accounts that hang, although a write is still open", async (where, checks) => {
    const root = temporary();
    const a = await savedWithoutChrome(root, "a", recipes, others.a);
    const b = await savedWithoutChrome(root, "b", recipes, others.b);
    const seen = timed();
    const observed = await onSiteWith((time) =>
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const engine = yield* Effect.acquireRelease(
          Effect.promise(() => connectEngineAt(root, chromeBrowser(root, seen.instrument, signInOf), { chromes: "installed", clock: time.clock, recipes })),
          ({ stop }) => Effect.promise(stop),
        );
        const read = yield* Effect.promise(() => actionOver(engine.target, "tool call", { tool: "whoami_of_b", account: b, input: {} }));
        const reply = yield* site.hold("send", "after");
        const sending = actionOver(engine.target, "tool call", { tool: "send_message", account: a, intentId: "i-1", input: { conversation: "c-1", text: "still open" } });
        yield* reply.reached;
        const attempt = yield* Effect.promise(() => engine.start({ integration }));
        yield* Effect.promise(() => engine.waits(attempt));
        const folders = foldersIn(root);
        const generation = seen.last();
        const at = { generation, page: generation.made.at(-1) ?? "" };
        yield* Effect.promise(() => settles(async () => (await evaluateIn(at, "location.origin")) === site.origin, "The page of the sign-in window"));
        if (checks) {
          const hangs = yield* seen.hangsAtNextProbe;
          yield* Effect.promise(() => evaluateIn(at, `void (location.href = "/home")`));
          yield* hangs;
        }
        yield* seen.allHang;
        const passed = Effect.andThen(Effect.promise(() => time.pass(waitForCalls)), Effect.promise(() => time.passStopOfHanging(3)));
        const [took] = yield* Effect.all([seen.stopped(`${where}, with two more accounts and an open write`, Effect.promise(engine.stop)), passed], { concurrency: "unbounded" });
        const ends = seen.ends();
        const overlap = Math.max(...ends.map(({ began = Infinity }) => began)) < Math.min(...ends.map(({ ended = 0 }) => ended));
        const left = yield* Effect.forEach(folders, (folder) => holdersIn(root, folder));
        yield* reply.release;
        const write = yield* Effect.promise(() => sending);
        return { read: Result.isSuccess(read), write: Result.isFailure(write), accounts: new Set(ends.map(({ account }) => account)).size, overlap, inTime: took < 18_000, left: left.flat() };
      }),
    );
    expect(observed).toEqual({ read: true, write: true, accounts: 3, overlap: true, inTime: true, left: [] });
  }, 240_000);

  test("during the check of a Chrome that hangs leaves nothing of the attempt, and removes its files after that Chrome has ended", async () => {
    const root = temporary();
    const seen = timed();
    const observed = await onSiteWith((time) =>
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const engine = yield* engineAt(root, seen.instrument);
        const { attempt } = yield* engine.connects.start({ integration });
        yield* engine.passes(attempt, "opening");
        const [folder = ""] = foldersIn(root);
        const closes = yield* Effect.promise(() => signsIn(seen, site.origin));
        const hangs = yield* seen.hangsAtNextProbe;
        yield* closesUntil(closes, hangs);
        const { state } = yield* engine.connects.follow(attempt);
        const { chrome } = seen.last();
        yield* seen.stopped("during the check", pastHanging(time, engine.stop));
        const { step } = yield* chrome.stopped;
        return { state, asked: step > 1, left: yield* holdersIn(root, folder), files: leftIn(root), next: yield* afterNextStart(root), rows: (yield* Effect.promise(() => savedOf(root))).rows };
      }),
    );
    expect(observed).toEqual({ state: "checking", asked: true, left: [], files: nothing, next: nothing, rows: [] });
  }, 240_000);

  test("during the publication waits for it although the Chrome ended before, and the account is complete after the next start", async () => {
    const root = temporary();
    const seen = timed();
    const observed = await onSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const publishing = yield* Deferred.make<void>();
        const executed = (_: string, text: string) => void (text.includes("FROM identity WHERE subject") && Deferred.doneUnsafe(publishing, Exit.void));
        const engine = yield* engineAt(root, seen.instrument, { executed });
        const { attempt } = yield* engine.connects.start({ integration });
        yield* engine.passes(attempt, "opening");
        const [folder = ""] = foldersIn(root);
        const turn = yield* Deferred.make<void>();
        yield* Effect.forkScoped(engine.turns.inTurn(folder, Deferred.await(turn)));
        const closes = yield* Effect.promise(() => signsIn(seen, site.origin));
        yield* closesUntil(closes, Deferred.await(publishing));
        yield* seen.last().chrome.stopped;
        const stopping = yield* Effect.forkScoped(seen.stopped("during the publication", engine.stop));
        yield* Effect.sleep(Duration.millis(500));
        const waits = stopping.pollUnsafe() === undefined;
        yield* Deferred.succeed(turn, undefined);
        yield* Fiber.join(stopping);
        const { rows, identities } = yield* Effect.promise(() => savedOf(root));
        return { waits, left: yield* holdersIn(root, folder), files: leftIn(root), next: yield* afterNextStart(root), complete: [rows.map((row) => [row.account, isConnected(row)]), identities.length], folder };
      }),
    );
    const { folder, ...rest } = observed;
    expect(rest).toEqual({ waits: true, left: [], files: onlyOf(folder), next: onlyOf(folder), complete: [[[folder, true]], 1] });
  }, 240_000);
});
