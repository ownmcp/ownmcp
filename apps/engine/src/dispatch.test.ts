import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant, Level } from "@ownmcp.dev/contracts/grant";
import { ArrivedCall, arriving } from "@ownmcp.dev/core/call-order";
import { type Executor, type LeaseCheck, type LeaseFailure, type SessionRequest, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { type CompiledRecipe, validateRecipe } from "@ownmcp.dev/format/document";
import { Unicode } from "@ownmcp.dev/mirror/unicode";
import { Context, Deferred, Effect, Fiber, Layer, Option, Result, Scheduler, Schema, type Scope, SubscriptionRef } from "effect";
import { AccountRegistry, AccountSource, type Enrolled, layerAccounts, Recipes, unreadRegistry } from "./accounts.ts";
import { platformToolOf } from "./actions.ts";
import { layerPlatformDispatcher, platformDefinitions } from "./dispatch.ts";
import { DispatchJournal } from "./platform.ts";
import { layerSettings } from "./settings.ts";
import { layerNoAccounts } from "../test/admission-seams.ts";
import { noEdit, regranted } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import { actingAs, type Caller, layerProfiles, Principal, Profiles } from "./profiles.ts";
import type { EngineTool } from "./tools.ts";
import { unicode } from "../test/mirror-start.ts";
import { described, renamed } from "../test/recipe-changes.ts";
import { actionOver, callAction, enrolled, grantOver, enrolmentOf, errorClassOf, fixtureLogo, fixtureRecipe, fixtureSite, integration, json, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint, withJournal } from "../test/platform-engine.ts";

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const installation = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-dispatch-"));
  directories.push(directory);
  return directory;
};

const template = scratch("dispatch-seed");

let seeding: Promise<void> | undefined;

const seeded = async (root: string) => {
  await (seeding ??= seedAccounts(template));
  cpSync(template, root, { recursive: true });
};

const grantOf = (selection: Grant["selection"], levels: { readonly [account: string]: Level } = {}): Grant => ({
  principal: { entry: "stdio", profile: "default" },
  selection,
  newTools: "level", known: [],
  entries: Object.entries(levels).map(([account, level]) => ({ kind: "account", account, integration: "site", level, exceptions: [] })),
});

const everyAccount = grantOf({ kind: "allAccounts", defaultLevel: "readWrite" });

const named = (levels: { readonly [account: string]: Level }) => grantOf({ kind: "namedAccounts" }, levels);

type Seen = Schema.Json | { readonly [key: string]: unknown };

const seenOf = (result: Result.Result<Schema.Json, { readonly _tag: string }>): Seen => (Result.isSuccess(result) ? result.success : result.failure);

type Reading = (current: Effect.Effect<ReadonlyArray<Enrolled>>) => Effect.Effect<ReadonlyArray<Enrolled>>;

type Stage = { readonly journal?: Layer.Layer<never> | Layer.Layer<DispatchJournal>; readonly reading?: Reading; readonly known?: AccountRegistry["known"]; readonly recipes?: ReadonlyMap<string, CompiledRecipe> };

const composed = (accounts: ReadonlyArray<Enrolled>, executor: (account: string, check: LeaseCheck) => Effect.Effect<Executor, LeaseFailure>, { journal = Layer.empty, reading = (current) => current, known = unreadRegistry.known, recipes }: Stage = {}) =>
  Effect.gen(function* () {
    const source = sourceWith(accounts);
    const root = installation();
    yield* Effect.promise(() => seeded(root));
    const { lease, acquired } = scriptedLease(executor);
    const enrolment = enrolmentOf(source, lease, recipes);
    const read = Layer.effect(AccountSource)(Effect.map(AccountSource, (held) => ({ ...held, current: reading(held.current) }))).pipe(Layer.provide(enrolment));
    const services = yield* Layer.build(
      layerPlatformDispatcher.pipe(
        Layer.provide(Layer.merge(journal, Layer.succeed(AccountRegistry)({ ...unreadRegistry, known }))),
        Layer.provideMerge(Layer.merge(layerAccounts, layerSettings)),
        Layer.provideMerge(Layer.mergeAll(platformAt(root).platform, enrolment, read)),
        Layer.provide(Layer.succeed(Unicode)(unicode)),
      ),
    );
    const tools = new Map<string, EngineTool>();
    for (const { definition } of (yield* Effect.provideContext(platformDefinitions, services)).tools) tools.set(definition.name, yield* Effect.provideContext(platformToolOf(definition), services));
    const call = (caller: Caller, name: string, input: Schema.Json) =>
      Effect.suspend(() => {
        const tool = tools.get(name);
        return tool === undefined ? Effect.die(new Error(`No platform tool is named ${name}.`)) : Effect.map(Effect.result(Effect.provideService(Effect.map(tool.run(input), ({ value }) => value), Principal, caller)), seenOf);
      });
    const grant = regranted;
    const writtenAs = Effect.provideContext(
      Effect.flatMap(DispatchJournal, (journals) =>
        journals.use((held) =>
          Effect.flatMap(Effect.orDie(held.claims), (claims) =>
            Effect.forEach(claims.filter(({ operation }) => operation === "sendMessage"), ({ id }) => Effect.map(Effect.orDie(held.attemptOf(id)), Option.getOrUndefined)),
          ),
        ),
      ),
      services,
    );
    return { call, grant, acquired, source, writtenAs, recipes: Context.get(services, Recipes) };
  });

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>, profiles: ReadonlyArray<string> = ["default"]) => {
  const root = installation();
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: profiles.map((id) => ({ id, desktopControl: true })) }));
  return Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(layerProfiles(path.join(root, "profiles.json")).pipe(Layer.provide(layerNoAccounts)))));
};

const profile = actingAs("default");

const message = (text: string, controls: { readonly [key: string]: Schema.Json } = {}) => ({ conversation: "c-1", text, ...controls });

