import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Logger, Option, Scope } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import { holdersOf, processTable } from "../../../../packages/browser/processes.ts";
import { accountLayout } from "../../../../packages/browser/profile.ts";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import { stations } from "../../../../packages/browser/test/chrome.ts";
import { suspended } from "../../../../packages/browser/test/hold.ts";
import type { Enrolled } from "../../src/accounts.ts";
import { AccountLease } from "../../src/dispatch.ts";
import type { Instrument } from "../../src/lease.ts";
import { chromeEnrolment, enrolled, enrolledOpen, sourceWith } from "../platform-engine.ts";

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
    const observed = await onSite(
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
        yield* engine.stop;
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
    const observed = await onSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const ending = yield* Deferred.make<void>();
        const engine = yield* engineOn(root, [open], (_, chrome) => Effect.as(Effect.addFinalizer(() => Deferred.succeed(ending, undefined)), chrome));
        yield* engine.lease.leaseOf(open.account).acquire(site.origin);
        yield* Effect.asVoid(suspended(engine.chromes[0]?.chrome.pid ?? 0));
        yield* Effect.forkScoped(Effect.exit(engine.lease.forget(open.account)));
        yield* Deferred.await(ending);
        yield* engine.stop;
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

  test.skipIf(process.platform === "darwin")("while the Chrome that writes the startup setting runs starts no Chrome for the window and leaves none", async () => {
    expect(await opening(temporary(), (method, params) => method === "Target.createTarget" && Reflect.get(params, "url") === "chrome://settings/")).toEqual({ window: true, startedSince: 0, resolved: true, left: [] });
  }, 120_000);
});
