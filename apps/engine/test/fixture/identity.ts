import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type CompiledRecipe, validateRecipe } from "@ownmcp/format/document";
import { Context, Duration, Effect, Exit, Fiber, Layer, Logger, Option, Result, Schema, Scope, SubscriptionRef } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import type { AccountId, Operation } from "../../../../fixtures/site/state.ts";
import { holdersOf, processTable } from "../../../../packages/browser/processes.ts";
import { accountLayout, type ProcessTable } from "../../../../packages/browser/profile.ts";
import { longRunning } from "../../../../packages/browser/test/support.ts";
import type { Enrolled } from "../../src/accounts.ts";
import { Accounts } from "../../src/admission.ts";
import { Candidates } from "../../src/candidates.ts";
import { listAccounts } from "../../src/catalog-actions.ts";
import { AccountLease, PlatformDispatcher, type SignInReport } from "../../src/dispatch.ts";
import { installationIn } from "../../src/clients/installation.ts";
import { platformOf } from "../../src/engine.ts";
import type { SignIn } from "../../src/lease.ts";
import { DeviceStores } from "../../src/platform.ts";
import { actingAs, owner, Principal } from "../../src/profiles.ts";
import { chromeEnrolment, enrolled, fixtureRecipe, fixtureRecipes, integration, platformAt, sourceWith, type Watched, watching } from "../platform-engine.ts";

const Attached = Schema.Struct({ sessionId: Schema.String });

const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });

const evaluateIn = async ({ generation: { chrome }, page }: { readonly generation: Watched; readonly page: string }, expression: string) => {
  const { sessionId } = Schema.decodeUnknownSync(Attached)(await Effect.runPromise(chrome.call("Target.attachToTarget", { targetId: page, flatten: true })));
  return Schema.decodeUnknownSync(Evaluated)(await Effect.runPromise(chrome.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId))).result.value;
};