describe("the platform dispatch composition", () => {
  test("C2: two concurrent calls of one profile on one account both succeed", async () => {
    const both = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const site = fixtureSite();
    let arrived = 0;
    const held: Executor = {
      ...site.executor,
      read: (request) =>
        Effect.andThen(
          Effect.suspend(() => {
            arrived += 1;
            return arrived === 2 ? Deferred.succeed(both, undefined) : Effect.void;
          }),
          Effect.andThen(Deferred.await(release), site.executor.read(request)),
        ),
    };
    const seen = await run(
      Effect.gen(function* () {
        const { call, grant } = yield* composed([enrolled("a")], () => Effect.succeed(held));
        yield* grant(everyAccount);
        const first = yield* Effect.forkChild(call(profile, "whoami", { account: "a" }));
        const second = yield* Effect.forkChild(call(profile, "whoami", { account: "a" }));
        yield* Effect.raceFirst(Deferred.await(both), Effect.raceFirst(Fiber.await(first), Fiber.await(second)));
        yield* Deferred.succeed(release, undefined);
        return [yield* Fiber.join(first), yield* Fiber.join(second)];
      }),
    );
    expect(seen).toEqual([{ id: "a" }, { id: "a" }]);
  });

  test("sends one of two equal changes that came in together, also if the second one reaches the account after the first is done", async () => {
    const site = fixtureSite();
    const seen = await run(
      Effect.gen(function* () {
        const { call, grant, writtenAs } = yield* composed([enrolled("a")], () => Effect.succeed(site.executor));
        yield* grant(everyAccount);
        const [first, second] = [yield* arriving, yield* arriving];
        const sent = (intentId: string, arrived: typeof first) => Effect.provideService(call(profile, "send_message", message("hi", { account: "a", intentId })), ArrivedCall, arrived);
        yield* sent("one", first);
        return { second: yield* sent("two", second), sent: (yield* writtenAs).filter((attempt) => attempt?.state === "committed").length };
      }),
    );
    expect(seen).toMatchObject({ second: { _tag: "AttemptHeld" }, sent: 1 });
  });

  test("C4: a call without account uses the one granted account, names the choices of several and is denied without one", async () => {
    const site = fixtureSite();
    const seen = await run(
      Effect.gen(function* () {
        const { call, grant } = yield* composed([enrolled("a"), enrolled("b")], () => Effect.succeed(site.executor));
        yield* grant(named({ a: "readWrite" }));
        const one = yield* call(profile, "whoami", {});
        yield* grant(everyAccount);
        const two = yield* call(profile, "whoami", {});
        yield* grant(named({}));
        const none = yield* call(profile, "whoami", {});
        yield* grant(named({ a: "readWrite", b: "read" }));
        const write = yield* call(profile, "send_message", message("hi", { intentId: "i-1" }));
        return { one, two, none, write, accounts: site.requests().length };
      }),
    );
    expect(seen).toEqual({ one: { id: "a" }, two: { _tag: "AccountRequired", choices: ["a", "b"] }, none: { _tag: "GrantDenied" }, write: { id: "c-1-m2" }, accounts: 4 });
  });

  test("C5: equal content with and without the account selector sends once and answers the second call with the receipt", async () => {
    const site = fixtureSite();
    const seen = await run(
      Effect.gen(function* () {
        const { call, grant } = yield* composed([enrolled("a")], () => Effect.succeed(site.executor));
        yield* grant(named({ a: "readWrite" }));
        const first = yield* call(profile, "send_message", { ...message("hi", { intentId: "i-1" }), account: "a" });
        const second = yield* call(profile, "send_message", message("hi", { intentId: "i-1" }));
        return { first, second, mutations: site.mutations() };
      }),
    );
    expect(seen).toEqual({ first: { id: "c-1-m2" }, second: { duplicateOf: expect.any(String), outcome: "committed" }, mutations: 1 });
  });

  test("C6: an intent id reused with changed content through the platform tool is refused and sends once", async () => {
    const site = fixtureSite();
    const seen = await run(
      Effect.gen(function* () {
        const { call, grant } = yield* composed([enrolled("a")], () => Effect.succeed(site.executor));
        yield* grant(everyAccount);
        const first = yield* call(profile, "send_message", { ...message("hi", { intentId: "i-1" }), account: "a" });
        const changed = yield* call(profile, "send_message", { ...message("changed", { intentId: "i-1" }), account: "a" });
        return { first, changed, mutations: site.mutations() };
      }),
    );
    expect(seen).toEqual({ first: { id: "c-1-m2" }, changed: expect.objectContaining({ _tag: "InputInvalid", reason: "intentConflict" }), mutations: 1 });
  });

  test("a write that could not leave from account a leaves from a with its first text after b is connected, and a repeat with other text sends nothing", async () => {
    const written: Array<readonly [string, string | undefined]> = [];
    const site = fixtureSite((request) => {
      if (request.operation === "sendMessage") written.push([request.account, request.body]);
      return undefined;
    });
    let failing = true;
    const seen = await run(
      Effect.gen(function* () {
        const { call, grant, source } = yield* composed([enrolled("a")], (account) => (failing ? Effect.fail(new SessionUnavailable({ account })) : Effect.succeed(site.executor)));
        yield* grant(everyAccount);
        const unsent = yield* call(profile, "send_message", { ...message("hi", { intentId: "i-1" }), account: "a" });
        failing = false;
        yield* SubscriptionRef.set(source, [enrolled("a"), enrolled("b")]);
        const changed = yield* call(profile, "send_message", { ...message("changed", { intentId: "i-1" }), account: "a" });
        const before = written.length;
        const repeated = yield* call(profile, "send_message", { ...message("hi", { intentId: "i-1" }), account: "a" });
        const last = yield* call(profile, "send_message", { ...message("hi", { intentId: "i-1" }), account: "a" });
        return { unsent, changed, before, repeated, last };
      }),
    );
    expect({ ...seen, written }).toEqual({
      unsent: expect.objectContaining({ _tag: "SessionUnavailable" }),
      changed: expect.objectContaining({ _tag: "InputInvalid", reason: "intentConflict" }),
      before: 0,
      repeated: { id: "c-1-m2" },
      last: { duplicateOf: expect.any(String), outcome: "committed" },
      written: [["a", expect.stringContaining('"hi"')]],
    });
  });

  test("C10: a duplicate and a recorded unknown answer from the journal while the lease fails, with no acquisition", async () => {
    const site = fixtureSite((request) => (request.operation === "sendMessage" && request.body?.includes("lost") === true ? json(202, { status: "accepted" }) : undefined));
    let failing = false;
    const seen = await run(
      Effect.gen(function* () {
        const { call, grant, acquired } = yield* composed([enrolled("a")], (account) => (failing ? Effect.fail(new SessionUnavailable({ account })) : Effect.succeed(site.executor)));
        yield* grant(everyAccount);
        const first = yield* call(profile, "send_message", { ...message("hi", { intentId: "i-1" }), account: "a" });
        const lost = yield* call(profile, "send_message", { ...message("lost", { intentId: "i-2" }), account: "a" });
        failing = true;
        const before = acquired().length;
        const duplicate = yield* call(profile, "send_message", { ...message("hi", { intentId: "i-1" }), account: "a" });
        const unknown = yield* call(profile, "send_message", { ...message("lost", { intentId: "i-2" }), account: "a" });
        return { first, lost, duplicate, unknown, acquired: acquired().length - before, mutations: site.mutations() };
      }),
    );
    expect(seen).toEqual({
      first: { id: "c-1-m2" },
      lost: { _tag: "OutcomeUnknown" },
      duplicate: { duplicateOf: expect.any(String), outcome: "committed" },
      unknown: { _tag: "OutcomeUnknown" },
      acquired: 0,
      mutations: 2,
    });
  });
});

describe("a profile that is disconnected and connected again", () => {
  test("has no call sent in between, and its calls reach the site again afterwards", async () => {
    const site = fixtureSite();
    const seen = await run(
      Effect.gen(function* () {
        const { call, grant } = yield* composed([enrolled("a")], () => Effect.succeed(site.executor));
        yield* grant(everyAccount);
        const { disconnect, open } = yield* Profiles;
        const asked = Effect.map(call(profile, "whoami", { account: "a" }), (answer) => ({ answer, requests: site.requests().length }));
        const first = yield* asked;
        yield* disconnect({ program: "claude-code", entries: { "claude-code": ["default"] }, withOthers: false }, () => Effect.succeed({ state: "already_absent", destination: "" }));
        const between = yield* asked;
        yield* open("default", "claude-code");
        return { first, between, after: yield* asked };
      }),
    );
    const once = seen.first.requests;
    expect({ ...seen, once: once > 0 }).toEqual({ first: { answer: { id: "a" }, requests: once }, between: { answer: { _tag: "GrantDenied" }, requests: once }, after: { answer: { id: "a" }, requests: 2 * once }, once: true });
  });

  test("denies a call from before the end that waits for its browser, also when it goes on after the next connection", async () => {
    const site = fixtureSite();
    const [waits, browser] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    const seen = await run(
      Effect.gen(function* () {
        const { call, grant } = yield* composed([enrolled("a")], () => Effect.as(Effect.andThen(Deferred.succeed(waits, undefined), Deferred.await(browser)), site.executor));
        yield* grant(everyAccount);
        const { connectionOf, disconnect, open } = yield* Profiles;
        const old = yield* Effect.forkChild(call(profile, "send_message", message("hi", { account: "a", intentId: "i-1" })));
        yield* Deferred.await(waits);
        const before = yield* connectionOf("default");
        const ending = yield* Effect.forkChild(disconnect({ program: "claude-code", entries: { "claude-code": ["default"] }, withOthers: false }, () => Effect.succeed({ state: "already_absent", destination: "" })));
        while (before.open()) yield* Effect.sleep(5);
        yield* open("default", "claude-code");
        yield* Deferred.succeed(browser, undefined);
        const answer = yield* Fiber.join(old);
        yield* Fiber.join(ending);
        return { answer, requests: site.requests() };
      }),
    );
    expect(seen).toEqual({ answer: { _tag: "GrantDenied" }, requests: [] });
  });
});

