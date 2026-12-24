import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Logger, Option, Result, Scope } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import { holdersOf, processTable } from "../../../../packages/browser/processes.ts";
import { accountLayout } from "../../../../packages/browser/profile.ts";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import { stations } from "../../../../packages/browser/test/chrome.ts";
import { suspended } from "../../../../packages/browser/test/hold.ts";
import type { Enrolled } from "../../src/accounts.ts";
import type { Grant } from "@ownmcp/contracts/grant";
import { AccountLease } from "../../src/dispatch.ts";
import type { Endpoint } from "../../src/endpoint.ts";
import type { Instrument } from "../../src/lease.ts";
import { actionOver, chromeEnrolment, enrolled, enrolledOpen, errorClassOf, grantOver, mcpAt, platformAt, runDaemon, seedAccounts, sourceWith, testEndpoint } from "../platform-engine.ts";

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

  test("after it opened asks a Chrome that hangs for nothing before it ends that Chrome, and leaves none", async () => {
    const root = temporary();
    const observed = await onSite(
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
        yield* engine.stop;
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

  const servedOn = async (root: string, instrument?: Instrument) => {
    const directory = temporary();
    const target = testEndpoint(directory);
    const daemon = runDaemon(platformAt(root).place, target, undefined, chromeEnrolment(root, sourceWith([enrolled("a")]), instrument).enrolment);
    await daemon.announced;
    await grantOver(target, everyAccount);
    return { target, stop: daemon.stop };
  };

  test.each([
    { caller: "the owner", chrome: "goes on before the engine ends it", answer: "OutcomeUnknown", arrived: [1] },
    { caller: "the owner", chrome: "goes on while the engine ends it", answer: "OutcomeUnknown", arrived: [0, 1] },
    { caller: "the owner", chrome: "never goes on", answer: "OutcomeUnknown", arrived: [0] },
    { caller: "an assistant", chrome: "goes on before the engine ends it", answer: "the connection ends", arrived: [1] },
  ] as const)("of $caller may have arrived in the answer and after the next start, when Chrome $chrome", async ({ caller, chrome: when, answer: expected, arrived: possible }) => {
    const root = temporary();
    await seedAccounts(root, ["a"]);
    const observed = await onSite(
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
          ),
        );
        const { send } = yield* Effect.promise(async () => callers[caller](engine.target));
        const sending = send();
        const resume = yield* Deferred.await(written);
        const stopping = engine.stop();
        if (when === "goes on before the engine ends it") yield* Effect.andThen(resume, reply.reached);
        if (when === "goes on while the engine ends it") yield* Effect.andThen(Deferred.await(ending), resume);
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