const settles = async (holds: () => Promise<boolean>, what: string) => {
  const deadline = Date.now() + 15_000;
  while (!(await holds().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within 15 s.`);
    await Bun.sleep(50);
  }
};

const signedInAs = (account: AccountId) => `fetch("/session", { method: "POST", body: JSON.stringify({ account: "${account}" }) }).then(({ status }) => status)`;

const signInHook =
  (account: AccountId): SignIn =>
  (tab) =>
    Effect.asVoid(tab.evaluate(signedInAs(account)));

const tagged = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.match(effect, { onSuccess: (value) => ({ value }), onFailure: ({ _tag }) => ({ error: _tag }) }));

type Options = { readonly accounts?: ReadonlyArray<Enrolled>; readonly signIn?: SignIn; readonly recipes?: ReadonlyMap<string, CompiledRecipe>; readonly table?: ProcessTable; readonly stores?: boolean };

const engineAt = (root: string, { accounts = [], signIn = () => Effect.void, recipes = fixtureRecipes, table, stores = true }: Options) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const watch = watching();
    const source = sourceWith(accounts);
    const context = yield* Layer.build(platformOf(platformAt(root).place, installationIn(root), chromeEnrolment(root, source, watch.instrument, recipes, signIn, table).enrolment));
    const lease = Context.get(context, AccountLease);
    const candidates = Context.get(context, Candidates);
    const openStores = Effect.orDie(Context.get(context, DeviceStores).ensure);
    if (stores) yield* openStores;

    const holdersIn = async (account: string) => holdersOf(process.platform, await Effect.runPromise(processTable()), accountLayout(root, account).profile).holders;

    const window = async (account: string) => {
      const scope = Scope.makeUnsafe();
      const { value: opened, error: refused } = { value: undefined, error: undefined, ...(await tagged(Scope.provide(lease.window(account, site.origin), scope))) };
      const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
      const generation = watch.watched().at(-1);
      const page = generation?.made.at(-1);
      if (opened === undefined || generation === undefined || page === undefined) return { refused, close, at: undefined, endedWithin: async () => "refused" };
      const at = { generation, page };
      await settles(async () => (await evaluateIn(at, "location.origin")) === site.origin, "The page of the sign-in window");
      return { refused, close, at, endedWithin: async (time: Duration.Duration) => Option.getOrElse(await Effect.runPromise(Effect.timeoutOption(opened.ended, time)), () => "open") };
    };

    const signInThrough = async (account: string, person: AccountId) => {
      const { at, refused, close, endedWithin } = await window(account);
      if (at === undefined) throw new Error(`The window of ${account} did not open: ${refused}.`);
      const status = await evaluateIn(at, signedInAs(person));
      let why = "open";
      for (let attempt = 0; attempt < 6 && why === "open"; attempt++) {
        await closeByPerson(at.generation, at.page);
        why = await endedWithin(Duration.seconds(5));
      }
      await close();
      return [status, why];
    };

    return {
      root,
      site,
      watch,
      window,
      signInThrough,
      holdersIn,
      starts: () => watch.watched().length,
      openStores: () => Effect.runPromise(openStores),
      enrol: (account: Enrolled) => Effect.runPromise(SubscriptionRef.set(source, [account])),
      hold: async (account: string, named = integration) => {
        const scope = Scope.makeUnsafe();
        await Effect.runPromise(Scope.provide(candidates.hold({ account, integration: named, bindings: [], folder: account }), scope));
        return () => Effect.runPromise(Scope.close(scope, Exit.void));
      },
      identify: async (account: string): Promise<{ readonly [origin: string]: SignInReport | string }> => {
        const answer = await tagged(lease.identify(account));
        return "value" in answer ? Object.fromEntries(answer.value) : answer;
      },
      cancelIdentify: async (account: string) => {
        const earlier = watch.watched().length;
        const caller = Effect.runFork(Effect.exit(lease.identify(account)));
        await settles(async () => watch.watched().length > earlier, "The start of the Chrome that identify asks");
        await Effect.runPromise(Fiber.interrupt(caller));
      },
      forget: async (account: string) => {
        const answer = await tagged(lease.forget(account));
        return "error" in answer ? answer.error : "forgotten";
      },
      acquire: async (account: string) => {
        const answer = await tagged(Effect.scoped(lease.leaseOf(account).acquire(site.origin)));
        return "error" in answer ? answer.error : "acquired";
      },
      call: async (tool: string, account: string, input: Schema.JsonObject = {}, caller = actingAs("default")) => {
        const answer = await tagged(Context.get(context, PlatformDispatcher).call({ tool, account, input, controls: {} }, caller));
        return "value" in answer ? answer.value.value : answer;
      },
      seen: () => Effect.runPromise(Effect.all({ listed: Effect.map(Effect.provideContext(listAccounts, Context.add(context, Principal, owner)), ({ accounts }) => accounts), current: Context.get(context, Accounts).current })),
    };
  });

type Engine = Effect.Success<ReturnType<typeof engineAt>>;

const composed = <A>(options: Options, use: (engine: Engine) => Promise<A>) =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-identity-"))),
      (directory) => Effect.sync(() => rmSync(directory, { recursive: true, force: true })),
    );
    const engine = yield* engineAt(root, options);
    return yield* Effect.promise(() => use(engine));
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([]))), Effect.runPromise);

const closeByPerson = async ({ chrome, pid }: Watched, targetId: string) => {
  if (process.platform === "darwin") return void (await Effect.runPromise(chrome.call("Target.closeTarget", { targetId })));
  const { closeWindowsOf } = await (process.platform === "win32" ? import("../../../../packages/browser/test/user-windows-win32.ts") : import("../../../../packages/browser/test/user-windows-linux.ts"));
  closeWindowsOf(pid);
};

const origins = [...fixtureRecipe.origins.keys()];

const atEach = (report: SignInReport) => Object.fromEntries(origins.map((origin) => [origin, report]));

const subject = (person: string) => atEach({ _tag: "Subject", subject: person });

const enrolledAs = (account: string, person: string): Enrolled => ({ account, integration, connection: 1, paused: false, bindings: origins.map((origin) => ({ origin, subject: person })), folder: account });

const recipeText = readFileSync(path.join(import.meta.dir, "..", "..", "..", "..", "fixtures", "site", "recipe", "recipe.json"), "utf8");

const probedAt = (probe: string) =>
  Result.getOrThrow(
    validateRecipe(
      new TextEncoder().encode(
        recipeText.replace('"path": "/session"', `"path": "${probe}"`).replace('"errors": [', '"checkpoint": [{ "location": "/checkpoint/" }], "errors": [{ "status": 403, "error": "RequestDenied" }, '),
      ),
    ),
  );

const gated = () => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holds = false;
  const table: ProcessTable = Effect.andThen(
    Effect.promise(async () => {
      if (!holds) return;
      holds = false;
      reached.resolve();
      await release.promise;
    }),
    processTable(),
  );
  return { table, holdNext: () => void (holds = true), reached: reached.promise, release: release.resolve };
};

describe("who is signed in to an account", () => {
  test("a held account on an empty device takes a sign-in in its window, identify names the person after they close it, and no list, inventory or call shows the account", async () => {
    const seen = await composed({}, async ({ hold, window, signInThrough, identify, acquire, call, seen, starts, holdersIn }) => {
      const release = await hold("new");
      const shown = async () => ({ ...(await seen()), calls: [await call("whoami", "new"), await call("whoami", "new", {}, owner)] });
      const { close } = await window("new");
      const during = await shown();
      await close();
      const signedIn = await signInThrough("new", "a");
      const identified = await Promise.all([identify("new"), identify("new")]);
      const left = (await holdersIn("new")).length;
      const before = starts();
      const acquired = [await acquire("new"), starts() - before];
      const after = await shown();
      await release();
      return { during, signedIn, identified, left, acquired, after, released: await identify("new") };
    });
    const hidden = { listed: [], current: [], calls: [{ error: "GrantDenied" }, { error: "GrantDenied" }] };
    expect(seen).toEqual({ during: hidden, signedIn: [200, "personClosed"], identified: [subject("a"), subject("a")], left: 0, acquired: ["SessionUnavailable", 0], after: hidden, released: { error: "SessionUnavailable" } });
  }, 120_000);

  test("the first call of an account that got the identified subject answers from a new Chrome", async () => {
    const seen = await composed({}, async ({ hold, signInThrough, identify, enrol, call, watch }) => {
      const release = await hold("new");
      await signInThrough("new", "a");
      const identified = await identify("new");
      const asked = watch.watched();
      await enrol(enrolledAs("new", "a"));
      await release();
      const answer = await call("whoami", "new");
      const pid = watch.watched().at(-1)?.pid;
      return { identified, answer, starts: watch.watched().length - asked.length, fresh: asked.every((earlier) => earlier.pid !== pid) };
    });
    expect(seen).toEqual({ identified: subject("a"), answer: { id: "a" }, starts: 1, fresh: true });
  }, 120_000);

  test("an identify whose caller goes away while Chrome starts leaves the account its first call", async () => {
    const seen = await composed({}, async ({ hold, signInThrough, identify, cancelIdentify, enrol, call, starts }) => {
      const release = await hold("new");
      await signInThrough("new", "a");
      const withWindow = starts();
      await identify("new");
      const readsInTheChromeOfTheWindow = starts() === withWindow;
      await cancelIdentify("new");
      await enrol(enrolledAs("new", "a"));
      await release();
      let answer: unknown;
      await settles(async () => Reflect.get(Object((answer = await call("whoami", "new"))), "id") === "a", "The first answer of the account").catch(() => undefined);
      return { readsInTheChromeOfTheWindow, answer };
    });
    expect(seen).toEqual({ readsInTheChromeOfTheWindow: process.platform === "darwin", answer: { id: "a" } });
  }, 120_000);

  const states: Readonly<Record<string, { readonly probe: string; readonly operation: Operation; readonly report: string }>> = {
    signedOut: { probe: "/session", operation: "session", report: "SignedOut" },
    checkpoint: { probe: "/probe/checkpoint", operation: "probe", report: "Checkpoint" },
    unknownRedirect: { probe: "/probe/login", operation: "probe", report: "Changed" },
    noSubject: { probe: "/open/status", operation: "status", report: "NoSubject" },
    denied: { probe: "/open/consent", operation: "status", report: "Denied" },
    limited: { probe: "/api/limited/seconds", operation: "limited", report: "Throttled" },
  };

  test("a site that answers signed out, with a security check, an unknown redirect, no subject, a refusal and 429 gets one probe each, and each answer has its own report", async () => {
    const recipes = new Map(Object.entries(states).map(([name, { probe }]) => [name, probedAt(probe)] as const));
    const seen = await composed({ recipes }, async ({ hold, identify, site }) => {
      const reports: Record<string, unknown> = {};
      for (const [name, { operation }] of Object.entries(states)) {
        const sent = () => Effect.runPromise(Effect.all([site.requestsAt("origin", operation), site.requestsAt("transport", "session")]));
        await hold(name, name);
        const before = await sent();
        const { [site.origin]: at, [site.transportOrigin]: beside } = await identify(name);
        const after = await sent();
        reports[name] = { at, beside, probes: after.map((count, index) => count - (before[index] ?? 0)) };
      }
      return { reports, now: Date.now() };
    });
    const throttled = { _tag: "Throttled", until: expect.any(Number) };
    expect(seen.reports).toEqual(Object.fromEntries(Object.entries(states).map(([name, { report }]) => [name, { at: report === "Throttled" ? throttled : { _tag: report }, beside: { _tag: "SignedOut" }, probes: [1, 1] }])));
    const until = Reflect.get(Object(Reflect.get(Object(seen.reports["limited"]), "at")), "until") - seen.now;
    expect(until > 100_000 && until <= 120_000).toBe(true);
  }, 120_000);

  test("identify names the other person who is signed in on the enrolled a, and a call of a still ends with SessionChanged and no request of its own", async () => {
    const seen = await composed({ accounts: [enrolled("a")], signIn: signInHook("b") }, async ({ identify, call, site }) => {
      const identified = [await identify("a"), await identify("a")];
      const answer = await call("get_conversation", "a", { id: "c-1" });
      return { identified, answer, requests: (await Effect.runPromise(site.count("conversation"))).requests };
    });
    expect(seen).toEqual({ identified: [subject("b"), subject("b")], answer: { error: "SessionChanged" }, requests: 0 });
  }, 120_000);

  test("window, identify and acquire create nothing for a before the engine has its fence store, and start Chrome after it", async () => {
    const seen = await composed({ accounts: [enrolled("a")], stores: false }, async ({ root, window, identify, acquire, openStores }) => {
      const { refused, close } = await window("a");
      await close();
      const closed = { window: refused, identify: await identify("a"), acquire: await acquire("a"), folder: existsSync(path.join(root, "browser")) };
      await openStores();
      return { closed, open: await acquire("a") };
    });
    expect(seen).toEqual({ closed: { window: "SessionUnavailable", identify: { error: "SessionUnavailable" }, acquire: "SessionUnavailable", folder: false }, open: "acquired" });
  }, 120_000);
});

describe("forgetting an account", () => {
  test("ends the Chrome of a and removes its folder, and the next window of a opens signed out", async () => {
    const seen = await composed({ accounts: [enrolled("a")] }, async ({ root, signInThrough, identify, forget, window, holdersIn, watch }) => {
      await signInThrough("a", "a");
      const before = await identify("a");
      const running = (await holdersIn("a")).length > 0;
      const outcome = await forget("a");
      const after = { folder: existsSync(accountLayout(root, "a").root), holders: (await holdersIn("a")).length, stopped: watch.watched().every(({ stopped }) => stopped) };
      const { at, close } = await window("a");
      const status = at === undefined ? "refused" : await evaluateIn(at, `fetch("/session").then(({ status }) => status)`);
      await close();
      return { before, running, outcome, after, status };
    });
    expect(seen).toEqual({ before: subject("a"), running: true, outcome: "forgotten", after: { folder: false, holders: 0, stopped: true }, status: 401 });
  }, 120_000);

  test("waits until a running send of a has its answer, then removes the folder", async () => {
    const seen = await composed({ accounts: [enrolled("a")], signIn: signInHook("a") }, async ({ root, site, call, forget }) => {
      const hold = await Effect.runPromise(site.hold("send", "before"));
      const sending = call("send_message", "a", { conversation: "c-1", text: "Hello" }, owner);
      await Effect.runPromise(hold.reached);
      let done = false;
      const forgetting = forget("a").finally(() => {
        done = true;
      });
      await Bun.sleep(2_000);
      const early = done;
      await Effect.runPromise(hold.release);
      const error: unknown = Reflect.get(Object(await sending), "error");
      return { early, error, outcome: await forgetting, folder: existsSync(accountLayout(root, "a").root) };
    });
    expect(seen).toEqual({ early: false, error: undefined, outcome: "forgotten", folder: false });
  }, 120_000);

  test("fails with FolderKept while the window of a is open and while another process holds its profile, and the sign-in is still there", async () => {
    const seen = await composed({ accounts: [enrolled("a")] }, async ({ root, window, identify, forget, holdersIn }) => {
      const { at, close } = await window("a");
      if (at === undefined) throw new Error("The window of a did not open.");
      await evaluateIn(at, signedInAs("a"));
      const open = await forget("a");
      const inWindow = await evaluateIn(at, `fetch("/session").then(({ status }) => status)`).catch(() => "no window");
      await close();
      const holder = longRunning([`--user-data-dir=${accountLayout(root, "a").profile}`]);
      try {
        await settles(async () => (await holdersIn("a")).some(({ pid }) => pid === holder.pid), "The process that holds the profile");
        const held = await forget("a");
        holder.kill("SIGKILL");
        await holder.exited;
        return { open, inWindow, held, identified: await identify("a") };
      } finally {
        holder.kill("SIGKILL");
      }
    });
    expect(seen).toEqual({ open: "FolderKept", inWindow: 200, held: "FolderKept", identified: subject("a") });
  }, 120_000);

  test("a call and a window of a during the removal of its folder end with SessionUnavailable and start no Chrome, and the call after it starts one", async () => {
    const { table, holdNext, reached, release } = gated();
    const seen = await composed({ accounts: [enrolled("a")], table }, async ({ root, acquire, forget, window, starts }) => {
      const before = await acquire("a");
      holdNext();
      const forgetting = forget("a");
      await reached;
      const during = Promise.all([acquire("a"), window("a").then(async ({ refused, close }) => close().then(() => refused))]);
      const answered = await Promise.race([during, Bun.sleep(20_000).then(() => "waits")]);
      const started = starts();
      release();
      const outcome = await forgetting;
      const folder = existsSync(accountLayout(root, "a").root);
      await during;
      return { before, answered, started, outcome, folder, next: await acquire("a"), starts: starts() };
    });
    expect(seen).toEqual({ before: "acquired", answered: ["SessionUnavailable", "SessionUnavailable"], started: 1, outcome: "forgotten", folder: false, next: "acquired", starts: 2 });
  }, 120_000);
});