describe("a repeat with an intent id and without an account", () => {
  const work = actingAs("work");
  const intent = message("hi", { intentId: "i-1" });
  const receipt = { duplicateOf: expect.any(String), outcome: "committed" };
  const denied = { _tag: "GrantDenied" };
  const refused = expect.objectContaining({ _tag: "SessionUnavailable" });

  const firsts = ["sent", "unclear", "unsent"] as const;

  type First = (typeof firsts)[number];

  const attempted = (first: First, through: (executor: Executor) => Executor = (executor) => executor) =>
    Effect.gen(function* () {
      const written: Array<string> = [];
      const site = fixtureSite((request) => {
        if (request.operation !== "sendMessage") return undefined;
        written.push(request.account);
        return first === "unclear" ? json(202, { status: "accepted" }) : undefined;
      });
      const executor = through(site.executor);
      const lost = { session: first === "unsent" };
      const stage = yield* composed([enrolled("a")], (account) => (lost.session ? Effect.fail(new SessionUnavailable({ account })) : Effect.succeed(executor)));
      yield* stage.grant(everyAccount);
      yield* stage.call(profile, "send_message", intent);
      const connect = (...accounts: ReadonlyArray<string>) => SubscriptionRef.set(stage.source, accounts.map((account) => enrolled(account)));
      return { ...stage, written, lost, connect, repeat: stage.call(profile, "send_message", intent), named: stage.call(profile, "send_message", { ...intent, account: "a" }) };
    });

  test.each([
    ["sent", receipt],
    ["unclear", { _tag: "OutcomeUnknown" }],
    ["unsent", { id: "c-1-m2" }],
  ] as const)("goes to the account of the first attempt, which was %s, while two accounts fit, also after that account was away", async (first, answer) => {
    const seen = await run(
      Effect.gen(function* () {
        const { connect, lost, repeat, written } = yield* attempted(first);
        lost.session = false;
        yield* connect("b");
        yield* connect("a", "b");
        return { answer: yield* repeat, written };
      }),
    );
    expect(seen).toEqual({ answer, written: ["a"] });
  });

  const changes = ["gone", "read only", "without access"] as const;

  test.each(changes.flatMap((change) => firsts.map((first) => [change, first] as const)))("gets the error of a call that names the first account while that account is %s and the first attempt was %s, and nothing leaves from the other one", async (change, first) => {
    const seen = await run(
      Effect.gen(function* () {
        const { connect, grant, lost, named: naming, repeat, written } = yield* attempted(first);
        lost.session = false;
        const before = written.length;
        yield* change === "gone" ? connect("b") : connect("a", "b");
        if (change !== "gone") yield* grant(named({ a: change === "read only" ? "read" : "none", b: "readWrite" }));
        return { repeat: yield* repeat, named: yield* naming, sent: written.length - before };
      }),
    );
    expect(seen).toEqual({ repeat: denied, named: denied, sent: 0 });
  });

  test("goes to the account of the attempt that repeatOf names while two accounts fit", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { call, connect, repeat, written } = yield* attempted("sent");
        yield* connect("a", "b");
        const repeatOf = String(Reflect.get(Object(yield* repeat), "duplicateOf"));
        return { answer: yield* call(profile, "send_message", message("hi", { repeatOf })), written };
      }),
    );
    expect(seen).toEqual({ answer: { id: "c-1-m3" }, written: ["a", "a"] });
  });

  test("stays with the first account when it fails there again", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { connect, lost, repeat, written } = yield* attempted("unsent");
        yield* connect("a", "b");
        const again = yield* repeat;
        lost.session = false;
        return { again, sent: yield* repeat, last: yield* repeat, written };
      }),
    );
    expect(seen).toEqual({ again: refused, sent: { id: "c-1-m2" }, last: receipt, written: ["a"] });
  });

  test("asks for the account when the id has attempts on several, offers only those that the caller can use, and the chosen one has its own attempt", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { call, connect, repeat, written } = yield* attempted("sent");
        yield* connect("a", "b", "c");
        yield* call(profile, "send_message", { ...intent, account: "b" });
        const both = yield* repeat;
        yield* connect("b", "c");
        const one = yield* repeat;
        const chosen = yield* call(profile, "send_message", { ...intent, account: "b" });
        yield* connect("c");
        return { both, one, chosen, none: yield* repeat, written };
      }),
    );
    expect(seen).toEqual({ both: { _tag: "AccountRequired", choices: ["a", "b"] }, one: { _tag: "AccountRequired", choices: ["b"] }, chosen: receipt, none: denied, written: ["a", "b"] });
  });

  test("counts only the attempts of its own profile", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { call, connect, grant, repeat, written } = yield* attempted("sent");
        yield* grant({ ...everyAccount, principal: { entry: "stdio", profile: "work" } });
        yield* connect("a", "b");
        const several = yield* call(work, "send_message", intent);
        yield* connect("b");
        return { several, only: yield* call(work, "send_message", intent), first: yield* repeat, written };
      }),
      ["default", "work"],
    );
    expect(seen).toEqual({ several: { _tag: "AccountRequired", choices: ["a", "b"] }, only: { id: "c-1-m3" }, first: denied, written: ["a", "b"] });
  });

  test("two repeats at once send once from the first account while another account joins or takes its place", async () => {
    const racing = (joined: ReadonlyArray<string>) =>
      run(
        Effect.gen(function* () {
          const reached = yield* Deferred.make<void>();
          const opened = yield* Deferred.make<void>();
          const held = Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened));
          const { call, connect, lost, written } = yield* attempted("unsent", (executor) => ({ ...executor, read: (request) => (request.operation === "liveConversation" ? Effect.andThen(held, executor.read(request)) : executor.read(request)) }));
          lost.session = false;
          const first = yield* Effect.forkChild(call(profile, "send_message", intent));
          yield* Deferred.await(reached);
          yield* connect(...joined);
          const second = yield* Effect.forkChild(call(profile, "send_message", intent));
          for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
          yield* Deferred.succeed(opened, undefined);
          return { first: yield* Fiber.join(first), second: yield* Fiber.join(second), written };
        }),
      );
    expect({ joins: await racing(["a", "b"]), replaces: await racing(["b"]) }).toEqual({
      joins: { first: { id: "c-1-m2" }, second: receipt, written: ["a"] },
      replaces: { first: denied, second: denied, written: [] },
    });
  });

  test("a read, a write with a new id and a write without an id still take the only account that fits", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { call, connect } = yield* attempted("sent");
        yield* connect("b");
        return { read: yield* call(profile, "whoami", { intentId: "i-1" }), other: yield* call(profile, "send_message", message("new", { intentId: "i-2" })), none: yield* call(profile, "send_message", message("none")) };
      }),
    );
    expect(seen).toEqual({ read: { id: "b" }, other: { id: "c-1-m3" }, none: { id: "c-1-m4" } });
  });

  test("a caller without access is denied while the journal is locked, and a caller with access learns that it is locked", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { call, grant } = yield* composed([enrolled("a"), enrolled("b")], () => Effect.succeed(fixtureSite().executor), { journal: Layer.succeed(DispatchJournal)({ use: () => Effect.fail({ _tag: "StoreLocked" }) }) });
        yield* grant(named({}));
        const without = yield* call(profile, "send_message", intent);
        yield* grant(everyAccount);
        return { without, unnamed: yield* call(profile, "send_message", intent), named: yield* call(profile, "send_message", { ...intent, account: "a" }) };
      }),
    );
    expect(seen).toEqual({ without: denied, unnamed: { _tag: "StoreLocked" }, named: { _tag: "StoreLocked" } });
  });
});

const signedInAs = (subject: string, connection: number): Enrolled => ({ ...enrolled("a"), connection, bindings: enrolled("a").bindings.map(({ origin }) => ({ origin, subject })) });

const haltedAt = (step: number) => {
  const inner = new Scheduler.MixedScheduler();
  const reached = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  let steps = 0;
  let halting = false;
  const scheduler: Scheduler.Scheduler = {
    executionMode: "async",
    shouldYield: () => {
      steps += 1;
      halting = steps === step;
      return halting;
    },
    makeDispatcher: () => {
      const dispatcher = inner.makeDispatcher();
      return {
        flush: () => dispatcher.flush(),
        scheduleTask: (task, priority) => {
          if (!halting) return dispatcher.scheduleTask(task, priority);
          halting = false;
          reached.resolve();
          void resumed.promise.then(() => dispatcher.scheduleTask(task, priority));
        },
      };
    },
  };
  return { scheduler, steps: () => steps, reached: reached.promise, resume: () => resumed.resolve() };
};

describe("a kept session of an account", () => {
  test("takes no call that read the account before a new sign-in: the call is sent with the new one", async () => {
    const site = fixtureSite();
    const observed = await run(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        let armed = false;
        const reading: Reading = (current) =>
          Effect.suspend(() => {
            if (!armed) return current;
            armed = false;
            return Effect.tap(current, () => Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released)));
          });
        const { call, grant, source } = yield* composed([signedInAs("zoe", 1)], () => Effect.succeed(site.executor), { reading });
        yield* grant(everyAccount);
        armed = true;
        const late = yield* Effect.forkChild(call(profile, "get_conversation", { account: "a", id: "c-1" }));
        yield* Deferred.await(reached);
        yield* SubscriptionRef.set(source, [signedInAs("a", 2)]);
        const next = yield* call(profile, "get_conversation", { account: "a", id: "c-2" });
        yield* Deferred.succeed(released, undefined);
        return { next, late: yield* Fiber.join(late) };
      }),
    );
    expect(observed).toEqual({ next: expect.objectContaining({ id: "c-2" }), late: expect.objectContaining({ id: "c-1" }) });
  });

  test("answers a call that a new sign-in overtakes at any step before it begins in its session, also when the account was signed out until then, and sends its message once, and ends it with SessionChanged and no message when no other call has begun the new session", async () => {
    const site = fixtureSite();
    const whole = haltedAt(0);
    let leasedAt = 0;
    const leased = Effect.sync(() => {
      leasedAt ||= whole.steps();
      return site.executor;
    });
    const { answers, marked } = await run(
      Effect.gen(function* () {
        const connections = { a: 1, b: 1 };
        let signedOut = false;
        const signedIn = () => [{ ...enrolled("a"), connection: connections.a }, { ...enrolled("b"), connection: connections.b }];
        const known = Effect.sync(() => signedIn().map(({ account, connection }, at) => ({ account, integration, number: at + 1, placement: "device", held: { _tag: "Active", connection, signedOut, checkpoint: false, unauthorizedAt: undefined } as const })));
        const { call, grant, source } = yield* composed(signedIn(), () => leased, { known });
        yield* grant(everyAccount);
        yield* Effect.all([call(profile, "whoami", { account: "a" }), call(profile, "whoami", { account: "b" })]);
        const sending = (account: string, text: string, { scheduler }: ReturnType<typeof haltedAt>) => Effect.provideService(call(profile, "send_message", { account, ...message(text) }), Scheduler.Scheduler, scheduler);
        yield* sending("a", "whole", whole);
        const seen = [];
        let [overtaken, begun] = [0, leasedAt];
        for (let turn = 0; begun - overtaken > 1; turn += 1) {
          const step = Math.floor((overtaken + begun) / 2);
          const account = turn % 2 === 0 ? "b" : "a";
          const halted = haltedAt(step);
          const sent = site.mutations();
          const late = yield* Effect.forkChild(sending(account, `step ${step}`, halted));
          yield* Effect.promise(() => halted.reached);
          connections[account] += 1;
          yield* SubscriptionRef.set(source, signedIn());
          const next = yield* Effect.forkChild(call(profile, "whoami", { account }));
          const passed = Option.isSome(yield* Effect.timeoutOption(Fiber.join(next), 200));
          halted.resume();
          const answer = yield* Fiber.join(late);
          yield* Fiber.join(next);
          if (passed) {
            overtaken = step;
            seen.push({ answer, sent: site.mutations() - sent });
          } else begun = step;
        }
        const signedOutUntil = (begun: "by another call" | "by nobody") =>
          Effect.gen(function* () {
            const sent = site.mutations();
            signedOut = true;
            const without = yield* call(profile, "whoami", { account: "a" });
            const halted = haltedAt(overtaken);
            const late = yield* Effect.forkChild(sending("a", `new session begun ${begun}`, halted));
            yield* Effect.raceFirst(Effect.promise(() => halted.reached), Fiber.await(late));
            signedOut = false;
            connections.a += 1;
            yield* SubscriptionRef.set(source, signedIn());
            if (begun === "by another call") yield* call(profile, "whoami", { account: "a" });
            halted.resume();
            return { without, late: yield* Fiber.join(late), sent: site.mutations() - sent };
          });
        return { answers: seen, marked: [yield* signedOutUntil("by another call"), yield* signedOutUntil("by nobody")] };
      }),
    );
    expect(answers.length).toBeGreaterThan(0);
    for (const answer of answers) expect(answer).toEqual({ answer: { id: expect.any(String) }, sent: 1 });
    const without = expect.objectContaining({ _tag: "SignedOut" });
    expect(marked).toEqual([{ without, late: { id: expect.any(String) }, sent: 1 }, { without, late: { _tag: "SessionChanged" }, sent: 0 }]);
  });

  const places = [
    ["a read that waits for its Chrome", "get_conversation", "lease"],
    ["a read right before its request", "get_conversation", "getConversation"],
    ["a read between its two requests", "read_conversation", "after findConversation"],
    ["a write that waits for its Chrome", "send_message", "lease"],
    ["a write between its token and its hand-off", "send_message", "after composeToken"],
    ["a write between its hand-off and its request", "send_message", "sendMessage"],
  ] as const;

  const renewed = signedInAs("a", 2);

  const changes = [
    ["a new sign-in", [renewed], "SessionChanged"],
    ["a pause", [{ ...signedInAs("a", 1), paused: true }], "AccountPaused"],
    ["a pause after a new sign-in", [{ ...renewed, paused: true }], "AccountPaused"],
  ] as const;

  const departures = [
    ["the withdrawal of its recipe", "withdrawn", "RecipeRemoved"],
    ["the withdrawal of its recipe with a repaired one that has the same tools", "repaired", "RecipeRemoved"],
    ["the withdrawal of its recipe and the loss of its right", "no right", "GrantDenied"],
  ] as const;

  test("a lease checks its own call: open for its account, and failed once the recipe of the call is withdrawn", async () => {
    const site = fixtureSite();
    const checked: Array<string> = [];
    const observed = await run(
      Effect.gen(function* () {
        let withdraw = Effect.void;
        const noting = ({ unpaused }: LeaseCheck) => Effect.tapError(Effect.tap(unpaused, () => Effect.sync(() => void checked.push("open"))), ({ _tag }) => Effect.sync(() => void checked.push(_tag)));
        const { call, grant, recipes } = yield* composed([signedInAs("a", 1)], (_, check) => Effect.as(Effect.andThen(noting(check), Effect.andThen(Effect.suspend(() => withdraw), noting(check))), site.executor), { recipes: new Map([[integration, fixtureRecipe]]) });
        yield* grant(everyAccount);
        withdraw = Effect.sync(() => void recipes.withdraw([fixtureRecipe]));
        return { answer: yield* call(profile, "send_message", { account: "a", ...message("hi", { intentId: "i-1" }) }), sent: site.requests().length };
      }),
    );
    expect({ ...observed, checked }).toEqual({ answer: expect.objectContaining({ _tag: "RecipeRemoved" }), sent: 0, checked: ["open", "RecipeWithdrawn"] });
  });

  test("a write that waits for its admission while its recipe is replaced by one that renames its limit class is sent once with a normal answer", async () => {
    const site = fixtureSite();
    const observed = await run(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const { call, grant, recipes } = yield* composed([signedInAs("a", 1)], () => Effect.succeed(site.executor), { recipes: new Map([[integration, fixtureRecipe]]) });
        yield* grant(everyAccount);
        const profiles = yield* Profiles;
        const { revision } = yield* profiles.access(everyAccount.principal);
        const nothing = { resources: [], tools: [], unseen: [], absent: [], uninstalled: [] };
        const saving = yield* Effect.forkChild(profiles.save({ grant: everyAccount, expectedRevision: revision, edit: noEdit }, Effect.andThen(Deferred.succeed(reached, undefined), Effect.as(Deferred.await(released), nothing))));
        yield* Deferred.await(reached);
        const waiting = yield* Effect.forkChild(call(profile, "send_message", { account: "a", ...message("hi", { intentId: "i-1" }) }));
        yield* Effect.sleep(300);
        const before = site.requests().length;
        recipes.install(integration, { recipe: renamed("class", "message", "letters"), logo: fixtureLogo });
        yield* Deferred.succeed(released, undefined);
        yield* Fiber.join(saving);
        return { before, answer: yield* Fiber.join(waiting), sent: site.mutations() };
      }),
    );
    expect(observed).toEqual({ before: 0, answer: { id: "c-1-m2" }, sent: 1 });
  });

  test.each(places.flatMap(([call, tool, place]) => departures.flatMap(([change, kind, error]) => (kind === "no right" && place === "sendMessage" ? [] : [[call, change, error, tool, place, kind] as const]))))("%s that meets %s ends with %s and sends nothing more, and a repeat under the next recipe is sent once", async (_call, _change, error, tool, place, kind) => {
    const found = json(200, { account: "a", match: { id: "c-1" }, conversation: { id: "c-1", title: "Pat and Ada", messages: [] } });
    const site = fixtureSite(({ operation }) => (operation === "findConversation" || operation === "readConversation" ? found : undefined));
    const writes = tool === "send_message";
    const observed = await run(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        let armed = true;
        const holding = (at: string) =>
          Effect.suspend(() => {
            if (!armed || at !== place) return Effect.void;
            armed = false;
            return Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released));
          });
        const checked = <A, E, R>(request: SessionRequest, send: (request: SessionRequest) => Effect.Effect<A, E, R>) =>
          Effect.andThen(holding(request.operation), Effect.andThen(request.unpaused ?? Effect.void, Effect.tap(send(request), () => holding(`after ${request.operation}`))));
        const executor: Executor = { ...site.executor, read: (request) => checked(request, site.executor.read), write: (request) => checked(request, site.executor.write) };
        const { call, grant, writtenAs, recipes } = yield* composed([signedInAs("a", 1)], () => Effect.as(holding("lease"), executor), { recipes: new Map([[integration, fixtureRecipe]]) });
        yield* grant(everyAccount);
        const repeat = call(profile, tool, { account: "a", ...(writes ? message("hi", { intentId: "i-1" }) : tool === "read_conversation" ? { with: "pat" } : { id: "c-1" }) });
        const waiting = yield* Effect.forkChild(repeat);
        yield* Deferred.await(reached);
        const requests = site.requests().length;
        const next = { recipe: described("Reads one conversation, repaired."), logo: fixtureLogo };
        recipes.withdraw([fixtureRecipe]);
        if (kind === "repaired") recipes.install(integration, next);
        if (kind === "no right") yield* grant(named({}));
        yield* Deferred.succeed(released, undefined);
        const answer = yield* Fiber.join(waiting);
        const more = site.requests().length - requests;
        const attempts = yield* writtenAs;
        if (kind === "no right") yield* grant(everyAccount);
        recipes.install(integration, next);
        return { answer, more, attempts, again: [yield* repeat, yield* repeat], sent: site.mutations() };
      }),
    );
    const read = expect.objectContaining({ id: "c-1" });
    expect(observed).toEqual({
      answer: { _tag: error },
      more: 0,
      attempts: writes ? [{ state: place === "sendMessage" ? "rejected" : "not_sent", retry: "as_is" }] : [],
      again: writes ? [{ id: "c-1-m2" }, { duplicateOf: expect.any(String), outcome: "committed" }] : [read, read],
      sent: writes ? 1 : 0,
    });
  });

  test.each(places.flatMap(([call, tool, place]) => changes.map(([change, accounts, error]) => [call, change, error, tool, place, accounts] as const)))("%s that meets %s ends with %s and sends nothing more, and a repeat on the new sign-in is sent once", async (_call, _change, error, tool, place, accounts) => {
    const found = json(200, { account: "a", match: { id: "c-1" }, conversation: { id: "c-1", title: "Pat and Ada", messages: [] } });
    const site = fixtureSite(({ operation }) => (operation === "findConversation" || operation === "readConversation" ? found : undefined));
    const writes = tool === "send_message";
    const observed = await run(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        let armed = true;
        const holding = (at: string) =>
          Effect.suspend(() => {
            if (!armed || at !== place) return Effect.void;
            armed = false;
            return Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released));
          });
        const checked = <A, E, R>(request: SessionRequest, send: (request: SessionRequest) => Effect.Effect<A, E, R>) =>
          Effect.andThen(holding(request.operation), Effect.andThen(request.unpaused ?? Effect.void, Effect.tap(send(request), () => holding(`after ${request.operation}`))));
        const executor: Executor = { ...site.executor, read: (request) => checked(request, site.executor.read), write: (request) => checked(request, site.executor.write) };
        const { call, grant, source, writtenAs } = yield* composed([signedInAs("a", 1)], () => Effect.as(holding("lease"), executor));
        yield* grant(everyAccount);
        const repeat = call(profile, tool, { account: "a", ...(writes ? message("hi", { intentId: "i-1" }) : tool === "read_conversation" ? { with: "pat" } : { id: "c-1" }) });
        const waiting = yield* Effect.forkChild(repeat);
        yield* Deferred.await(reached);
        const requests = site.requests().length;
        yield* SubscriptionRef.set(source, accounts);
        yield* Deferred.succeed(released, undefined);
        const answer = yield* Fiber.join(waiting);
        const more = site.requests().length - requests;
        const attempts = yield* writtenAs;
        yield* SubscriptionRef.set(source, [renewed]);
        return { answer, more, attempts, again: [yield* repeat, yield* repeat], sent: site.mutations() };
      }),
    );
    const read = expect.objectContaining({ id: "c-1" });
    expect(observed).toEqual({
      answer: { _tag: error },
      more: 0,
      attempts: writes ? [{ state: place === "sendMessage" ? "rejected" : "not_sent", retry: "as_is" }] : [],
      again: writes ? [{ id: "c-1-m2" }, { duplicateOf: expect.any(String), outcome: "committed" }] : [read, read],
      sent: writes ? 1 : 0,
    });
  });

  test("follows who is signed in: a call is signed out while nobody is, and answered once the person is back", async () => {
    const site = fixtureSite();
    const observed = await run(
      Effect.gen(function* () {
        const { call, grant, source } = yield* composed([signedInAs("a", 1)], () => Effect.succeed(site.executor));
        yield* grant(everyAccount);
        const read = () => call(profile, "get_conversation", { account: "a", id: "c-1", fresh: true });
        const before = yield* read();
        yield* SubscriptionRef.set(source, [{ ...signedInAs("a", 1), bindings: [] }]);
        const without = yield* read();
        yield* SubscriptionRef.set(source, [signedInAs("a", 1)]);
        return { before, without, after: yield* read() };
      }),
    );
    const answered = expect.objectContaining({ id: "c-1" });
    expect(observed).toEqual({ before: answered, without: expect.objectContaining({ _tag: "SignedOut" }), after: answered });
  });

  test("gives nothing to a caller that lost its rights, before and after a new sign-in, and sends nothing", async () => {
    const site = fixtureSite();
    const observed = await run(
      Effect.gen(function* () {
        const { call, grant, source } = yield* composed([signedInAs("a", 1)], () => Effect.succeed(site.executor));
        yield* grant(everyAccount);
        const allowed = yield* call(profile, "get_conversation", { account: "a", id: "c-1" });
        yield* grant(named({}));
        const requests = site.requests().length;
        const tried = () => Effect.all([call(profile, "get_conversation", { account: "a", id: "c-2" }), call(profile, "send_message", { account: "a", ...message("hi", { intentId: "k1" }) })]);
        const kept = yield* tried();
        yield* SubscriptionRef.set(source, [signedInAs("a", 2)]);
        return { allowed, kept, renewed: yield* tried(), requests: site.requests().length - requests };
      }),
    );
    const denied: [Seen, Seen] = [{ _tag: "GrantDenied" }, { _tag: "GrantDenied" }];
    expect(observed).toEqual({ allowed: expect.objectContaining({ id: "c-1" }), kept: denied, renewed: denied, requests: 0 });
  });
});

const served = async (accounts: ReadonlyArray<Enrolled>, site: ReturnType<typeof fixtureSite>) => {
  const root = installation();
  await seeded(root);
  const source = sourceWith(accounts);
  const { lease, acquired } = scriptedLease(() => Effect.succeed(site.executor));
  const target = testEndpoint(installation());
  const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(source, lease));
  await daemon.announced;
  await grantOver(target, everyAccount, accounts.map(({ account }) => account));
  const client = await mcpAt(target, "default");
  const stop = async () => {
    client.close();
    await daemon.stop();
  };
  const claims = () => withJournal(root, "retained", (journal) => Effect.map(journal.claims, (rows) => rows.map(({ operation, state, outcome }) => [operation, state, outcome])));
  return { client, source, acquired, stop, claims };
};

describe("the platform tools over the engine's MCP front", () => {
  test("C7: a paused account keeps its tools and its records, refuses a live read with no request, and answers again after the resume", async () => {
    const site = fixtureSite();
    const engine = await served([enrolled("a")], site);
    const sent = await engine.client.called("send_message", { ...message("hi", { intentId: "i-1" }), account: "a" });
    await Effect.runPromise(SubscriptionRef.set(engine.source, [enrolled("a", true)]));
    const listed = await engine.client.listed();
    const record = await engine.client.called("ownmcp_attempt_show", { tool: "send_message", account: "a", intentId: "i-1" });
    const before = site.requests().length;
    const paused = await engine.client.called("whoami", { account: "a" });
    const whilePaused = site.requests().length - before;
    await Effect.runPromise(SubscriptionRef.set(engine.source, [enrolled("a")]));
    const resumed = await engine.client.called("whoami", { account: "a" });
    const afterResume = site.requests().length - before;
    await engine.stop();
    expect({
      sent: sent.result?.["structuredContent"],
      listed: listed.filter((name) => !name.startsWith("ownmcp_")),
      record: record.result?.["structuredContent"],
      paused: errorClassOf(paused),
      whilePaused,
      resumed: resumed.result?.["structuredContent"],
      afterResume,
      claims: await engine.claims(),
    }).toEqual({
      sent: { id: "c-1-m2" },
      listed: ["get_conversation", "list_conversation_details", "list_conversations", "list_messages", "post_message", "read_conversation", "read_receipt", "send_message", "send_transport", "whoami"],
      record: expect.objectContaining({ state: "committed" }),
      paused: "AccountPaused",
      whilePaused: 0,
      resumed: { id: "a" },
      afterResume: 1,
      claims: [
        ["sendMessage", "settled", "committed"],
        ["session", "settled", "committed"],
      ],
    });
  });

  test("an account that comes back under a new number answers with the subject of its new sign-in, for the same client in the same run", async () => {
    const engine = await served([enrolled("a")], fixtureSite());
    const signIn = (subject: string, connection: number) => Effect.runPromise(SubscriptionRef.set(engine.source, [signedInAs(subject, connection)]));
    const read = async () => {
      const reply = await engine.client.called("get_conversation", { account: "a", id: "c-1" });
      return errorClassOf(reply) ?? (reply.result?.["structuredContent"] === undefined ? "no result" : "answered");
    };
    await signIn("zoe", 1);
    const former = [await read(), await read()];
    await signIn("a", 3);
    const back = [await read(), await read()];
    await engine.stop();
    expect({ former, back }).toEqual({ former: ["SessionChanged", "SessionChanged"], back: ["answered", "answered"] });
  });

  test("a write on a signed-out account goes out once after the sign-in, when the caller repeats it with the same intent id", async () => {
    const site = fixtureSite();
    const engine = await served([{ ...enrolled("a"), bindings: [] }], site);
    const send = async () => {
      const reply = await engine.client.called("send_message", { ...message("hi", { intentId: "i-1" }), account: "a" });
      return errorClassOf(reply) ?? reply.result?.["structuredContent"];
    };
    const before = [await send(), await send()];
    await Effect.runPromise(SubscriptionRef.set(engine.source, [{ ...enrolled("a"), connection: 2 }]));
    const after = [await send(), await send()];
    await engine.stop();
    expect({ before, after, sent: site.mutations() }).toEqual({ before: ["SignedOut", "SignedOut"], after: [{ id: "c-1-m2" }, { duplicateOf: expect.any(String), outcome: "committed" }], sent: 1 });
  });

  test("a write that still runs when its account gets a new number ends before the next session begins, and its repeat gets the outcome of the first and sends nothing", async () => {
    const site = fixtureSite();
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const holding = Effect.promise(() => (reached.resolve(), released.promise));
    const engine = await served([enrolled("a")], { ...site, executor: { ...site.executor, write: (request) => Effect.tap(site.executor.write(request), () => holding) } });
    const send = () => engine.client.called("send_message", { ...message("hi", { intentId: "i-1" }), account: "a" });
    const first = send();
    await reached.promise;
    await Effect.runPromise(SubscriptionRef.set(engine.source, [{ ...enrolled("a"), connection: 2 }]));
    let answered = false;
    const repeated = send().finally(() => {
      answered = true;
    });
    await Bun.sleep(300);
    const early = answered;
    released.resolve();
    const outcomes = [(await first).result?.["structuredContent"], (await repeated).result?.["structuredContent"]];
    await engine.stop();
    expect({ early, outcomes, sent: site.requests().filter((operation) => operation === "sendMessage").length, claims: await engine.claims() }).toEqual({
      early: false,
      outcomes: [{ id: "c-1-m2" }, { duplicateOf: expect.any(String), outcome: "committed" }],
      sent: 1,
      claims: [["sendMessage", "settled", "committed"]],
    });
  });

  test("C9: the front refuses an excess input field before a claim, and a reply outside the operation's output fails in core with no structured content", async () => {
    const site = fixtureSite((request) => (request.operation === "getConversation" ? json(200, { account: "a", conversation: { id: "c-1", messages: [] } }) : undefined));
    const engine = await served([enrolled("a")], site);
    const excess = await engine.client.called("whoami", { account: "a", extra: 1 });
    const changed = await engine.client.called("get_conversation", { account: "a", id: "c-1" });
    await engine.stop();
    expect({ excess: errorClassOf(excess), changed: errorClassOf(changed), structured: changed.result?.["structuredContent"], requests: site.requests(), claims: await engine.claims() }).toEqual({
      excess: "InputInvalid",
      changed: "UpstreamChanged",
      structured: undefined,
      requests: ["getConversation"],
      claims: [["getConversation", "settled", "rejected"]],
    });
  });
});

type RecipeSource = { id: string; readonly operations: { readonly [id: string]: { origin: string; condition?: unknown; projection?: unknown; output?: unknown } }; tools: { readonly [name: string]: unknown } };

type Variant = "none" | "OriginsMixed" | "ConditionMissing" | "ReceiptRenamed";

const recipeOf = (id: string, variant: Variant, toolName: (name: string) => string = (name) => `${id}_${name}`) => {
  const source: RecipeSource = JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "recipe", "recipe.json"), "utf8"));
  source.id = id;
  const sendMessage = source.operations["sendMessage"];
  if (sendMessage !== undefined && variant === "OriginsMixed") sendMessage.origin = "http://127.0.0.1:8788";
  if (sendMessage !== undefined && variant === "ConditionMissing") delete sendMessage.condition;
  if (sendMessage !== undefined && variant === "ReceiptRenamed") {
    sendMessage.projection = { message: "#/messageId" };
    sendMessage.output = { schema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] } };
  }
  source.tools = Object.fromEntries(Object.entries(source.tools).map(([name, tool]) => [toolName(name), tool]));
  return Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(source))));
};

const mixedAccount = (account: string, paused = false): Enrolled => ({ ...enrolled(account, paused), integration: "mixed" });

const mixedGrant: Grant = { ...everyAccount, entries: [{ kind: "account", account: "a", integration, level: "readWrite", exceptions: [] }, { kind: "account", account: "b", integration: "mixed", level: "readWrite", exceptions: [] }] };

const servedMixed = async (mixed: CompiledRecipe, accounts: ReadonlyArray<Enrolled> = [enrolled("a"), mixedAccount("b")], answered: (operation: string) => Effect.Effect<void> = () => Effect.void) => {
  const site = fixtureSite();
  const executor: Executor = {
    ...site.executor,
    read: (request) => Effect.tap(site.executor.read(request), () => answered(request.operation)),
    write: (request) => Effect.tap(site.executor.write(request), () => answered(request.operation)),
  };
  const root = installation();
  await seeded(root);
  const recipes = new Map([[integration, fixtureRecipe], ["mixed", mixed]]);
  const source = sourceWith(accounts);
  const { lease } = scriptedLease(() => Effect.succeed(executor));
  const target = testEndpoint(installation());
  const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(source, lease, recipes));
  await daemon.announced;
  await grantOver(target, mixedGrant);
  const client = await mcpAt(target, "default");
  const replace = (next: CompiledRecipe, paused: boolean) => {
    recipes.set("mixed", next);
    return Effect.runPromise(SubscriptionRef.set(source, [enrolled("a"), mixedAccount("b", paused)]));
  };
  const replaceUnannounced = (next: CompiledRecipe) => void recipes.set("mixed", next);
  const listedOnce = async (name: string) => {
    for (const deadline = Date.now() + 5_000; Date.now() < deadline; await Bun.sleep(10)) if ((await client.listed()).includes(name)) return;
    throw new Error(`MCP does not list ${name}.`);
  };
  const listedResult = async (field: string) => {
    const listed = async () => JSON.stringify((await client.tools()).find(({ name }) => name === "mixed_send_message")?.["outputSchema"] ?? null);
    for (const deadline = Date.now() + 5_000; !(await listed()).includes(`"${field}"`); await Bun.sleep(10)) if (Date.now() > deadline) throw new Error(`MCP does not list a result with ${field}.`);
  };
  const stop = async () => {
    client.close();
    await daemon.stop();
  };
  const warnings = () => daemon.logs.filter((line) => /Its tools stay off|stays off, because/u.test(line));
  const enrol = (held: ReadonlyArray<Enrolled>) => Effect.runPromise(SubscriptionRef.set(source, held));
  const claims = () => withJournal(root, "retained", (journal) => Effect.map(journal.claims, (held) => held.length));
  return { site, target, client, replace, replaceUnannounced, logs: daemon.logs, enrol, claims, listedOnce, listedResult, stop, warnings };
};

describe("an installed recipe that does not compile", () => {
  test("leaves out only its integration: the daemon starts, logs the integration with the reason and serves the other integration", async () => {
    const engine = await servedMixed(recipeOf("mixed", "OriginsMixed"));
    const listed = await engine.client.listed();
    const whoami = await engine.client.called("whoami", { account: "a" });
    await engine.stop();
    expect({ mixed: listed.filter((name) => name.startsWith("mixed_")), whoami: listed.includes("whoami"), answer: whoami.result?.["structuredContent"], logged: engine.warnings() }).toEqual({
      mixed: [],
      whoami: true,
      answer: { id: "a" },
      logged: ["The recipe of mixed does not compile: OriginsMixed. Its tools stay off."],
    });
  });

  test("refuses an account of that integration on a shared tool name with GrantDenied and sends nothing, and the account answers after a repair", async () => {
    const shared = (name: string) => (name === "whoami" ? name : `mixed_${name}`);
    const engine = await servedMixed(recipeOf("mixed", "OriginsMixed", shared));
    const mcp = await engine.client.called("whoami", { account: "b" });
    const cli = await actionOver(engine.target, "tool call", { tool: "whoami", account: "b", input: {} });
    const sent = engine.site.requests().length;
    await engine.replace(recipeOf("mixed", "none"), false);
    await engine.listedOnce("mixed_get_conversation");
    const repaired = await engine.client.called("mixed_get_conversation", { account: "b", id: "c-1" });
    await engine.stop();
    expect({ mcp: errorClassOf(mcp), cli: Result.isFailure(cli) ? cli.failure : cli.success, sent, repaired: repaired.result?.["structuredContent"] }).toEqual({
      mcp: "GrantDenied",
      cli: { _tag: "GrantDenied" },
      sent: 0,
      repaired: expect.objectContaining({ id: "c-1" }),
    });
  });

  test("logs a new line for each new reason after a repair and one line while the same failure runs on", async () => {
    const engine = await servedMixed(recipeOf("mixed", "OriginsMixed"));
    await engine.replace(recipeOf("mixed", "OriginsMixed"), true);
    await engine.replace(recipeOf("mixed", "none"), false);
    await engine.listedOnce("mixed_whoami");
    await engine.replace(recipeOf("mixed", "ConditionMissing"), true);
    await engine.replace(recipeOf("mixed", "ConditionMissing"), false);
    await engine.replace(recipeOf("late", "none"), true);
    await engine.listedOnce("late_whoami");
    await engine.stop();
    expect(engine.warnings()).toEqual(["The recipe of mixed does not compile: OriginsMixed. Its tools stay off.", "The recipe of mixed does not compile: ConditionMissing. Its tools stay off."]);
  });
});

describe("a recipe with a tool name that another integration holds", () => {
  const taking = recipeOf("mixed", "none", (name) => (name === "get_conversation" ? "send_message" : `mixed_${name}`));

  const owned = (engine: Awaited<ReturnType<typeof servedMixed>>, account: string, input: Schema.JsonObject, intentId?: string) =>
    actionOver(engine.target, "tool call", { tool: "send_message", account, input, ...(intentId === undefined ? {} : { intentId }) }).then((result) => (Result.isFailure(result) ? result.failure : "answered"));

  test("loses this one tool: a call of it on its account gives GrantDenied with no request and no attempt, its other tools answer, and the first integration sends on", async () => {
    const engine = await servedMixed(taking);
    const listed = await engine.client.listed();
    const refused = [errorClassOf(await engine.client.called("send_message", { account: "b", ...message("hi", { intentId: "k1" }) })), await owned(engine, "b", message("hi"), "k2"), ];
    const before = engine.site.requests().length;
    const other = await engine.client.called("mixed_whoami", { account: "b" });
    const sent = await engine.client.called("send_message", { account: "a", ...message("hi", { intentId: "k3" }) });
    await engine.stop();
    expect({ others: listed.includes("mixed_whoami"), refused, before, other: errorClassOf(other) ?? "answered", sent: sent.result?.["structuredContent"], mutations: engine.site.mutations(), claims: await engine.claims(), warnings: engine.warnings() }).toEqual({
      others: true,
      refused: ["GrantDenied", { _tag: "GrantDenied" }],
      before: 0,
      other: "answered",
      sent: { id: "c-1-m2" },
      mutations: 1,
      claims: 2,
      warnings: ["The tool send_message of mixed stays off, because site has a tool with this name."],
    });
  });

  test("keeps the name when its account was enrolled first, and a write of the other integration never reaches the site", async () => {
    const engine = await servedMixed(taking, [mixedAccount("b"), enrolled("a")]);
    const refused = [errorClassOf(await engine.client.called("send_message", { account: "a", id: "c-1" })), await owned(engine, "a", { id: "c-1" })];
    const before = engine.site.requests().length;
    const read = await engine.client.called("send_message", { account: "b", id: "c-1" });
    const listed = await engine.client.listed();
    await engine.stop();
    expect({ refused, before, read: read.result?.["structuredContent"], whoami: listed.includes("whoami"), mutations: engine.site.mutations(), warnings: engine.warnings() }).toEqual({
      refused: ["GrantDenied", { _tag: "GrantDenied" }],
      before: 0,
      read: expect.objectContaining({ id: "c-1" }),
      whoami: true,
      mutations: 0,
      warnings: ["The tool send_message of site stays off, because mixed has a tool with this name."],
    });
  });

  test("loses this tool in the list of an open and of a new client when a new recipe takes the name in the running engine, and keeps the outcome of an earlier write", async () => {
    const engine = await servedMixed(recipeOf("mixed", "none"));
    const mixedIn = (listed: ReadonlyArray<string>) => listed.filter((name) => name.startsWith("mixed_"));
    const before = mixedIn(await engine.client.listed()).length;
    const written = await actionOver(engine.target, "tool call", { tool: "mixed_send_message", account: "b", input: message("hi"), intentId: "k0" });
    const sent = engine.site.requests().length;
    await engine.replace(taking, false);
    for (const deadline = Date.now() + 5_000; Date.now() < deadline && mixedIn(await engine.client.listed()).includes("mixed_get_conversation"); ) await Bun.sleep(10);
    const late = await mcpAt(engine.target, "default");
    const after = [mixedIn(await engine.client.listed()), mixedIn(await late.listed())].map((names) => [names.includes("mixed_get_conversation"), names.includes("mixed_whoami")]);
    const refused = await owned(engine, "b", message("hi"), "k1");
    const earlier = await actionOver(engine.target, "attempt show", { tool: "mixed_send_message", account: "b", intentId: "k0" });
    late.close();
    await engine.stop();
    expect({ before: before > 0, written: Result.isSuccess(written), after, refused, earlier: Result.getOrThrow(earlier), requests: engine.site.requests().length - sent }).toEqual({
      before: true,
      written: true,
      after: [[false, true], [false, true]],
      refused: { _tag: "GrantDenied" },
      earlier: expect.objectContaining({ state: "committed" }),
      requests: 0,
    });
  });

  test("tells an open client once when an integration loses its last account, once when the account returns, and once when its recipe is replaced", async () => {
    const engine = await servedMixed(recipeOf("mixed", "none"));
    const held = async () => (await engine.client.listed()).filter((name) => name.startsWith("mixed_")).length;
    engine.client.listen();
    const all = await held();
    const noticesOf = async (change: () => Promise<void>, count: number) => {
      const quiet = engine.client.changes();
      await change();
      for (const deadline = Date.now() + 5_000; Date.now() < deadline && ((await held()) !== count || engine.client.changes() === quiet); ) await Bun.sleep(10);
      await Bun.sleep(300);
      return { tools: await held(), notices: engine.client.changes() - quiet };
    };
    const lost = await noticesOf(() => engine.enrol([enrolled("a")]), 0);
    const returned = await noticesOf(() => engine.enrol([enrolled("a"), mixedAccount("b")]), all);
    const replaced = await noticesOf(() => engine.replace(recipeOf("mixed", "ReceiptRenamed"), false), all);
    await engine.stop();
    expect({ several: all > 1, lost, returned, replaced }).toEqual({ several: true, lost: { tools: 0, notices: 1 }, returned: { tools: all, notices: 1 }, replaced: { tools: all, notices: 1 } });
  });

  test("does not take the name over in the running engine when the first integration loses its account", async () => {
    const engine = await servedMixed(taking);
    await engine.enrol([mixedAccount("b")]);
    const alone = [await owned(engine, "b", { id: "c-1" }), await owned(engine, "b", message("hi"), "k1")];
    const before = engine.site.requests().length;
    await engine.enrol([mixedAccount("b"), enrolled("a")]);
    const back = [await owned(engine, "b", message("hi"), "k2"), await owned(engine, "a", message("hi"), "k3")];
    await engine.stop();
    expect({ alone, before, back, mutations: engine.site.mutations() }).toEqual({ alone: [{ _tag: "GrantDenied" }, { _tag: "GrantDenied" }], before: 0, back: [{ _tag: "GrantDenied" }, "answered"], mutations: 1 });
  });

  test("is no obstacle between two accounts of one integration", async () => {
    const engine = await servedMixed(recipeOf("mixed", "none"), [enrolled("a"), enrolled("b")]);
    const sent = [await owned(engine, "a", message("hi"), "k1"), await owned(engine, "b", message("hi"), "k2")];
    await engine.stop();
    expect({ sent, mutations: engine.site.mutations(), warnings: engine.warnings() }).toEqual({ sent: ["answered", "answered"], mutations: 2, warnings: [] });
  });
});

test("a write whose result does not fit the listed schema reaches the site once, and its answer names the attempt that attempt show finds", async () => {
  const engine = await servedMixed(recipeOf("mixed", "none"));
  await engine.client.listed();
  engine.replaceUnannounced(recipeOf("mixed", "ReceiptRenamed"));
  const sent = await engine.client.called("mixed_send_message", { account: "b", ...message("hi") });
  const attempt = sent.result?.["_meta"];
  const { attemptId } = Schema.decodeUnknownSync(Schema.Struct({ "ownmcp/attempt": Schema.Struct({ attemptId: Schema.String }) }))(attempt)["ownmcp/attempt"];
  const shown = await engine.client.called("ownmcp_attempt_show", { attemptId });
  await engine.stop();
  expect({
    sent: errorClassOf(sent),
    named: JSON.stringify(sent.result?.["content"]).includes(attemptId),
    shown: shown.result?.["structuredContent"],
    mutations: engine.site.mutations(),
    logged: engine.logs.filter((line) => line.includes("The tool mixed_send_message returned a value outside its output schema")).length,
  }).toEqual({ sent: "OutcomeUnknown", named: true, shown: expect.objectContaining({ state: "committed", value: { message: "c-1-m2" } }), mutations: 1, logged: 1 });
});

describe("a recipe that is replaced while a write runs", () => {
  const sending = async (heldOperation: string) => {
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let answers = 0;
    const answered = (operation: string) =>
      Effect.suspend(() => {
        if (operation !== heldOperation) return Effect.void;
        answers += 1;
        if (answers > 1) return Effect.void;
        reached.resolve();
        return Effect.promise(() => released.promise);
      });
    const engine = await servedMixed(recipeOf("mixed", "none"), undefined, answered);
    const send = async (intentId: string, text: string) => (await engine.client.called("mixed_send_message", { account: "b", ...message(text, { intentId }) })).result?.["structuredContent"];
    const replaced = async (variant: Variant, field: string) => {
      await engine.replace(recipeOf("mixed", variant), false);
      await engine.listedResult(field);
    };
    const first = send("k1", "first");
    await reached.promise;
    return { engine, send, replaced, first, release: () => released.resolve() };
  };

  test("the write ends on the recipe it started with, and a new call runs the new recipe meanwhile", async () => {
    const { engine, send, replaced, first, release } = await sending("sendMessage");
    await replaced("ReceiptRenamed", "message");
    const meanwhile = await send("k2", "second");
    release();
    const ended = await first;
    await engine.stop();
    expect({ meanwhile, ended, mutations: engine.site.mutations() }).toEqual({ meanwhile: { message: "c-1-m3" }, ended: { id: "c-1-m2" }, mutations: 2 });
  });

  test("a repeat of its intent id under the new recipe sends nothing and gets the outcome of the first", async () => {
    const { engine, send, replaced, first, release } = await sending("composeToken");
    await replaced("ReceiptRenamed", "message");
    const repeat = send("k1", "first");
    const other = await send("k2", "second");
    release();
    const ended = await first;
    const repeated = await repeat;
    await engine.stop();
    expect({ other, ended, repeated, mutations: engine.site.mutations() }).toEqual({ other: { message: "c-1-m2" }, ended: { id: "c-1-m3" }, repeated: { duplicateOf: expect.any(String), outcome: "committed" }, mutations: 2 });
  });

  test("a second replacement leaves the first write running, and each call runs the recipe of its start", async () => {
    const { engine, send, replaced, first, release } = await sending("sendMessage");
    let running = true;
    void first.then(() => (running = false));
    await replaced("ReceiptRenamed", "message");
    const second = await send("k2", "second");
    await replaced("none", "id");
    const third = await send("k3", "third");
    const stillRunning = running;
    release();
    const ended = await first;
    await engine.stop();
    expect({ second, third, stillRunning, ended, mutations: engine.site.mutations() }).toEqual({ second: { message: "c-1-m3" }, third: { id: "c-1-m4" }, stillRunning: true, ended: { id: "c-1-m2" }, mutations: 3 });
  });

  test("a new sign-in together with a new recipe waits for the write, which ends on the old recipe, and the next call runs the new one", async () => {
    const { engine, send, first, release } = await sending("sendMessage");
    engine.replaceUnannounced(recipeOf("mixed", "ReceiptRenamed"));
    await engine.enrol([enrolled("a"), { ...mixedAccount("b"), connection: 2 }]);
    await engine.listedResult("message");
    let answered = false;
    const next = send("k2", "second").finally(() => {
      answered = true;
    });
    await Bun.sleep(300);
    const early = answered;
    release();
    const ended = await first;
    const renewed = await next;
    await engine.stop();
    expect({ early, ended, renewed, mutations: engine.site.mutations() }).toEqual({ early: false, ended: { id: "c-1-m2" }, renewed: { message: "c-1-m3" }, mutations: 2 });
  });
});
