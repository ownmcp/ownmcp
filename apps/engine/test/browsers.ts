import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { firstConnection } from "@ownmcp.dev/core/account";
import { Admitted } from "@ownmcp.dev/core/journal";
import { FixtureSite, fixedPorts, layerWith } from "../../../fixtures/site/site.ts";
import { Cause, Clock, Context, DateTime, Deferred, Duration, Effect, Exit, Fiber, Layer, Logger, Option, Schedule, Schema, Scope, SubscriptionRef } from "effect";
import { holdersOf, processTable } from "../../../packages/browser/processes.ts";
import { NoAnswer, Refused } from "../../../packages/browser/errors.ts";
import { locate } from "../../../packages/browser/locator.ts";
import { accountLayout, type ProcessTable } from "../../../packages/browser/profile.ts";
import type { Generation } from "../../../packages/browser/supervisor.ts";
import { processesOf, resume, suspend } from "../../../packages/browser/test/hold.ts";
import { frontWindow, leavesScreen, onScreen } from "../../../packages/browser/test/on-screen.ts";
import { whole } from "../../../packages/browser/test/page-support.ts";
import { removeOnceReleased } from "../../../packages/browser/test/removal.ts";
import { longRunning, withEnvironment } from "../../../packages/browser/test/support.ts";
import { AccountRegistry, type Enrolled, unreadRegistry } from "../src/accounts.ts";
import { type PageVisit, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { AccountLease, noPause, SignInPaused } from "../src/dispatch.ts";
import { type Endpoint } from "../src/endpoint.ts";
import { EngineFenced } from "../src/errors.ts";
import { besideTab, type Instrument, type SignIn } from "../src/lease.ts";
import {
  callAction,
  chromeEnrolment,
  documentsIn,
  drawn,
  enrolled,
  enrolledOpen,
  errorClassOf,
  evaluatedIn,
  grantOver,
  fixtureRecipes,
  mcpAt,
  pageQuestion,
  pagesIn,
  passing,
  platformAt,
  runDaemon,
  seedAccounts,
  shifted,
  servesFrom,
  sourceWith,
  testEndpoint,
  unexplainedPages,
  type Watched,
  watching,
  withJournal,
} from "./platform-engine.ts";
import { dumpsOf, dumpsUnlessEnded } from "./dumps.ts";
import { standInAt } from "./stand-in-site.ts";
import { assistantAt, chromeAs, closeAll, grantedIn, joinedIn, startedOn } from "./registered-accounts.ts";

const directories: Array<string> = [];

const children: Array<ReturnType<typeof Bun.spawn>> = [];

const chromes: Array<number> = [];

afterEach(async () => {
  for (const pid of chromes.splice(0)) {
    try {
      process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
    } catch {}
  }
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  for (const directory of directories.splice(0)) await removeOnceReleased(directory);
});

const temporary = (prefix: string) => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", prefix));
  directories.push(directory);
  return directory;
};

const templates: Array<string> = [];

afterAll(() => {
  for (const template of templates.splice(0)) rmSync(template, { recursive: true, force: true });
});

const seeds = new Map<string, Promise<string>>();

const seedOf = async (accounts: ReadonlyArray<string>) => {
  const template = mkdtempSync(path.join(tmpdir(), "ownmcp-browsers-seed-"));
  templates.push(template);
  await seedAccounts(template, accounts);
  return template;
};

const seeded = async (root: string, accounts: ReadonlyArray<string> = ["a", "b"]) => {
  const key = accounts.join(",");
  const seed = seeds.get(key) ?? seedOf(accounts);
  seeds.set(key, seed);
  cpSync(await seed, root, { recursive: true });
};

const everyAccount: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

const sourceOf = (accounts: ReadonlyArray<string>) => sourceWith(accounts.map((account) => enrolled(account)));

const withSite = <A, E>(effect: Effect.Effect<A, E, FixtureSite | Scope.Scope>) => Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])))));

const recordOf = (root: string, account: string): { readonly pid: number } => JSON.parse(readFileSync(accountLayout(root, account).record, "utf8"));

const pidOf = (root: string, account: string) => (existsSync(accountLayout(root, account).record) ? recordOf(root, account).pid : undefined);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const holding = async (root: string, accounts: ReadonlyArray<string>) => {
  const rows = await Effect.runPromise(processTable());
  return accounts.flatMap((account) => holdersOf(process.platform, rows, accountLayout(root, account).profile).holders.map((row) => row.pid));
};

const until = async (holds: () => boolean | Promise<boolean>, within: number) => {
  const deadline = Date.now() + within;
  while (!(await holds()) && Date.now() < deadline) await Bun.sleep(50);
  return Date.now();
};

const browserDirectories = (root: string) => (existsSync(path.join(root, "browser")) ? readdirSync(path.join(root, "browser")) : []);

const digest = (file: string) => (existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : "absent");

const recovered = (logs: ReadonlyArray<string>) => logs.filter((line) => line.startsWith("chrome of account")).toSorted();

const structured = (reply: Awaited<ReturnType<Awaited<ReturnType<typeof mcpAt>>["called"]>>) => reply.result?.["structuredContent"] ?? { error: errorClassOf(reply) };

const outcomeOf = (exit: Exit.Exit<{ readonly status: number }, { readonly _tag: string }>) =>
  Exit.isSuccess(exit) ? exit.value.status : Option.getOrUndefined(Option.map(Exit.findErrorOption(exit), (error) => error._tag));

const testEntry = path.join(import.meta.dir, "platform-engine.ts");

const displayEntry = path.join(import.meta.dir, "..", "..", "..", "packages", "browser", "test", "display-child.ts");

const engineProcess = (root: string, accounts: ReadonlyArray<string>) => {
  const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
  servesFrom(target, root);
  const child = Bun.spawn([process.execPath, testEntry, root, JSON.stringify(target), ...accounts], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  children.push(child);
  const logs = (async () => {
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let held = "";
    while (!held.includes("\n")) {
      const read = await reader.read();
      if (read.done) throw new Error(`The engine exited before it listened: ${held}`);
      held += decoder.decode(read.value, { stream: true });
    }
    reader.releaseLock();
    const lines: ReadonlyArray<string> = JSON.parse(held.slice(0, held.indexOf("\n")));
    return lines;
  })();
  return { target, child, logs };
};

const served = async (target: Endpoint) => {
  await grantOver(target, everyAccount);
  return mcpAt(target, "default");
};

const placed = (home: string) => {
  const identifier = "dev.ownmcp.desktop";
  if (process.platform === "darwin") return { env: { HOME: home }, data: path.join(home, "Library", "Application Support", identifier) };
  if (process.platform === "win32") return { env: { LOCALAPPDATA: home }, data: path.join(home, identifier) };
  return { env: { HOME: home, XDG_DATA_HOME: path.join(home, "data") }, data: path.join(home, "data", identifier) };
};

const hashes = (directory: string, skipped: ReadonlyArray<string> = []) => {
  const found: Record<string, string> = {};
  const walk = (current: string) => {
    if (!existsSync(current)) return;
    for (const name of readdirSync(current).toSorted()) {
      const file = path.join(current, name);
      const relative = path.relative(directory, file).split(path.sep).join("/");
      if (skipped.includes(relative)) continue;
      if (statSync(file).isDirectory()) walk(file);
      else found[relative] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  };
  walk(directory);
  return found;
};

const write = (root: string, files: Readonly<Record<string, string>>) => {
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, ...name.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
};

const doctorIn = (env: Readonly<Record<string, string>>) => async (args: ReadonlyArray<string>) => {
  const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined || key === "XDG_DATA_HOME" ? [] : [[key, value]])));
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "src", "main.ts"), "doctor", ...args], { env: { ...inherited, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout: stdout.split("\n").filter(Boolean), stderr, exitCode };
};

const installedFiles = {
  "browser/61/profile/Default/Cookies": "session of a",
  "browser/62/profile/Default/Cookies": "session of b",
  "profile/Default/Cookies": "legacy session",
  "mirror/a/g1/store.db": "mirror",
  "dispatch/journal.db": "journal",
  "profiles.json": "{}",
  "capture/a.json": "{}",
  "engine.fence": "",
};

describe("one Chrome per account across engine starts", () => {
  test.skipIf(process.platform !== "linux")("no process of the Chrome of an account leaves its memory in a core dump", async () => {
    await withSite(
      Effect.promise(async () => {
        const root = temporary("ownmcp-browsers-");
        await seeded(root);
        const { child, target, logs } = engineProcess(root, ["a"]);
        await logs;
        const client = await served(target);
        const answer = structured(await client.called("whoami", { account: "a" }));
        client.close();
        const { pid } = recordOf(root, "a");
        chromes.push(pid);
        const running = (await Effect.runPromise(processTable())).flatMap((row) => {
          const dumps = row.group === pid && !row.zombie ? dumpsUnlessEnded(row.pid) : undefined;
          return dumps === undefined ? [] : [{ pid: row.pid, args: row.args, dumps }];
        });
        const { hard } = dumpsOf(child.pid);
        expect({ answer, engine: dumpsOf(child.pid), main: running.some((row) => row.pid === pid), renderers: running.some(({ args }) => args?.some((words) => words.includes("--type=renderer")) === true), chrome: [...new Set(running.map(({ dumps }) => JSON.stringify(dumps)))] }).toEqual({
          answer: { id: "a" },
          engine: { soft: "0", hard, filter: 0 },
          main: true,
          renderers: true,
          chrome: [JSON.stringify({ soft: "0", hard, filter: 0 })],
        });
      }),
    );
  }, 120_000);

  test("E1: an engine killed with an open page in a and b leaves both Chromes, and the next engine of the installed composition ends both soon after its start with no call and logs one line per account", async () => {
    await withSite(
      Effect.promise(async () => {
        const root = temporary("ownmcp-browsers-");
        await seeded(root);
        const first = engineProcess(root, ["a", "b"]);
        await first.logs;
        const client = await served(first.target);
        const answers = [structured(await client.called("whoami", { account: "a" })), structured(await client.called("whoami", { account: "b" }))];
        client.close();
        const pids = [recordOf(root, "a").pid, recordOf(root, "b").pid];
        chromes.push(...pids);
        if (process.platform !== "win32") for (const pid of pids) process.kill(-pid, "SIGSTOP");
        first.child.kill("SIGKILL");
        await first.child.exited;
        const exited = Date.now();
        const leftBehind = (await holding(root, ["a", "b"])).length > 0;
        const started = Date.now();
        const next = engineProcess(root, []);
        const ended = await until(() => pids.every((pid) => !alive(pid)), 25_000);
        const zero = await until(async () => (await holding(root, ["a", "b"])).length === 0, 25_000);
        const lines = recovered(await next.logs);
        expect({ answers, leftBehind: process.platform === "win32" ? "job" : leftBehind, endedMs: ended - started <= 10_000, zeroMs: zero - exited <= 25_000, lines }).toEqual({
          answers: [{ id: "a" }, { id: "b" }],
          leftBehind: process.platform === "win32" ? "job" : true,
          endedMs: true,
          zeroMs: true,
          lines: process.platform === "win32" ? [] : [expect.stringMatching(/^chrome of account a recovered: \d+ processes ended$/), expect.stringMatching(/^chrome of account b recovered: \d+ processes ended$/)],
        });
      }),
    );
  }, 120_000);

  test("E2: a bare doctor and a bare doctor --reset change no file", async () => {
    const home = temporary("ownmcp-browsers-doctor-");
    const { env, data } = placed(home);
    write(data, installedFiles);
    const before = hashes(data);
    const doctor = doctorIn(env);
    const bare = await doctor([]);
    const reset = await doctor(["--reset"]);
    expect({ bare: bare.stdout.some((line) => line.startsWith("engine: ")), reset: reset.exitCode !== 0, usage: reset.stderr.includes("--reset"), files: hashes(data) }).toEqual({ bare: true, reset: true, usage: true, files: before });
  }, 60_000);

  test("E3: a browser profile reset waits while a Chrome of a runs, then clears both account profiles and the legacy profile and leaves the stores, the capture files and an everyday Chrome profile unchanged", async () => {
    const home = temporary("ownmcp-browsers-doctor-");
    const { env, data } = placed(home);
    write(data, installedFiles);
    const everyday = path.join(home, "everyday-chrome");
    write(everyday, { "Default/Cookies": "everyday marker" });
    const profiles = ["a", "b"].map((account) => accountLayout(data, account).profile).concat(path.join(data, "profile"));
    const kept = () => ({ data: hashes(data, ["browser", "profile"]), everyday: hashes(everyday) });
    const before = kept();
    const doctor = doctorIn(env);
    const listed = profiles.map((profile) => `profile: ${profile}`);
    const held = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const leases = Context.get(yield* Layer.build(chromeEnrolment(data, sourceOf(["a"])).enrolment), AccountLease);
        yield* Effect.orDie(leases.leaseOf("a").acquire(site.origin, { unpaused: Effect.void }));
        return yield* Effect.promise(() => doctor(["--reset=browser-profile"]));
      }),
    );
    const heldState = { exitCode: held.exitCode, stdout: held.stdout, profiles: profiles.map((profile) => existsSync(profile)), kept: kept() };
    const cleared = await doctor(["--reset=browser-profile"]);
    expect({ held: heldState, cleared: { exitCode: cleared.exitCode, stdout: cleared.stdout, profiles: profiles.map((profile) => existsSync(profile)), kept: kept() } }).toEqual({
      held: { exitCode: 1, stdout: [...listed, `pending: a process still holds the profile ${profiles[0]}. Quit OwnMCP and every Chrome on it, then run the reset again.`], profiles: [true, true, true], kept: before },
      cleared: { exitCode: 0, stdout: [...listed, "cleared: every sign-in held in the listed profiles"], profiles: [false, false, false], kept: before },
    });
  }, 90_000);

  test("E4: a killed Chrome of a ends the navigation waiter of a, the waiter of b completes on its own Chrome, and the next call on a starts a new Chrome of a", async () => {
    const root = temporary("ownmcp-browsers-");
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const context = yield* Layer.build(chromeEnrolment(root, sourceOf(["a", "b"])).enrolment);
        const leases = Context.get(context, AccountLease);
        const held = (account: string) => ({ account, operation: "held", method: "GET", url: "/api/held", subject: { reply: ["account", "id"] } });
        const read = (account: string) => Effect.exit(Effect.scoped(Effect.flatMap(leases.leaseOf(account).acquire(site.origin, { unpaused: Effect.void }), (executor) => executor.read(held(account)))));
        const heldA = yield* site.hold("held", "before");
        const waiterA = yield* Effect.forkChild(read("a"));
        yield* heldA.reached;
        const heldB = yield* site.hold("held", "before");
        const waiterB = yield* Effect.forkChild(read("b"));
        yield* heldB.reached;
        const [killed, kept] = [recordOf(root, "a").pid, recordOf(root, "b").pid];
        process.kill(killed, "SIGKILL");
        const a = yield* Fiber.join(waiterA);
        yield* heldB.release;
        const b = yield* Fiber.join(waiterB);
        yield* heldA.release;
        const next = yield* read("a");
        const holdersOfB = yield* Effect.promise(() => holding(root, ["b"]));
        return { a: outcomeOf(a), b: outcomeOf(b), bChrome: pidOf(root, "b") === kept && holdersOfB.includes(kept), next: outcomeOf(next), aChrome: ![undefined, killed].includes(pidOf(root, "a")) };
      }),
    );
    expect(observed).toEqual({ a: expect.stringMatching(/^Session(Changed|Unavailable)$/), b: 200, bChrome: true, next: 200, aChrome: true });
  }, 120_000);

  test("E14: a killed Chrome of a whose end the lease has not seen is replaced before the next call on a, and that call answers from the new Chrome", async () => {
    const root = temporary("ownmcp-browsers-");
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const unseen: Instrument = (_, chrome) => Effect.succeed({ ...chrome, ended: Effect.never });
        const context = yield* Layer.build(chromeEnrolment(root, sourceOf(["a"]), unseen).enrolment);
        const lease = Context.get(context, AccountLease).leaseOf("a");
        const request = { account: "a", operation: "held", method: "GET", url: "/api/held", subject: { reply: ["account", "id"] } };
        const read = Effect.exit(Effect.scoped(Effect.flatMap(lease.acquire(site.origin, { unpaused: Effect.void }), (executor) => executor.read(request))));
        const first = yield* read;
        const killed = recordOf(root, "a").pid;
        process.kill(killed, "SIGKILL");
        const next = yield* read;
        return { first: outcomeOf(first), next: outcomeOf(next), replaced: ![undefined, killed].includes(pidOf(root, "a")) };
      }),
    );
    expect(observed).toEqual({ first: 200, next: 200, replaced: true });
  }, 120_000);

  test("E15: a call on a that is cancelled while the killed Chrome of a still ends leaves the next call waiting for that end, and the next call answers from the new Chrome", async () => {
    const root = temporary("ownmcp-browsers-");
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const ending = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const started: Array<Generation> = [];
        let starts = 0;
        const recipes = Object.assign(new Map(fixtureRecipes), {
          get: (integration: string) => {
            starts++;
            return fixtureRecipes.get(integration);
          },
        });
        const held: Instrument = (_, chrome) =>
          Effect.gen(function* () {
            started.push(chrome);
            if (started.length === 1) yield* Effect.addFinalizer(() => Effect.andThen(Deferred.succeed(ending, undefined), Deferred.await(released)));
            return { ...chrome, ended: Effect.never };
          });
        const context = yield* Layer.build(chromeEnrolment(root, sourceOf(["a"]), held, recipes).enrolment);
        const lease = Context.get(context, AccountLease).leaseOf("a");
        const request = { account: "a", operation: "held", method: "GET", url: "/api/held", subject: { reply: ["account", "id"] } };
        const read = Effect.exit(Effect.scoped(Effect.flatMap(lease.acquire(site.origin, { unpaused: Effect.void }), (executor) => executor.read(request))));
        const first = yield* read;
        const [old] = started;
        if (old === undefined) throw new Error("The lease started no Chrome for a.");
        process.kill(old.pid, "SIGKILL");
        const cancelled = yield* Effect.forkChild(read);
        yield* Deferred.await(ending);
        yield* Effect.forkChild(Fiber.interrupt(cancelled));
        const entered = yield* Deferred.make<void>();
        const next = yield* Effect.forkChild(Effect.andThen(Deferred.succeed(entered, undefined), read));
        yield* Deferred.await(entered);
        yield* Effect.promise(() => until(() => starts > 1, 1_000));
        const startsWhileEnding = starts;
        yield* Deferred.succeed(released, undefined);
        return { first: outcomeOf(first), startsWhileEnding, next: outcomeOf(yield* Fiber.join(next)), resolved: (yield* old.stopped).resolved };
      }),
    );
    expect(observed).toEqual({ first: 200, startsWhileEnding: 1, next: 200, resolved: true });
  }, 120_000);

  for (const retained of [false, true]) {
    test(`E5: account a without a fence store${retained ? " and with a retained journal" : ""} gets StoreLocked for a live read, takes no lease, starts no Chrome and creates no browser directory`, async () => {
      const root = temporary("ownmcp-browsers-");
      if (retained) await withJournal(root, "fresh", (journal) => journal.claims);
      const chrome = chromeEnrolment(root, sourceOf(["a"]));
      const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
      const daemon = runDaemon(platformAt(root).place, target, undefined, chrome.enrolment);
      await daemon.announced;
      try {
        const client = await served(target);
        const answer = errorClassOf(await client.called("whoami", { account: "a" }));
        client.close();
        const inventory = await callAction(target, "storage show", {});
        expect({ answer, acquired: chrome.acquired(), chromes: await holding(root, ["a"]), directories: browserDirectories(root), inventory }).toEqual({
          answer: "StoreLocked",
          acquired: [],
          chromes: [],
          directories: [],
          inventory: { destinations: [], selections: [], accounts: [{ selector: "a", apparent: { unknown: "notReported" }, allocated: { unknown: "notReported" } }], other: { apparent: { unknown: "notReported" }, allocated: { unknown: "notReported" } } },
        });
      } finally {
        await daemon.stop();
      }
    }, 60_000);
  }

  test("E6: a second daemon of the installed composition that loses the engine fence leaves the running Chrome of a and its record untouched, and the first daemon's next call on a starts no Chrome", async () => {
    const observed = await withSite(
      Effect.promise(async () => {
        const root = temporary("ownmcp-browsers-");
        await seeded(root);
        const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
        const first = runDaemon(platformAt(root).place, target, undefined, chromeEnrolment(root, sourceOf(["a"])).enrolment);
        await first.announced;
        try {
          const client = await served(target);
          const answer = structured(await client.called("whoami", { account: "a" }));
          const { pid } = recordOf(root, "a");
          const record = digest(accountLayout(root, "a").record);
          const directories = browserDirectories(root);
          const second = runDaemon(platformAt(root).place, testEndpoint(temporary("ownmcp-browsers-endpoint-")), Duration.zero);
          const exit = await second.exit;
          const afterLoss = { alive: (await holding(root, ["a"])).includes(pid), record: digest(accountLayout(root, "a").record) === record };
          const next = structured(await client.called("whoami", { account: "a" }));
          client.close();
          return {
            answer,
            fenced: Exit.isFailure(exit) && Cause.squash(exit.cause) instanceof EngineFenced,
            afterLoss,
            next,
            chromes: await holding(root, ["a"]).then((pids) => pids.includes(pid) && pidOf(root, "a") === pid),
            added: browserDirectories(root).filter((name) => !directories.includes(name)),
          };
        } finally {
          await first.stop();
        }
      }),
    );
    expect(observed).toEqual({ answer: { id: "a" }, fenced: true, afterLoss: { alive: true, record: true }, next: { id: "a" }, chromes: true, added: [] });
  }, 120_000);
});

const LimitRows = Schema.Struct({ limits: Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.NullOr(Schema.String), spent: Schema.Number, remaining: Schema.Number, configured: Schema.Struct({ revision: Schema.String }) })) });

const Targets = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, url: Schema.String })) });

const Attached = Schema.Struct({ sessionId: Schema.String });

const BrowserWindow = Schema.Struct({ windowId: Schema.Number, bounds: Schema.Struct({ windowState: Schema.optionalKey(Schema.String) }) });

const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });

const Frame = Schema.Struct({ frameTree: Schema.Struct({ frame: Schema.Struct({ url: Schema.String }) }) });

const Created = Schema.Struct({ targetId: Schema.String });

const closeByPerson = async ({ chrome, pid }: Watched, targetId: string) => {
  if (process.platform === "darwin") return void (await Effect.runPromise(chrome.call("Target.closeTarget", { targetId })));
  const { closeWindowsOf } = await (process.platform === "win32" ? import("../../../packages/browser/test/user-windows-win32.ts") : import("../../../packages/browser/test/user-windows-linux.ts"));
  await closeWindowsOf(pid);
};

const readClassOf = async (target: Endpoint, account: string) => {
  const row = Schema.decodeUnknownSync(LimitRows)(await callAction(target, "limit show", { account })).limits.find(({ key, name }) => key === "class" && name === "read");
  if (row === undefined) throw new Error(`limit show lists no read class for ${account}.`);
  return row;
};

const counted = async (target: Endpoint, root: string, account: string) => {
  const { spent, remaining } = await readClassOf(target, account);
  const claims = await withJournal(root, "retained", (journal) => journal.claims);
  return { spent, remaining, claims: claims.filter((claim) => claim.account === account).length };
};

const limitTo = async (target: Endpoint, account: string, limit: number) =>
  callAction(target, "limit set", { account, key: "class", name: "read", limit, expectedRevision: (await readClassOf(target, account)).configured.revision });

const openEngine = async (root: string, clock: Clock.Clock, instrument?: Instrument) => {
  const chrome = chromeEnrolment(root, sourceWith([enrolledOpen("open-1")]), instrument);
  const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
  const daemon = runDaemon(platformAt(root).place, target, undefined, chrome.enrolment, clock);
  await daemon.announced;
  await grantOver(target, everyAccount);
  const client = await mcpAt(target, "default");
  const read = async () => {
    const reply = await client.called("list_stations", { account: "open-1" });
    const content = reply.result?.["structuredContent"];
    return typeof content === "object" && content !== null && !Array.isArray(content) ? Reflect.get(content, "viewer") : errorClassOf(reply);
  };
  return {
    chrome,
    target,
    read,
    stop: async () => {
      client.close();
      await daemon.stop();
    },
  };
};

const harnessClock = () => {
  const time = shifted();
  time.at("2100-03-10T10:00:00.000Z");
  return time.clock;
};

const stationRequests = (site: FixtureSite["Service"]) => Effect.runPromise(Effect.map(site.count("stations"), ({ requests }) => requests));

const marker = (root: string) => path.join(accountLayout(root, "open-1").profile, "ownmcp-marker");

const within = <A>(promise: Promise<A>, ms: number) => Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);

describe("a signed-in account across engine starts", () => {
  test("M1: a signed in once through a cookie with an expiry answers whoami again after an engine restart with no sign-in, both times with no window on the screen of the user, no page the lease did not open, and from documents that are visible, focused and sized and draw a frame", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["a"]);
    const read = async (signIn: SignIn) => {
      const watch = watching();
      const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
      const daemon = runDaemon(platformAt(root).place, target, undefined, chromeEnrolment(root, sourceOf(["a"]), watch.instrument, undefined, signIn).enrolment);
      await daemon.announced;
      try {
        const client = await served(target);
        try {
          return await onScreen(async ({ windowsOf }) => {
            const reply = await client.called("whoami", { account: "a" });
            const [generation] = watch.watched();
            if (generation === undefined) throw new Error("The lease started no Chrome for a.");
            const [documents, pages] = errorClassOf(reply) === undefined ? [await documentsIn(generation), await pagesIn(generation)] : [[], []];
            return { answer: structured(reply), documents, windows: await windowsOf(generation.pid), foreign: pages.filter((targetId) => !generation.made.includes(targetId)), unexplained: unexplainedPages(watch.watched()) };
          });
        } finally {
          client.close();
        }
      } finally {
        await daemon.stop();
      }
    };
    const observed = await withSite(
      Effect.promise(async () => {
        const signedIn = new Set<string>();
        const first = await read((tab) =>
          Effect.suspend(() => {
            if (signedIn.has(tab.subject)) return Effect.void;
            signedIn.add(tab.subject);
            return Effect.asVoid(tab.evaluate(`fetch("/open/sign-in").then((response) => response.status)`));
          }),
        );
        return { first, restarted: await read(() => Effect.void) };
      }),
    );
    const answered = { answer: { id: "a" }, documents: [drawn(`http://127.0.0.1:${fixedPorts.origin}`), drawn(`http://127.0.0.1:${fixedPorts.transport}`)], windows: [], foreign: [], unexplained: [] };
    expect(observed).toEqual({ first: answered, restarted: answered });
  }, 120_000);

  test.skipIf(process.platform !== "darwin")("a answers whoami with no window on the screen of the user after its History database was damaged between two engine starts", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["a"]);
    const read = async (signIn: SignIn) => {
      const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
      const daemon = runDaemon(platformAt(root).place, target, undefined, chromeEnrolment(root, sourceOf(["a"]), undefined, undefined, signIn).enrolment);
      await daemon.announced;
      try {
        const client = await served(target);
        try {
          return await onScreen(async ({ windowsOf }) => {
            const answer = structured(await client.called("whoami", { account: "a" }));
            const pid = pidOf(root, "a");
            return { answer, windows: pid === undefined ? "no Chrome" : await windowsOf(pid) };
          });
        } finally {
          client.close();
        }
      } finally {
        await daemon.stop();
      }
    };
    const observed = await withSite(
      Effect.promise(async () => {
        const first = await read((tab) => Effect.asVoid(tab.evaluate(`fetch("/open/sign-in").then((response) => response.status)`)));
        writeFileSync(path.join(accountLayout(root, "a").profile, "Default", "History"), Buffer.alloc(4_096, "damaged "));
        return { first, damaged: await read(() => Effect.void) };
      }),
    );
    const answered = { answer: { id: "a" }, windows: [] };
    expect(observed).toEqual({ first: answered, damaged: answered });
  }, 240_000);
});

const sessionOf: SignIn = (tab) => Effect.asVoid(tab.evaluate(`fetch("/session", { method: "POST", body: JSON.stringify({ account: ${JSON.stringify(tab.subject)} }) }).then(({ status }) => status)`));

const lastOf = (generations: ReadonlyArray<Watched>) => {
  const last = generations.at(-1);
  if (last === undefined) throw new Error("The lease started no Chrome.");
  return last;
};

const engineOn = async (root: string, accounts: ReadonlyArray<Enrolled>, hook: SignIn = sessionOf, intercept?: Parameters<typeof watching>[0], table?: ProcessTable, every?: Duration.Duration) => {
  const watch = watching(intercept);
  const time = passing();
  const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
  const chrome = chromeEnrolment(root, sourceWith(accounts), watch.instrument, undefined, hook, table, every);
  const daemon = runDaemon(platformAt(root).place, target, undefined, chrome.enrolment, time.clock);
  await daemon.announced;
  const client = await served(target);
  let stopped: Promise<unknown> | undefined;
  return {
    root,
    watch,
    time,
    lease: await chrome.lease,
    whoami: async (account = "a") => structured(await client.called("whoami", { account })),
    send: async (text = "Hello", controls: { readonly intentId?: string } = {}) => structured(await client.called("send_message", { account: "a", conversation: "c-1", text, ...controls })),
    stop: () => {
      if (stopped === undefined) {
        client.close();
        stopped = daemon.stop();
      }
      return stopped;
    },
  };
};

type AccountEngine = Awaited<ReturnType<typeof engineOn>>;

const accountEngine = async (accounts: ReadonlyArray<Enrolled>, hook?: SignIn, intercept?: Parameters<typeof watching>[0], table?: ProcessTable, every?: Duration.Duration) => {
  const root = temporary("ownmcp-browsers-");
  await seeded(
    root,
    accounts.map(({ account }) => account),
  );
  return engineOn(root, accounts, hook, intercept, table, every);
};

const withEngine = <A>(accounts: ReadonlyArray<Enrolled>, use: (engine: AccountEngine, site: FixtureSite["Service"]) => Promise<A>, hook?: SignIn, intercept?: Parameters<typeof watching>[0], table?: ProcessTable, every?: Duration.Duration) =>
  withSite(
    Effect.gen(function* () {
      const site = yield* FixtureSite;
      return yield* Effect.promise(async () => {
        const engine = await accountEngine(accounts, hook, intercept, table, every);
        try {
          return await use(engine, site);
        } finally {
          await engine.stop();
        }
      });
    }),
  );

const sentAway = async <A>({ time, watch }: Pick<AccountEngine, "time" | "watch">, site: FixtureSite["Service"], call: () => Promise<A>, starts = 1) => {
  const landed = async () => (await Effect.runPromise(site.secondOriginPaths)).filter((visited) => visited === "/landing").length;
  const before = await landed();
  const answer = call();
  for (let start = 1; start <= starts; start += 1) {
    await until(async () => (await landed()) >= before + start, 15_000);
    const shown = async () => {
      const last = lastOf(watch.watched());
      return evaluateIn(last, last.made[0] ?? "", "location.origin").catch(() => undefined);
    };
    await until(async () => (await shown()) === site.secondOrigin, 15_000);
    await time.pass(10_000);
  }
  return answer;
};

const named = (answer: unknown) => typeof answer === "object" && answer !== null && "id" in answer;

const evaluateIn = async ({ chrome }: Watched, targetId: string, expression: string) => {
  const { sessionId } = Schema.decodeUnknownSync(Attached)(await Effect.runPromise(chrome.call("Target.attachToTarget", { targetId, flatten: true })));
  return Schema.decodeUnknownSync(Evaluated)(await Effect.runPromise(chrome.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId))).result.value;
};

const closeTab = async ({ chrome, made: [tab = ""] }: Watched) => void (await Effect.runPromise(chrome.call("Target.closeTarget", { targetId: tab })));

const moveTab = async (generation: Watched, { secondOrigin }: FixtureSite["Service"]) => {
  const [tab = ""] = generation.made;
  await evaluateIn(generation, tab, `void (location.href = ${JSON.stringify(`${secondOrigin}/landing`)})`);
  await until(async () => (await evaluateIn(generation, tab, "location.origin").catch(() => undefined)) === secondOrigin, 10_000);
};

const tabChanges: Readonly<Record<string, (generation: Watched, site: FixtureSite["Service"]) => Promise<void>>> = {
  reloaded: async ({ chrome, made: [tab = ""] }) => {
    const { sessionId } = Schema.decodeUnknownSync(Attached)(await Effect.runPromise(chrome.call("Target.attachToTarget", { targetId: tab, flatten: true })));
    await Effect.runPromise(chrome.call("Page.reload", {}, sessionId));
  },
  closed: closeTab,
  "moved to another origin": moveTab,
};

const sentAndLost = async ({ root, watch, whoami, send }: AccountEngine, site: FixtureSite["Service"], lose: () => Promise<void> = () => closeTab(lastOf(watch.watched()))) => {
  await whoami();
  const hold = await Effect.runPromise(site.hold("send", "before"));
  const sent = send();
  await Promise.race([
    Effect.runPromise(hold.reached),
    sent.then((answer) => {
      throw new Error(`The send ended before the site counted it: ${JSON.stringify(answer)}`);
    }),
  ]);
  await lose();
  const answer = await sent;
  await Effect.runPromise(hold.release);
  const claims = await withJournal(root, "retained", (journal) => journal.claims);
  return { answer, uncertain: claims.filter(({ outcome }) => outcome === "maybe_committed").length };
};

describe("a signed-in account whose tab goes away", () => {
  for (const [change, apply] of Object.entries(tabChanges)) {
    test(`a tab of a that is ${change} between two reads costs at most one read, and the next whoami returns a from a new Chrome`, async () => {
      const observed = await withEngine([enrolled("a")], async ({ watch, whoami }, site) => {
        const first = await whoami();
        const generation = lastOf(watch.watched());
        await apply(generation, site);
        await until(() => watch.watched()[0]?.stopped === true, 1_000);
        await whoami();
        const next = await whoami();
        return { first, next, successor: lastOf(watch.watched()).pid !== generation.pid };
      });
      expect(observed).toEqual({ first: { id: "a" }, next: { id: "a" }, successor: true });
    }, 120_000);
  }

  const sessionRequests = (site: FixtureSite["Service"]) => Effect.runPromise(Effect.map(site.count("session"), ({ requests }) => requests));

  test("the whoami that finds the tab of a on another origin ends with OriginDenied and no request at the site, and the one after it returns a from a new Chrome", async () => {
    const observed = await withEngine([enrolled("a")], async ({ watch, whoami }, site) => {
      await whoami();
      const generation = lastOf(watch.watched());
      await moveTab(generation, site);
      const before = await sessionRequests(site);
      const denied = await whoami();
      const requests = (await sessionRequests(site)) - before;
      return { denied, requests, next: await whoami(), successor: lastOf(watch.watched()).pid !== generation.pid };
    });
    expect(observed).toEqual({ denied: { error: "OriginDenied" }, requests: 0, next: { id: "a" }, successor: true });
  }, 120_000);

  test("a request of a for an address on another origin ends with OriginDenied and no request there, and the next whoami returns a from the same Chrome", async () => {
    const observed = await withEngine([enrolled("a")], async ({ lease, watch, whoami }, site) => {
      const request = { account: "a", operation: "landing", method: "GET", url: `${site.secondOrigin}/landing`, subject: { reply: ["account", "id"] } } as const;
      const direct = outcomeOf(await Effect.runPromiseExit(Effect.scoped(Effect.flatMap(lease.leaseOf("a").acquire(site.origin, { unpaused: Effect.void }), (executor) => executor.read(request)))));
      await Bun.sleep(1_000);
      return { direct, requests: await Effect.runPromise(site.secondOriginRequests), next: await whoami(), starts: watch.watched().length };
    });
    expect(observed).toEqual({ direct: "OriginDenied", requests: 0, next: { id: "a" }, starts: 1 });
  }, 120_000);

  test("a site that sends the signed-out a away from its start page costs one start per whoami and none without one, and b keeps reading", async () => {
    const observed = await withEngine([enrolled("a"), enrolled("b")], async ({ time, watch, whoami }, site) => {
      await whoami("b");
      await Effect.runPromise(site.sendSignedOutAway);
      const starts = () => watch.watched().filter(({ account }) => account === "a").length;
      const refused = [await sentAway({ time, watch }, site, whoami), await sentAway({ time, watch }, site, whoami)];
      const asked = starts();
      time.skip(60_000);
      await Bun.sleep(2_000);
      return { refused, asked, later: starts(), other: await whoami("b") };
    });
    expect(observed).toEqual({ refused: [{ error: "SessionUnavailable" }, { error: "SessionUnavailable" }], asked: 2, later: 2, other: { id: "b" } });
  }, 120_000);

  test("a send_message of a whose tab closes after the site counted the request ends with OutcomeUnknown and stays maybe_committed in the journal, and the next whoami returns a", async () => {
    const observed = await withEngine([enrolled("a")], async (engine, site) => {
      const lost = await sentAndLost(engine, site);
      await engine.whoami();
      return { ...lost, next: await engine.whoami() };
    });
    expect(observed).toEqual({ answer: { error: "OutcomeUnknown" }, uncertain: 1, next: { id: "a" } });
  }, 120_000);
});

const Open = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String })) });

const emptyPagesIn = ({ chrome, empty }: Watched) =>
  Effect.runPromise(Effect.map(Effect.flatMap(chrome.call("Target.getTargets", { filter: [{}] }), Schema.decodeUnknownEffect(Open)), ({ targetInfos }) => ({ opened: empty.length > 0, left: targetInfos.filter(({ targetId }) => empty.includes(targetId)).length })));

describe("a signed-in account whose site cannot be reached", () => {
  const away = { error: "NetworkUnavailable" };

  const goes = (change: Effect.Effect<void>) => Effect.runPromise(change);

  const delivered = async (site: FixtureSite["Service"]) => (await Effect.runPromise(site.messages("a", "c-1"))).filter(({ text }) => text === "Hello").length;

  test("a site that goes away under the running Chrome of a gives NetworkUnavailable for each call and leaves no empty page open, and after its return the same Chrome reads and sends the message once", async () => {
    const observed = await withEngine([enrolled("a")], async ({ watch, whoami, send }, site) => {
      await whoami();
      await goes(site.stop);
      const during = [await whoami(), await send(), await whoami()];
      const empty = await emptyPagesIn(lastOf(watch.watched()));
      await goes(site.start);
      return { during, empty, after: [await whoami(), await send()], starts: watch.watched().length, delivered: await delivered(site) };
    });
    expect(observed).toEqual({ during: [away, away, away], empty: { opened: true, left: 0 }, after: [{ id: "a" }, { id: "c-1-m4" }], starts: 1, delivered: 1 });
  }, 120_000);

  test("a site that is away before the first Chrome of a gives NetworkUnavailable for each call and leaves no Chrome, and after its return the next Chrome reads and sends the message once", async () => {
    const observed = await withEngine([enrolled("a")], async ({ watch, whoami, send }, site) => {
      await goes(site.stop);
      const during = [await whoami(), await send()];
      const left = watch.watched().filter(({ stopped }) => !stopped).length;
      await goes(site.start);
      return { during, left, after: [await whoami(), await send()], starts: watch.watched().length, delivered: await delivered(site) };
    });
    expect(observed).toEqual({ during: [away, away], left: 0, after: [{ id: "a" }, { id: "c-1-m4" }], starts: 3, delivered: 1 });
  }, 120_000);

  const half = "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 9000\r\n\r\n<h1>Half</h1>";

  test.each([
    ["stays silent gives NetworkUnavailable", undefined, false, away],
    ["sends half of its page gives SessionUnavailable", half, false, { error: "SessionUnavailable" }],
    ["stays silent while that Chrome stands still gives SessionUnavailable", undefined, true, { error: "SessionUnavailable" }],
  ] as const)("a site that takes the connection of the first Chrome of a and %s after one wait of 10 seconds", async (_, text, standsStill, expected) => {
    const observed = await withEngine([enrolled("a")], async ({ time, watch, whoami }, site) => {
      await goes(site.stop);
      const slow = await standInAt(site.origin, text === undefined ? {} : { text });
      try {
        const answer = whoami();
        await slow.asked;
        const early = await within(answer, 1_000);
        if (standsStill) suspend(lastOf(watch.watched()).pid);
        await time.pass(10_000);
        if (standsStill) {
          await time.passBesidePing(5_000);
          await time.passStopOfHanging();
        }
        const ended = await within(answer, standsStill ? 30_000 : 4_500);
        return { early, ended, answer: await answer, starts: watch.watched().length };
      } finally {
        await slow.stop();
      }
    });
    expect(observed).toEqual({ early: false, ended: true, answer: expected, starts: 1 });
  }, 120_000);

  const tabsIn = async ({ chrome }: Pick<Watched, "chrome">) =>
    Schema.decodeUnknownSync(Targets)(await Effect.runPromise(chrome.call("Target.getTargets", { filter: [{ type: "tab", exclude: true }, {}] }))).targetInfos;

  test("a silent site leaves no Chrome of a and no question to it, and after its return the next Chrome opens its two tabs, reads and sends the message once", async () => {
    let open = 0;
    const observed = await withEngine(
      [enrolled("a")],
      async ({ root, time, watch, whoami, send }, site) => {
        await goes(site.stop);
        const silent = await standInAt(site.origin);
        const during = whoami();
        await silent.asked;
        await time.pass(10_000);
        const left = { answer: await during, chromes: (await holding(root, ["a"])).length, questions: open };
        await silent.stop();
        await goes(site.start);
        const after = [await whoami(), await send()];
        return { left, after, starts: watch.watched().length, tabs: (await tabsIn(lastOf(watch.watched()))).flatMap(({ url }) => (url.startsWith("http:") ? [url] : [])).toSorted(), delivered: await delivered(site), origins: [site.origin, site.transportOrigin] };
      },
      undefined,
      (_, chrome) => (...asked) =>
        Effect.suspend(() => {
          open += 1;
          return Effect.ensuring(chrome.call(...asked), Effect.sync(() => (open -= 1)));
        }),
    );
    expect(observed).toEqual({ left: { answer: away, chromes: 0, questions: 0 }, after: [{ id: "a" }, { id: "c-1-m4" }], starts: 2, tabs: observed.origins.map((origin) => `${origin}/`), delivered: 1, origins: observed.origins });
  }, 120_000);

  test("a hidden tab beside the running Chrome of a gives up on a silent site after 10 seconds and closes, and after the return of the site that Chrome still reads", async () => {
    const observed = await withEngine([enrolled("a")], async ({ time, watch, whoami }, site) => {
      await whoami();
      const running = lastOf(watch.watched());
      await goes(site.stop);
      const silent = await standInAt(site.origin);
      let hidden = "";
      const call: Generation["call"] = (method, ...rest) =>
        Effect.tap(running.chrome.call(method, ...rest), (reply) => Effect.sync(() => (hidden = method === "Target.createTarget" ? Schema.decodeUnknownSync(Created)(reply).targetId : hidden)));
      const isOpen = async () => (await tabsIn(running)).some(({ targetId }) => targetId === hidden);
      const { open, close } = await Effect.runPromise(besideTab({ ...running.chrome, call }, site.origin, new SessionUnavailable({ account: "a" })));
      const opening = Effect.runPromiseExit(Effect.provideService(open, Clock.Clock, time.clock));
      await silent.asked;
      await time.pass(10_000);
      const given = outcomeOf(Exit.map(await opening, () => ({ status: 200 })));
      const beside = await isOpen();
      await Effect.runPromise(close);
      await until(async () => !(await isOpen()), 5_000);
      const left = await isOpen();
      await silent.stop();
      await goes(site.start);
      return { given, beside, left, after: await whoami(), starts: watch.watched().length };
    });
    expect(observed).toEqual({ given: "ReplyLost", beside: true, left: false, after: { id: "a" }, starts: 1 });
  }, 120_000);

  const tracked = (chrome: Generation, open: Set<string>, closed: () => void = () => undefined): Generation["call"] => (method, params, ...rest) =>
    Effect.tap(chrome.call(method, params, ...rest), (reply) =>
      Effect.sync(() => {
        if (method === "Target.createTarget") open.add(Schema.decodeUnknownSync(Created)(reply).targetId);
        if (method === "Target.closeTarget" && open.delete(Schema.decodeUnknownSync(Created)(params).targetId)) closed();
      }),
    );

  test("a tab is open in the Chrome of a at each moment from its first tab on", async () => {
    const open = new Set<string>();
    const left: Array<number> = [];
    const observed = await withEngine(
      [enrolled("a")],
      async ({ watch, whoami, send }) => ({ answers: [await whoami(), await send()], starts: watch.watched().length }),
      undefined,
      (_, chrome) => tracked(chrome, open, () => left.push(open.size)),
    );
    expect({ ...observed, closed: left.length > 0, least: Math.min(...left) }).toEqual({ answers: [{ id: "a" }, { id: "c-1-m4" }], starts: 1, closed: true, least: 1 });
  }, 120_000);

  test.skipIf(process.platform !== "darwin")("a whose Chrome refuses the extension of OwnMCP, and a hidden tab while no other is open, answers whoami and has no page left", async () => {
    const open = new Set<string>();
    const isHidden = Schema.is(Schema.Struct({ hidden: Schema.Literal(true) }));
    const observed = await withEngine(
      [enrolled("a")],
      async ({ watch, whoami }) => {
        const answer = await whoami();
        const chrome = lastOf(watch.watched());
        await until(async () => (await pagesIn(chrome)).length === 0, 5_000);
        return { answer, pages: await pagesIn(chrome), starts: watch.watched().length };
      },
      undefined,
      (_, chrome) => {
        const call = tracked(chrome, open);
        return (method, params, ...rest) => (method === "Extensions.loadUnpacked" || (isHidden(params) && open.size === 0) ? Effect.fail(new Refused({ method, detail: "no extension is on" })) : call(method, params, ...rest));
      },
    );
    expect(observed).toEqual({ answer: { id: "a" }, pages: [], starts: 1 });
  }, 120_000);

  const closing = "connection: close\r\ncontent-length: 0\r\n\r\n";

  test.each([
    ["refuses with an empty 403", () => `HTTP/1.1 403 Forbidden\r\n${closing}`],
    ["redirects forever", () => `HTTP/1.1 302 Found\r\nlocation: /\r\n${closing}`],
    ["sends a to another origin that cannot be reached", (site: FixtureSite["Service"]) => `HTTP/1.1 302 Found\r\nlocation: ${site.transportOrigin}/\r\n${closing}`],
  ])("a site whose start page %s was reached, so the first call of a gives SessionUnavailable", async (_, textAt) => {
    const observed = await withEngine([enrolled("a")], async ({ time, whoami }, site) => {
      await goes(site.stop);
      const answering = await standInAt(site.origin, { text: textAt(site), ends: true });
      try {
        const answer = whoami();
        await answering.asked;
        await Bun.sleep(2_000);
        await time.pass(10_000);
        return await answer;
      } finally {
        await answering.stop();
      }
    });
    expect(observed).toEqual({ error: "SessionUnavailable" });
  }, 120_000);

  test("a site that returns and sends the signed-out a to another origin gives SessionUnavailable after the NetworkUnavailable of its absence", async () => {
    const observed = await withEngine(
      [enrolled("a")],
      async ({ time, watch, whoami }, site) => {
        await goes(site.stop);
        const during = await whoami();
        await goes(site.start);
        await goes(site.sendSignedOutAway);
        return { during, after: await sentAway({ time, watch }, site, whoami), starts: watch.watched().length };
      },
      () => Effect.void,
    );
    expect(observed).toEqual({ during: away, after: { error: "SessionUnavailable" }, starts: 2 });
  }, 120_000);
});

const heldIn = async (folder: string) => {
  const file = path.join(folder, "held");
  mkdirSync(folder, { recursive: true });
  writeFileSync(file, "");
  if (process.platform !== "win32") {
    chmodSync(folder, 0o500);
    return async () => chmodSync(folder, 0o700);
  }
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const { CloseHandle, CreateFileW } = dlopen("kernel32.dll", {
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u64], returns: FFIType.u64 },
  }).symbols;
  const handle = CreateFileW(ptr(Buffer.from(`${file}\0`, "utf16le")), 0x80000000, 0, null, 3, 0, 0n);
  if (handle === 0xffffffffffffffffn) throw new Error(`The test holds no file in ${folder}.`);
  return async () => void CloseHandle(handle);
};

const continueWhereLeft = async ({ chrome }: Watched) => {
  const { targetId } = Schema.decodeUnknownSync(Schema.Struct({ targetId: Schema.String }))(await Effect.runPromise(chrome.call("Target.createTarget", { url: "chrome://settings/", newWindow: true })));
  const { sessionId } = Schema.decodeUnknownSync(Attached)(await Effect.runPromise(chrome.call("Target.attachToTarget", { targetId, flatten: true })));
  const ready = async () => Schema.decodeUnknownSync(Evaluated)(await Effect.runPromise(chrome.call("Runtime.evaluate", { expression: `typeof chrome.settingsPrivate?.setPref === "function"`, returnByValue: true }, sessionId))).result.value === true;
  await until(() => ready().catch(() => false), 2_000);
  await Effect.runPromise(chrome.call("Runtime.evaluate", { expression: `new Promise((resolve) => chrome.settingsPrivate.setPref("session.restore_on_startup", 1, "", resolve))`, awaitPromise: true }, sessionId));
  await Effect.runPromise(chrome.call("Target.closeTarget", { targetId }));
  return targetId;
};

describe("the sign-in window of an account", () => {
  const setsStartup = process.platform !== "darwin";

  const using = <A>(accounts: ReadonlyArray<Enrolled>, use: (engine: AccountEngine & ReturnType<typeof windowsOver>, site: FixtureSite["Service"]) => Promise<A>, intercept?: Parameters<typeof watching>[0]) =>
    withEngine(
      accounts,
      (engine, site) => use({ ...engine, ...windowsOver(engine) }, site),
      signedInExceptA,
      intercept,
    );

  const signedInExceptA: SignIn = (tab) => (tab.subject === "a" ? Effect.void : sessionOf(tab));

  const restarted = async <A>({ root, stop }: AccountEngine, use: (engine: AccountEngine & ReturnType<typeof windowsOver>) => Promise<A>) => {
    await stop();
    const next = await engineOn(root, [enrolled("a")], signedInExceptA);
    try {
      return await use({ ...next, ...windowsOver(next) });
    } finally {
      await next.stop();
    }
  };

  const readUnseen = ({ watch, whoami }: AccountEngine) =>
    onScreen(async ({ windowsOf }) => {
      const answer = await whoami();
      return { answer, windows: await windowsOf(lastOf(watch.watched()).pid) };
    });

  const stillOpen = ({ generation, page }: { readonly generation: Watched; readonly page: string }) =>
    pagesIn(generation).then(
      (pages) => pages.includes(page),
      () => false,
    );

  const oldPageIn = async (site: FixtureSite["Service"], { generation, page }: { readonly generation: Watched; readonly page: string }) => {
    await evaluateIn(generation, page, `open(${JSON.stringify(`${site.origin}/open/status`)}) !== null`);
    await settles(async () => (await requestsAt(site, "status")) === 1, "The second tab");
    await Bun.sleep(1_000);
  };

  const windowsOver = ({ lease, time, watch }: Pick<AccountEngine, "lease" | "time" | "watch">) => ({
    window: async (account: string, origin: string) => {
      const scope = Scope.makeUnsafe();
      const exit = await Effect.runPromiseExit(Effect.provideService(Scope.provide(lease.window(account, origin), scope), Clock.Clock, time.clock));
      return { opened: Exit.isSuccess(exit) ? exit.value : undefined, refused: Option.getOrUndefined(Option.map(Exit.findErrorOption(exit), ({ _tag }) => _tag)), close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
    },
    signInPage: () => {
      const generation = lastOf(watch.watched());
      const page = generation.made.at(-1);
      if (page === undefined) throw new Error("The lease opened no page.");
      return { generation, page };
    },
  });

  const settles = async (holds: () => Promise<boolean>, what: string) => {
    const deadline = Date.now() + 15_000;
    while (!(await holds().catch(() => false))) {
      if (Date.now() > deadline) throw new Error(`${what} did not happen within 15 s.`);
      await Bun.sleep(50);
    }
  };

  const requestsAt = (site: FixtureSite["Service"], operation: "page" | "session" | "status") => Effect.runPromise(Effect.map(site.count(operation), ({ requests }) => requests));

  const signInAt = async (site: FixtureSite["Service"], { generation, page }: { readonly generation: Watched; readonly page: string }) => {
    await settles(async () => (await evaluateIn(generation, page, "location.origin")) === site.origin, "The page of the sign-in window");
    await evaluateIn(generation, page, `fetch("/open/sign-in").then(({ status }) => status)`);
  };

  const sessionInWindow = async (site: FixtureSite["Service"], { generation, page }: { readonly generation: Watched; readonly page: string }, account = "a") => {
    await settles(async () => (await evaluateIn(generation, page, "location.origin")) === site.origin, "The page of the sign-in window");
    await evaluateIn(generation, page, `fetch(${JSON.stringify(`${site.origin}/session`)}, { method: "POST", mode: "no-cors", credentials: "include", body: JSON.stringify({ account: ${JSON.stringify(account)} }) }).then(({ type }) => type)`);
  };

  const signInFromAway = async (site: FixtureSite["Service"], { generation, page }: { readonly generation: Watched; readonly page: string }) => {
    await settles(async () => (await evaluateIn(generation, page, "location.origin")) === site.secondOrigin, "The page on the other origin");
    await evaluateIn(generation, page, `fetch(${JSON.stringify(`${site.origin}/open/sign-in`)}, { mode: "no-cors", credentials: "include" }).then(({ type }) => type)`);
  };

  const signedInWindow = async ({ window, signInPage }: ReturnType<typeof windowsOver>, site: FixtureSite["Service"]) => {
    const { close } = await window("a", site.origin);
    const signedIn = signInPage();
    await sessionInWindow(site, signedIn);
    return { close, signedIn };
  };

  const popupIn = async ({ generation, page }: { readonly generation: Watched; readonly page: string }) => {
    const clickable = (targetId: string, path: string) => async () => (await evaluateIn(generation, targetId, `document.readyState === "complete" && location.pathname === ${JSON.stringify(path)}`)) === true;
    await evaluateIn(generation, page, `void (location.href = "/open/connect")`);
    await settles(clickable(page, "/open/connect"), "The page with the popup sign-in");
    await evaluateIn(generation, page, `document.querySelector("button").click()`);
    await settles(async () => (await pagesIn(generation)).length === 2, "The popup");
    const popup = (await pagesIn(generation)).find((targetId) => targetId !== page) ?? "";
    await settles(clickable(popup, "/open/connect/popup"), "The page in the popup");
    return popup;
  };

  const finishIn = async (generation: Watched, popup: string) => {
    await evaluateIn(generation, popup, `setTimeout(() => document.querySelector("button").click(), 0)`);
    await settles(async () => !(await pagesIn(generation)).includes(popup), "The end of the popup");
  };

  test("shows one window of a on the screen of the user, refuses a second one, and leaves no window after the end of the scope, with a second tab open in it", async () => {
    const observed = await using([enrolled("a")], async ({ watch, window, signInPage }, site) => {
      const { during, first, pid, page, second } = await onScreen(async ({ mostOf }) => {
        const first = await window("a", site.origin);
        const { generation, page } = signInPage();
        await settles(async () => (await evaluateIn(generation, page, `document.readyState === "complete" && location.origin`)) === site.origin, "The page of the sign-in window");
        await evaluateIn(generation, page, `open("/next") !== null`);
        await settles(async () => (await pagesIn(generation)).length === 2, "The second tab");
        await Bun.sleep(1_000);
        const second = await window("a", site.origin);
        await second.close();
        return { during: await mostOf(generation.pid), first, pid: generation.pid, page, second: second.refused };
      });
      await first.close();
      await leavesScreen(pid);
      const after = await onScreen(async ({ windowsOf }) => {
        await Bun.sleep(1_000);
        return windowsOf(pid);
      });
      const ended = first.opened === undefined ? "refused" : await Effect.runPromise(Effect.timeoutOption(first.opened.ended, Duration.seconds(5)));
      return { during, second, after, ended, unexplained: unexplainedPages(watch.watched(), [page]) };
    });
    expect(observed).toEqual({ during: 1, second: "WindowOpen", after: [], ended: Option.some("scopeClosed"), unexplained: [] });
  }, 120_000);

  test("a sign-in in the window of a, which was signed out, reaches the next whoami, with no window on the screen of the user during that read", async () => {
    const observed = await using([enrolled("a")], async ({ watch, window, signInPage, whoami }, site) => {
      const before = await whoami();
      const { close } = await window("a", site.origin);
      const opened = signInPage();
      await signInAt(site, opened);
      await close();
      await leavesScreen(opened.generation.pid);
      const read = await onScreen(async ({ windowsOf }) => {
        const answer = await whoami();
        const [generation] = watch.watched().slice(-1);
        return { answer, windows: await windowsOf(generation?.pid ?? 0) };
      });
      return { before, read, unexplained: unexplainedPages(watch.watched(), [opened.page]) };
    });
    expect(observed).toEqual({ before: { error: "SignedOut" }, read: { answer: { id: "a" }, windows: [] }, unexplained: [] });
  }, 120_000);

  test("refuses the window of the anonymous open-1 with NoSignIn, no window on the screen of the user and no request at the site", async () => {
    const observed = await using([enrolledOpen("open-1")], async ({ watch, window }, site) =>
      onScreen(async ({ windowsOf }) => {
        const { refused, close } = await window("open-1", site.origin);
        await Bun.sleep(1_000);
        const windows = await windowsOf(process.platform === "darwin" ? (watch.watched()[0]?.pid ?? 0) : process.pid);
        const requests = [await requestsAt(site, "page"), await requestsAt(site, "status")];
        await close();
        return { refused, windows, requests };
      }),
    );
    expect(observed).toEqual({ refused: "NoSignIn", windows: [], requests: [0, 0] });
  }, 120_000);

  test("a read of a during its sign-in window ends with SessionUnavailable and no request at the site, leaves the window open, and the first read after the end of the scope returns a", async () => {
    const observed = await using([enrolled("a")], async ({ window, signInPage, whoami }, site) => {
      const { close } = await window("a", site.origin);
      const opened = signInPage();
      await signInAt(site, opened);
      const before = await requestsAt(site, "session");
      const during = await whoami();
      const requests = (await requestsAt(site, "session")) - before;
      const open = await stillOpen(opened);
      await close();
      return { during, asked: requests > 0, open, after: await whoami() };
    });
    expect(observed).toEqual({ during: { error: "SessionUnavailable" }, asked: false, open: true, after: { id: "a" } });
  }, 120_000);

  test("a page in the window of a opens its sign-in as a popup, the popup signs in and closes, the page shows Ada, and whoami returns a after the end of the scope", async () => {
    const observed = await using([enrolled("a")], async ({ watch, window, signInPage, whoami }, site) => {
      const { close } = await window("a", site.origin);
      const { generation, page } = signInPage();
      await settles(async () => (await evaluateIn(generation, page, "location.origin")) === site.origin, "The page of the sign-in window");
      await popupIn({ generation, page })
        .then((popup) => finishIn(generation, popup))
        .catch(() => undefined);
      const shown = () => evaluateIn(generation, page, `document.querySelector("#viewer").textContent`).catch(() => "no page");
      await until(async () => (await shown()) === "Ada", 1_000);
      const viewer = await shown();
      await close();
      return { viewer, answer: await whoami(), unexplained: unexplainedPages(watch.watched(), [page]) };
    });
    expect(observed).toEqual({ viewer: "Ada", answer: { id: "a" }, unexplained: [] });
  }, 120_000);

  test("a person who signs in and closes the window of a themselves ends it as personClosed, and whoami returns a while the caller still holds the scope", async () => {
    const observed = await using([enrolled("a")], async ({ window, signInPage, whoami }, site) => {
      const { opened, close } = await window("a", site.origin);
      const { generation, page } = signInPage();
      await signInAt(site, { generation, page });
      await closeByPerson(generation, page);
      const ended = opened === undefined ? "refused" : await Effect.runPromise(Effect.timeoutOption(opened.ended, Duration.seconds(30)));
      const answer = await whoami();
      await close();
      return { ended, answer, after: await whoami() };
    });
    expect(observed).toEqual({ ended: Option.some("personClosed"), answer: { id: "a" }, after: { id: "a" } });
  }, 120_000);

  const silentAbout = (pages: { silent: boolean }): Parameters<typeof watching>[0] => (_, chrome) => (method, params, sessionId, within) =>
    Effect.suspend(() => (pages.silent && method === "Target.getTargets" ? Effect.fail(new NoAnswer({ method })) : chrome.call(method, params, sessionId, within)));

  test("the window of a that a person closes ends as personClosed, also when Chrome answers the question for its pages only seconds later", async () => {
    const pages = { silent: false };
    const observed = await using(
      [enrolled("a")],
      async ({ window, signInPage, whoami }, site) => {
        const { opened, close } = await window("a", site.origin);
        const { generation, page } = signInPage();
        await signInAt(site, { generation, page });
        pages.silent = true;
        await closeByPerson(generation, page);
        await settles(async () => !(await stillOpen({ generation, page })), "The end of the page");
        await Bun.sleep(3_000);
        pages.silent = false;
        const ended = opened === undefined ? "refused" : await Effect.runPromise(Effect.timeoutOption(opened.ended, Duration.seconds(10)));
        const answer = await whoami();
        await close();
        return { ended, answer };
      },
      silentAbout(pages),
    );
    expect(observed).toEqual({ ended: Option.some("personClosed"), answer: { id: "a" } });
  }, 120_000);

  test("a page that opens before Chrome answers the question for the pages of the window of a keeps the window, and its end is the end of the window", async () => {
    const pages = { silent: false };
    const observed = await using(
      [enrolled("a")],
      async ({ window, signInPage }, site) => {
        const { opened, close } = await window("a", site.origin);
        const { generation, page } = signInPage();
        await opensAt(site, generation, page);
        const ended = opened?.ended ?? Effect.die(new Error("The lease opened no window."));
        pages.silent = true;
        await Effect.runPromise(generation.chrome.call("Target.closeTarget", { targetId: page }));
        await settles(async () => !(await stillOpen({ generation, page })), "The end of the page");
        const { targetId } = Schema.decodeUnknownSync(Created)(await Effect.runPromise(generation.chrome.call("Target.createTarget", { url: `${site.origin}/`, newWindow: true })));
        pages.silent = false;
        const early = await Effect.runPromise(Effect.timeoutOption(ended, Duration.seconds(3)));
        const kept = await stillOpen({ generation, page: targetId });
        await Effect.runPromise(generation.chrome.call("Target.closeTarget", { targetId }));
        const late = await Effect.runPromise(Effect.timeoutOption(ended, Duration.seconds(30)));
        await close();
        return { early, kept, late };
      },
      silentAbout(pages),
    );
    expect(observed).toEqual({ early: Option.none(), kept: true, late: Option.some("personClosed") });
  }, 120_000);

  const windowOf = async ({ chrome }: Watched, targetId: string) => {
    const { windowId, bounds } = Schema.decodeUnknownSync(BrowserWindow)(await Effect.runPromise(chrome.call("Browser.getWindowForTarget", { targetId })));
    return { minimized: bounds.windowState === "minimized", minimize: () => Effect.runPromise(chrome.call("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } })) };
  };

  const opensAt = (site: FixtureSite["Service"], generation: Watched, page: string) => settles(async () => (await evaluateIn(generation, page, "location.origin")) === site.origin, "The page of the sign-in window");

  const activated = ({ chrome }: Watched, targetId: string) => Effect.runPromise(chrome.call("Target.activateTarget", { targetId }));

  const belongsTo = (front: string, { pid }: { readonly pid: number }) => (process.platform === "linux" ? front !== "" : front.endsWith(`:${pid}`));

  const clickedApp = async (heir?: number) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../../../packages/browser/test/other-app-win32.ts"), ...(heir === undefined ? [] : [String(heir)])], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    children.push(child);
    const { value } = await child.stdout.getReader().read();
    expect(JSON.parse(new TextDecoder().decode(value))).toEqual({ front: true, allowed: heir !== undefined });
    return child;
  };

  const inFront = async ({ generation, page }: { readonly generation: Watched; readonly page: string }, site: FixtureSite["Service"], look: () => string, besides = "") => {
    await opensAt(site, generation, page);
    await until(() => {
      const front = look();
      return belongsTo(front, generation) && front !== besides;
    }, 1_000);
    if (process.platform === "win32" && !belongsTo(look(), generation)) {
      await clickedApp(generation.pid);
      await activated(generation, page);
    }
    let front = "";
    await settles(async () => {
      front = look();
      return belongsTo(front, generation) && front !== besides;
    }, "The window in front");
    return front;
  };

  for (const hidden of ["minimized", "behind the window of b"]) {
    test.skipIf(process.platform === "win32" && hidden !== "minimized")(`raise brings the window of a that is ${hidden} to the front, and opens nothing after the end of the scope`, async () => {
      const observed = await using([enrolled("a"), enrolled("b")], async ({ window, signInPage }, site) => {
        const look = await frontWindow();
        const { opened, close } = await window("a", site.origin);
        const { generation, page } = signInPage();
        const front = await inFront({ generation, page }, site, look);
        const state = async () => ({ minimized: (await windowOf(generation, page)).minimized, front: look() === front });
        const raise = () => Effect.runPromise(opened?.raise ?? Effect.void);
        let uncover = async () => {};
        if (hidden === "minimized") await (await windowOf(generation, page)).minimize();
        else {
          uncover = (await window("b", site.origin)).close;
          await inFront(signInPage(), site, look, front);
        }
        const shown = async () => {
          const { minimized, front } = await state();
          return !minimized && front;
        };
        await until(async () => !(await shown()), 1_000);
        const before = await state();
        await raise();
        await until(shown, 1_500);
        const after = await state();
        await close();
        await leavesScreen(generation.pid);
        await raise();
        const left = await onScreen(async ({ windowsOf }) => {
          await Bun.sleep(1_000);
          return windowsOf(generation.pid);
        });
        await uncover();
        return { hidden: before.minimized || !before.front, after, left };
      });
      expect(observed).toEqual({ hidden: true, after: { minimized: false, front: true }, left: [] });
    }, 120_000);
  }

  const windowBehindApps = async (site: FixtureSite["Service"], { window, signInPage }: ReturnType<typeof windowsOver>) => {
    const look = await frontWindow();
    const { opened, close } = await window("a", site.origin);
    const { generation, page } = signInPage();
    await opensAt(site, generation, page);
    const raisedOver = async (other: { readonly pid: number }) => {
      await Effect.runPromise(opened?.raise ?? Effect.void);
      await until(() => belongsTo(look(), generation), 1_500);
      const front = look();
      return belongsTo(front, generation) ? "the window of a" : belongsTo(front, other) ? "the other app" : front;
    };
    return { generation, page, raisedOver, close };
  };

  test.skipIf(process.platform !== "win32")("raise leaves the window of a behind another app that the person clicked, and brings it to the front once that app has given its right to the engine", async () => {
    const observed = await using([enrolled("a")], async (engine, site) => {
      const { raisedOver, close } = await windowBehindApps(site, engine);
      const withoutRight = await raisedOver(await clickedApp());
      const withRight = await raisedOver(await clickedApp(process.pid));
      await close();
      return { withoutRight, withRight };
    });
    expect(observed).toEqual({ withoutRight: "the other app", withRight: "the window of a" });
  }, 120_000);

  test.skipIf(process.platform !== "win32")("raise brings the minimized window of a to the front of another app that the person clicked and that gave the engine no right", async () => {
    const { allowForeground } = await import("../../../packages/browser/windows.ts");
    const observed = await using([enrolled("a")], async (engine, site) => {
      const { generation, page, raisedOver, close } = await windowBehindApps(site, engine);
      await (await windowOf(generation, page)).minimize();
      await until(async () => (await windowOf(generation, page)).minimized, 1_000);
      const other = await clickedApp();
      const right = allowForeground(generation.pid);
      const front = await raisedOver(other);
      const { minimized } = await windowOf(generation, page);
      await close();
      return { right, front, minimized };
    });
    expect(observed).toEqual({ right: false, front: "the window of a", minimized: false });
  }, 120_000);

  test("raise brings the sign-in popup of the window of a to the front of its page, and the page itself after the popup has signed in and closed", async () => {
    const observed = await using([enrolled("a")], async ({ window, signInPage }, site) => {
      const look = await frontWindow();
      const { opened, close } = await window("a", site.origin);
      const { generation, page } = signInPage();
      const main = await inFront({ generation, page }, site, look);
      const raise = () => Effect.runPromise(opened?.raise ?? Effect.void);
      const popup = await popupIn({ generation, page });
      const signIn = await inFront({ generation, page: popup }, site, look, main);
      await activated(generation, page);
      await until(() => look() === main, 1_500);
      const behind = look() === main;
      await raise();
      await until(() => look() === signIn, 1_500);
      const withPopup = look();
      await finishIn(generation, popup);
      await (await windowOf(generation, page)).minimize();
      await until(() => look() !== main, 1_000);
      const minimized = look() !== main;
      await raise();
      await until(() => look() === main, 1_500);
      const afterPopup = look();
      await close();
      const named = (front: string) => (front === signIn ? "popup" : front === main ? "page" : front);
      return { behind, withPopup: named(withPopup), minimized, afterPopup: named(afterPopup) };
    });
    expect(observed).toEqual({ behind: true, withPopup: "popup", minimized: true, afterPopup: "page" });
  }, 120_000);

  test("a read of a and a read of b leave the window of b in front of the window of a", async () => {
    const observed = await using([enrolled("a"), enrolled("b")], async ({ window, signInPage, whoami }, site) => {
      const look = await frontWindow();
      const first = await window("a", site.origin);
      const front = await inFront(signInPage(), site, look);
      const second = await window("b", site.origin);
      const covering = await inFront(signInPage(), site, look, front);
      const keptAfter = async (account: string) => {
        await whoami(account);
        await Bun.sleep(1_500);
        return look() === covering;
      };
      const kept = { a: await keptAfter("a"), b: await keptAfter("b") };
      await second.close();
      await first.close();
      return kept;
    });
    expect(observed).toEqual({ a: true, b: true });
  }, 120_000);

  test("the first read of b leaves the window of a in front, shows none of its own and leaves no empty page open", async () => {
    const observed = await using([enrolled("a"), enrolled("b")], async ({ watch, window, signInPage, whoami }, site) => {
      const look = await frontWindow();
      const { close } = await window("a", site.origin);
      const front = await inFront(signInPage(), site, look);
      const seen = await onScreen(async ({ windowsOf }) => {
        const answer = await whoami("b");
        await Bun.sleep(1_500);
        const reader = watch.watched().find(({ account }) => account === "b");
        if (reader === undefined) throw new Error("No Chrome reads for b.");
        return { answer, isKept: look() === front, windows: await windowsOf(reader.pid), empty: await emptyPagesIn(reader) };
      });
      await close();
      return seen;
    });
    expect(observed).toEqual({ answer: { id: "b" }, isKept: true, windows: [], empty: { opened: true, left: 0 } });
  }, 120_000);

  test("a Chrome that dies with the window of a open ends it as chromeEnded, and the next whoami gets its answer from a new Chrome", async () => {
    const observed = await using([enrolled("a")], async ({ window, signInPage, whoami }, site) => {
      const { opened, close } = await window("a", site.origin);
      const { generation } = signInPage();
      process.kill(process.platform === "win32" ? generation.pid : -generation.pid, "SIGKILL");
      const ended = opened === undefined ? "refused" : await Effect.runPromise(Effect.timeoutOption(opened.ended, Duration.seconds(30)));
      const answer = await whoami();
      await close();
      return { ended, answer };
    });
    expect(observed).toEqual({ ended: Option.some("chromeEnded"), answer: { error: "SignedOut" } });
  }, 120_000);

  for (const [end, finish] of Object.entries({
    "the end of the scope": async ({ close }: { readonly close: () => Promise<void> }) => close(),
    "the person closes the last page": async ({ close, generation, page, ended }: { readonly close: () => Promise<void>; readonly generation: Watched; readonly page: string; readonly ended: Effect.Effect<unknown> }) => {
      await closeByPerson(generation, page);
      await Effect.runPromise(Effect.timeoutOption(ended, Duration.seconds(30)));
      await close();
    },
  })) {
    test(`a sign-in without expiry in the window of a lasts after ${end} and after a restart of the engine, and only the sign-in window shows on the screen of the user`, async () => {
      const observed = await using([enrolled("a")], async (engine, site) => {
        const { opened, close, shown, signedIn } = await onScreen(async ({ mostOf }) => {
          const { opened, close } = await engine.window("a", site.origin);
          const signedIn = engine.signInPage();
          await sessionInWindow(site, signedIn);
          await Bun.sleep(1_000);
          const shown = [];
          for (const { pid } of engine.watch.watched()) shown.push(await mostOf(pid));
          return { opened, close, shown, signedIn };
        });
        await finish({ close, ...signedIn, ended: opened?.ended ?? Effect.void });
        await leavesScreen(signedIn.generation.pid);
        const moved = await readUnseen(engine);
        return { shown, moved, restarted: await restarted(engine, readUnseen) };
      });
      const read = { answer: { id: "a" }, windows: [] };
      expect(observed).toEqual({ shown: setsStartup ? [0, 1] : [1], moved: read, restarted: read });
    }, 120_000);
  }

  test("a second tab that was open in the window of a loads again neither after the end of the scope nor after a restart of the engine", async () => {
    const observed = await using([enrolled("a")], async (engine, site) => {
      const reopened = async (over: typeof engine, explained: ReadonlyArray<string>) => {
        const read = await readUnseen(over);
        const { close } = await over.window("a", site.origin);
        const { page } = over.signInPage();
        await Bun.sleep(2_000);
        await close();
        return { read, unexplained: unexplainedPages(over.watch.watched(), [...explained, page]) };
      };
      const { close, signedIn } = await signedInWindow(engine, site);
      const settings = setsStartup ? [] : [await continueWhereLeft(signedIn.generation)];
      await oldPageIn(site, signedIn);
      await close();
      await leavesScreen(signedIn.generation.pid);
      const moved = await reopened(engine, [signedIn.page, ...settings]);
      const next = await restarted(engine, (successor) => reopened(successor, []));
      return { moved, next, loads: await requestsAt(site, "status") };
    });
    const clean = { read: { answer: { id: "a" }, windows: [] }, unexplained: [] };
    expect(observed).toEqual({ moved: clean, next: clean, loads: 1 });
  }, 120_000);

  test("a sign-in without expiry in the window of a that is open when the engine stops lasts after the restart, and no page of that window loads again", async () => {
    const observed = await using([enrolled("a")], async (engine, site) => {
      const { signedIn } = await signedInWindow(engine, site);
      if (!setsStartup) await continueWhereLeft(signedIn.generation);
      await oldPageIn(site, signedIn);
      const next = await restarted(engine, async (successor) => {
        const read = await readUnseen(successor);
        await Bun.sleep(2_000);
        return { read, unexplained: unexplainedPages(successor.watch.watched(), []) };
      });
      return { next, stopped: engine.watch.watched().every(({ stopped }) => stopped), loads: await requestsAt(site, "status") };
    });
    expect(observed).toEqual({ next: { read: { answer: { id: "a" }, windows: [] }, unexplained: [] }, stopped: true, loads: 1 });
  }, 120_000);

  const closedPage = async (closing: { readonly generation: Watched; readonly page: string }) => {
    await Effect.runPromise(closing.generation.chrome.call("Target.closeTarget", { targetId: closing.page }));
    await settles(async () => !(await stillOpen(closing)), "The end of the page");
    await Bun.sleep(1_000);
  };

  const otherProfileUsedLast = async (engine: AccountEngine & ReturnType<typeof windowsOver>, site: FixtureSite["Service"]) => {
    const { close, signedIn } = await signedInWindow(engine, site);
    const { executable } = await Effect.runPromise(locate);
    const known = await pagesIn(signedIn.generation);
    children.push(Bun.spawn([executable, `--user-data-dir=${accountLayout(engine.root, "a").profile}`, "--profile-directory=Profile 1", "--no-first-run", "--no-default-browser-check", `${site.origin}/`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }));
    const added = async () => (await pagesIn(signedIn.generation)).find((targetId) => !known.includes(targetId));
    await settles(async () => (await added()) !== undefined, "The window of the second profile");
    const other = { generation: signedIn.generation, page: (await added()) ?? "" };
    await sessionInWindow(site, other, "b");
    await closedPage(signedIn);
    await close();
  };

  test("a second Chrome profile that the person added in the window of a, signed in as b and used last leaves the reads with a, also after a restart of the engine", async () => {
    const observed = await using([enrolled("a")], async (engine, site) => {
      await otherProfileUsedLast(engine, site);
      const before = await Effect.runPromise(site.requestsOf("b"));
      const moved = await engine.whoami();
      const next = await restarted(engine, ({ whoami }) => whoami());
      return { moved, next, asB: (await Effect.runPromise(site.requestsOf("b"))) - before };
    });
    expect(observed).toEqual({ moved: { id: "a" }, next: { id: "a" }, asB: 0 });
  }, 120_000);

  const signedOutIn = async (engine: AccountEngine, reader: Watched) => {
    await evaluateIn(reader, reader.made[0] ?? "", `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`);
    return engine.whoami();
  };

  const readerBeforeWindow = async (engine: AccountEngine & ReturnType<typeof windowsOver>, site: FixtureSite["Service"]) => {
    await (await signedInWindow(engine, site)).close();
    await engine.whoami();
    return lastOf(engine.watch.watched());
  };

  test("while the window of a is open, a whoami of a ends with SessionUnavailable and no request at the site, b answers, and a sign-in as a there reaches the next whoami", async () => {
    const observed = await using(
      [enrolled("a"), enrolled("b")],
      async (engine, site) => {
        const reader = await readerBeforeWindow(engine, site);
        const ended = await signedOutIn(engine, reader);
        const { refused, close } = await engine.window("a", site.origin);
        if (refused !== undefined) return { ended, refused };
        const signedIn = engine.signInPage();
        await sessionInWindow(site, signedIn);
        const before = await requestsAt(site, "session");
        const during = await engine.whoami();
        const asked = (await requestsAt(site, "session")) - before;
        const other = await engine.whoami("b");
        await close();
        return { ended, successor: signedIn.generation.pid !== reader.pid, during, asked, other, answer: await engine.whoami(), alone: engine.watch.watched().every(({ alone }) => alone) };
      },
    );
    expect(observed).toEqual({ ended: { error: "SignedOut" }, successor: true, during: { error: "SessionUnavailable" }, asked: 0, other: { id: "b" }, answer: { id: "a" }, alone: true });
  }, 120_000);

  const sendClaims = async ({ root }: AccountEngine) => (await withJournal(root, "retained", (journal) => journal.claims)).filter(({ operation }) => operation === "sendMessage").map(({ state, outcome }) => ({ state, outcome }));

  const sentOf = async (engine: AccountEngine, site: FixtureSite["Service"], answer: unknown) => ({
    answered: typeof answer === "object" && answer !== null && !("error" in answer),
    requests: (await Effect.runPromise(site.count("send"))).requests,
    outcomes: (await sendClaims(engine)).map(({ outcome }) => outcome),
  });

  test("a send_message that the site holds when the window of a is asked for gets the answer of the site and stays committed in the journal, and the window opens after it", async () => {
    const observed = await using(
      [enrolled("a")],
      async (engine, site) => {
        const reader = await readerBeforeWindow(engine, site);
        const hold = await Effect.runPromise(site.hold("send", "before"));
        const sent = engine.send();
        await Effect.runPromise(hold.reached);
        let open = false;
        const opening = engine.window("a", site.origin).finally(() => {
          open = true;
        });
        await Bun.sleep(5_000);
        const early = open;
        await Effect.runPromise(hold.release);
        const answer = await sent;
        const { refused, close } = await opening;
        const successor = engine.signInPage().generation.pid !== reader.pid;
        await close();
        return { early, refused, successor, ...(await sentOf(engine, site, answer)) };
      },
    );
    expect(observed).toEqual({ early: false, answered: true, refused: undefined, successor: true, requests: 1, outcomes: ["committed"] });
  }, 120_000);

  test("a window of a that the caller cancels while it waits for a send_message leaves the send committed, the next read of a answers in the same Chrome beside the send, and the next window opens in a new Chrome", async () => {
    const observed = await using(
      [enrolled("a")],
      async (engine, site) => {
        const reader = await readerBeforeWindow(engine, site);
        const hold = await Effect.runPromise(site.hold("send", "before"));
        const sent = engine.send();
        await Effect.runPromise(hold.reached);
        const scope = Scope.makeUnsafe();
        const opening = Effect.runPromiseExit(Scope.provide(engine.lease.window("a", site.origin), scope));
        await settles(async () => Reflect.get(Object(await engine.whoami()), "error") === "SessionUnavailable", "The wait for the send_message");
        await Effect.runPromise(Scope.close(scope, Exit.void));
        const opened = Exit.isSuccess(await opening);
        const reading = engine.whoami();
        const beside = await Promise.race([reading, Bun.sleep(5_000).then(() => "waits")]);
        await Effect.runPromise(hold.release);
        const answer = await sent;
        const next = await reading;
        const last = lastOf(engine.watch.watched());
        const { refused, close } = await engine.window("a", site.origin);
        const successor = engine.signInPage().generation.pid !== last.pid;
        await close();
        return { opened, beside, next, same: last.pid === reader.pid, refused, successor, ...(await sentOf(engine, site, answer)) };
      },
    );
    expect(observed).toEqual({ opened: false, beside: { id: "a" }, next: { id: "a" }, same: true, refused: undefined, successor: true, answered: true, requests: 1, outcomes: ["committed"] });
  }, 120_000);

  test("a window of a that the caller cancels after the Chrome that reads has begun to end lets that Chrome end, starts none before, and the next read answers from a new Chrome", async () => {
    const root = temporary("ownmcp-browsers-");
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const ending = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const started: Array<Generation> = [];
        const endsLate: Instrument = (_, chrome) =>
          Effect.gen(function* () {
            started.push(chrome);
            if (started.length === 1) yield* Effect.addFinalizer(() => Effect.andThen(Deferred.succeed(ending, undefined), Deferred.await(released)));
            return chrome;
          });
        const context = yield* Layer.build(chromeEnrolment(root, sourceOf(["a"]), endsLate).enrolment);
        const lease = Context.get(context, AccountLease);
        const request = { account: "a", operation: "held", method: "GET", url: "/api/held", subject: { reply: ["account", "id"] } };
        const read = Effect.map(Effect.exit(Effect.scoped(Effect.flatMap(lease.leaseOf("a").acquire(site.origin, { unpaused: Effect.void }), (executor) => executor.read(request)))), outcomeOf);
        const first = yield* read;
        const scope = yield* Scope.make();
        yield* Effect.forkChild(Scope.provide(lease.window("a", site.origin), scope));
        yield* Deferred.await(ending);
        const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        const during = Option.getOrElse(yield* Effect.timeoutOption(read, "2 seconds"), () => "waits");
        yield* Effect.sleep("2 seconds");
        const running = () => started[0] !== undefined && alive(started[0].pid);
        const whileEnding = { running: running(), starts: started.length };
        yield* Deferred.succeed(released, undefined);
        yield* Fiber.join(closing);
        return { first, during, whileEnding, runningAfterwards: running(), next: yield* read, starts: started.length };
      }),
    );
    expect(observed).toEqual({ first: 200, during: "SessionUnavailable", whileEnding: { running: true, starts: 1 }, runningAfterwards: false, next: 200, starts: 2 });
  }, 120_000);

  test("a send_message still in preparation when the window of a is asked for does not delay the window, ends with SessionUnavailable, reaches the site 0 times and stays not_sent in the journal", async () => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const preparing = (method: string, params: object | undefined) => method === "Runtime.evaluate" && String(Reflect.get(params ?? {}, "expression")).includes('"send":false');
    const observed = await withEngine(
      [enrolled("a")],
      async (made, site) => {
        const engine = { ...made, ...windowsOver(made) };
        const reader = await readerBeforeWindow(engine, site);
        const sent = engine.send();
        await reached.promise;
        const opening = engine.window("a", site.origin);
        const early = await Promise.race([opening.then(({ refused }) => refused ?? "open"), Bun.sleep(30_000).then(() => "waits")]);
        release.resolve();
        const answer = await sent;
        const { close } = await opening;
        const successor = engine.signInPage().generation.pid !== reader.pid;
        await close();
        return { early, successor, answer, requests: (await Effect.runPromise(site.count("send"))).requests, claims: await sendClaims(engine) };
      },
      signedInExceptA,
      (_, chrome) => (method, params, sessionId, within) =>
        preparing(method, params)
          ? Effect.andThen(
              Effect.promise(() => {
                reached.resolve();
                return release.promise;
              }),
              chrome.call(method, params, sessionId, within),
            )
          : chrome.call(method, params, sessionId, within),
    );
    expect(observed).toEqual({ early: "open", successor: true, answer: { error: "SessionUnavailable" }, requests: 0, claims: [{ state: "released", outcome: "not_sent" }] });
  }, 120_000);

  test("a held file among the old tabs of a stops the start of Chrome with SessionUnavailable, a release 0.3 s after the start began lets the same whoami return a, and the old page never loads again", async () => {
    const observed = await using([enrolled("a")], async (engine, site) => {
      await engine.window("a", site.origin);
      const signedIn = engine.signInPage();
      await sessionInWindow(site, signedIn);
      await oldPageIn(site, signedIn);
      return restarted(engine, async (next) => {
        const { profile, generations } = accountLayout(next.root, "a");
        const startsOf = () => (existsSync(generations) ? readdirSync(generations) : []);
        const sessions = path.join(profile, "Default", "Sessions");
        const release = await heldIn(sessions);
        const refused = await next.whoami();
        const running = holdersOf(process.platform, await Effect.runPromise(processTable()), profile).holders.length;
        await release();
        const released = await next.whoami();
        await next.stop();
        const late = await restarted(next, async (last) => {
          const releaseSoon = await heldIn(sessions);
          const earlier = startsOf();
          let answered = false;
          const answer = last.whoami().finally(() => {
            answered = true;
          });
          await settles(async () => answered || startsOf().some((name) => !earlier.includes(name)), "The start of Chrome");
          await Bun.sleep(300);
          await releaseSoon();
          return answer;
        });
        return { refused, running, released, late, loads: await requestsAt(site, "status") };
      });
    });
    expect(observed).toEqual({ refused: { error: "SessionUnavailable" }, running: 0, released: { id: "a" }, late: { id: "a" }, loads: 1 });
  }, 120_000);

  const mainProcessesOf = (root: string) => {
    const { profile } = accountLayout(root, "a");
    const lists: Array<ReadonlyArray<number>> = [];
    let listing = true;
    const listed = (async () => {
      while (listing) {
        const { holders } = holdersOf(process.platform, await Effect.runPromise(processTable()), profile);
        const mains = holders.filter(({ args }) => !args?.some((arg) => arg.startsWith("--type=")));
        lists.push(mains.filter(({ parent }) => !mains.some(({ pid }) => pid === parent)).map(({ pid }) => pid));
        await Bun.sleep(20);
      }
    })();
    return async () => {
      listing = false;
      await listed;
      return lists;
    };
  };

  test("the window of a opens while the site sends the signed-out a away from its start page, a whoami in it ends with SessionUnavailable, and whoami returns a after the sign-in and the end of the scope", async () => {
    const observed = await using([enrolled("a")], async ({ time, watch, window, signInPage, whoami }, site) => {
      await Effect.runPromise(site.sendSignedOutAway);
      const before = await sentAway({ time, watch }, site, whoami);
      const { refused, close } = await window("a", site.origin);
      if (refused !== undefined) return { refused };
      const during = await whoami();
      await signInFromAway(site, signInPage());
      await close();
      return { before, during, after: await whoami(), alone: watch.watched().every(({ alone }) => alone) };
    });
    expect(observed).toEqual({ before: { error: "SessionUnavailable" }, during: { error: "SessionUnavailable" }, after: { id: "a" }, alone: true });
  }, 120_000);

  test("a call of a, a second one right after its failed start and the window of a during that second start never run two Chromes on the profile, and the window opens after the Chrome of the second call has stopped", async () => {
    const observed = await using([enrolled("a")], async ({ root, lease, time, watch, window, whoami }, site) => {
      await Effect.runPromise(site.sendSignedOutAway);
      const listed = mainProcessesOf(root);
      const call = Effect.scoped(lease.leaseOf("a").acquire(site.origin, { unpaused: Effect.void }));
      const calls = Effect.runPromiseExit(Effect.provideService(Effect.catch(call, () => call), Clock.Clock, time.clock));
      const duringSecond = async () => {
        await settles(async () => watch.watched().length === 2, "The second start of Chrome");
        return window("a", site.origin);
      };
      const { refused, close } = await sentAway({ time, watch }, site, duringSecond, 2);
      await Bun.sleep(1_000);
      const lists = await listed();
      const ended = Option.getOrUndefined(Option.map(Exit.findErrorOption(await calls), ({ _tag }) => _tag));
      const answer = await whoami();
      await close();
      return { refused, ended, answer, alone: watch.watched().every(({ alone }) => alone), most: Math.max(...lists.map(({ length }) => length)) };
    });
    expect(observed).toEqual({ refused: undefined, ended: "SessionUnavailable", answer: { error: "SessionUnavailable" }, alone: true, most: 1 });
  }, 120_000);

  test("the window of a that comes before the Chrome of a second call opens, and that call ends with SessionUnavailable and starts no Chrome", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        yield* site.sendSignedOutAway;
        const root = temporary("ownmcp-browsers-");
        yield* Effect.promise(() => seeded(root, ["a"]));
        const [watch, time, released] = [watching(), passing(), yield* Deferred.make<void>()];
        let asked = 0;
        const known = Effect.suspend(() => {
          asked += 1;
          return asked === 1 ? unreadRegistry.known : Effect.andThen(Deferred.await(released), unreadRegistry.known);
        });
        const { enrolment } = chromeEnrolment(root, sourceOf(["a"]), watch.instrument, undefined, signedInExceptA);
        const lease = Context.get(yield* Layer.build(Layer.provide(enrolment, Layer.succeed(AccountRegistry)({ ...unreadRegistry, known }))), AccountLease);
        const { window } = windowsOver({ lease, time, watch });
        const call = Effect.scoped(lease.leaseOf("a").acquire(site.origin, { unpaused: Effect.void }));
        const refusal = Effect.map(Effect.flip(call), ({ _tag }) => _tag);
        return yield* Effect.promise(async () => {
          const listed = mainProcessesOf(root);
          const { second } = await sentAway({ time, watch }, site, async () => ({
            second: Effect.runPromise(Effect.provideService(Effect.catch(call, () => refusal), Clock.Clock, time.clock)),
          }));
          await settles(async () => asked > 1, "The second call");
          const opening = window("a", site.origin);
          await settles(async () => Option.isSome(await Effect.runPromise(Effect.timeoutOption(refusal, 50))), "The refusal of a call beside the window");
          await Effect.runPromise(Deferred.succeed(released, undefined));
          const { refused, close } = await opening;
          const ended = await second;
          await Bun.sleep(1_000);
          const lists = await listed();
          await close();
          return { refused, ended, alone: watch.watched().every(({ alone }) => alone), most: Math.max(...lists.map(({ length }) => length)) };
        });
      }),
    );
    expect(observed).toEqual({ refused: undefined, ended: "SessionUnavailable", alone: true, most: 1 });
  }, 120_000);

  const closedWhileOpening = async ({ lease }: AccountEngine, site: FixtureSite["Service"], { reached, release, meanwhile }: { readonly reached: Promise<void>; readonly release: () => void; readonly meanwhile: () => Promise<unknown> }) => {
    const scope = Scope.makeUnsafe();
    const opening = Effect.runPromiseExit(Scope.provide(lease.window("a", site.origin), scope));
    await reached;
    await Effect.runPromise(Scope.close(scope, Exit.void));
    const answer = await meanwhile();
    release();
    const returned = await Promise.race([opening.then(() => true), Bun.sleep(5_000).then(() => false)]);
    await Bun.sleep(2_000);
    return { answer, returned };
  };

  test.skipIf(!setsStartup)("a scope that closes before the Chrome of the window of a starts leaves that Chrome unstarted, and a new window of a opens", async () => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holds = () => false;
    const table = Effect.andThen(
      Effect.promise(async () => {
        if (!holds()) return;
        holds = () => false;
        reached.resolve();
        await release.promise;
      }),
      processTable(),
    );
    const observed = await withEngine(
      [enrolled("a")],
      async (engine, site) => {
        const { watch, whoami } = engine;
        holds = () => watch.watched()[0]?.stopped === true;
        const { answer: before, returned } = await closedWhileOpening(engine, site, { reached: reached.promise, release: release.resolve, meanwhile: async () => watch.watched().length });
        const after = watch.watched().length;
        const next = await whoami();
        const { refused, close } = await windowsOver(engine).window("a", site.origin);
        await close();
        return { before, returned, after, next, refused };
      },
      signedInExceptA,
      undefined,
      table,
    );
    expect(observed).toEqual({ before: 1, returned: true, after: 1, next: { error: "SignedOut" }, refused: undefined });
  }, 120_000);

  test("a whoami between the claim of the window of a and the start of its Chrome ends with SessionUnavailable and starts no Chrome", async () => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holds = () => false;
    const table = Effect.andThen(
      Effect.promise(async () => {
        if (!holds()) return;
        holds = () => false;
        reached.resolve();
        await release.promise;
      }),
      processTable(),
    );
    const observed = await withEngine(
      [enrolled("a")],
      async (engine, site) => {
        const { watch, whoami } = engine;
        await whoami();
        holds = () => watch.watched()[0]?.stopped === true;
        const opening = windowsOver(engine).window("a", site.origin);
        await reached.promise;
        const before = watch.watched().length;
        const answer = await whoami();
        const started = watch.watched().length - before;
        release.resolve();
        const { refused, close } = await opening;
        await close();
        return { answer, started, refused };
      },
      signedInExceptA,
      undefined,
      table,
    );
    expect(observed).toEqual({ answer: { error: "SessionUnavailable" }, started: 0, refused: undefined });
  }, 120_000);

});

describe.skipIf(process.platform !== "linux")("the private display of an account", () => {
  const helpersOf = async (...roots: ReadonlyArray<string>) => {
    const rows = (await Effect.runPromise(processTable())).filter(({ name, args }) => (name === "Xvfb" || name === "openbox") && args?.some((arg) => roots.some((root) => arg.startsWith(accountLayout(root, "a").root))));
    chromes.push(...rows.map(({ pid }) => pid));
    return rows.toSorted((left, right) => left.pid - right.pid).map(({ pid, name }) => ({ pid, name }));
  };

  const left = (helpers: ReadonlyArray<{ readonly pid: number; readonly name: string | undefined }>) => helpers.filter(({ pid }) => alive(pid)).map(({ name }) => name);

  test("L1: a normal stop of the engine leaves no Xvfb and no openbox of a", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["a"]);
    const observed = await withSite(
      Effect.promise(async () => {
        const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
        const daemon = runDaemon(platformAt(root).place, target, undefined, chromeEnrolment(root, sourceOf(["a"])).enrolment);
        await daemon.announced;
        const { answer, helpers } = await (async () => {
          const client = await served(target);
          try {
            return { answer: structured(await client.called("whoami", { account: "a" })), helpers: await helpersOf(root) };
          } finally {
            client.close();
          }
        })().finally(daemon.stop);
        return { answer, started: helpers.map(({ name }) => name), left: left(helpers) };
      }),
    );
    expect(observed).toEqual({ answer: { id: "a" }, started: ["Xvfb", "openbox"], left: [] });
  }, 120_000);

  test("L1: an engine killed during a read of a leaves an Xvfb and an openbox, and the next engine on the same data directory under another path ends both and reads a", async () => {
    const root = temporary("ownmcp-browsers-");
    const link = path.join(temporary("ownmcp-browsers-link-"), "data");
    symlinkSync(root, link);
    await seeded(root, ["a"]);
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const sessions = () => Effect.runPromise(Effect.map(site.count("session"), ({ requests }) => requests));
        return yield* Effect.promise(async () => {
          const first = engineProcess(link, ["a"]);
          await first.logs;
          const client = await served(first.target);
          const answer = structured(await client.called("whoami", { account: "a" }));
          const helpers = await helpersOf(root, link);
          const before = await sessions();
          void client.called("whoami", { account: "a" });
          await until(async () => (await sessions()) > before, 10_000);
          first.child.kill("SIGKILL");
          await first.child.exited;
          client.close();
          const behind = left(helpers);
          const next = engineProcess(root, ["a"]);
          await next.logs;
          const successor = await served(next.target);
          const again = structured(await successor.called("whoami", { account: "a" }));
          successor.close();
          await helpersOf(root, link);
          chromes.push(recordOf(root, "a").pid);
          return { answer, behind, again, left: left(helpers) };
        });
      }),
    );
    expect(observed).toEqual({ answer: { id: "a" }, behind: ["Xvfb", "openbox"], again: { id: "a" }, left: [] });
  }, 120_000);

  test("L1: an engine killed between the start of the display of a and the start of its Chrome leaves an Xvfb and an openbox, and the next engine ends both at its start and leaves a tail on the openbox.xml of a running", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["a"]);
    const child = Bun.spawn([process.execPath, displayEntry, root, "a"], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    children.push(child);
    await child.stdout.getReader().read();
    child.kill("SIGKILL");
    await child.exited;
    const helpers = await helpersOf(root);
    const tail = Bun.spawn(["tail", "-f", path.join(accountLayout(root, "a").root, "display", "openbox.xml")], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    children.push(tail);
    const behind = left(helpers);
    const recorded = existsSync(accountLayout(root, "a").record);
    await engineProcess(root, []).logs;
    await Bun.sleep(300);
    expect({ behind, recorded, left: left(helpers), tail: tail.exitCode === null && tail.signalCode === null }).toEqual({ behind: ["Xvfb", "openbox"], recorded: false, left: [], tail: true });
  }, 60_000);

  test("L3: with a Wayland session in the environment of the engine, a read of a returns its data from documents on the 1920 x 1080 screen of the private display", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["a"]);
    const runtime = temporary("ownmcp-wayland-");
    children.push(Bun.spawn(["sway", "--config", "/dev/null"], { env: { ...process.env, XDG_RUNTIME_DIR: runtime, WLR_BACKENDS: "headless", WLR_RENDERER: "pixman" }, stdin: "ignore", stdout: "ignore", stderr: "ignore" }));
    const socket = () => readdirSync(runtime).find((name) => /^wayland-\d+$/u.test(name));
    await until(() => socket() !== undefined, 10_000);
    const session = { XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: socket() ?? "", XDG_SESSION_TYPE: "wayland" };
    const composing = session.WAYLAND_DISPLAY !== "";
    const observed = await withSite(
      Effect.promise(() =>
        withEnvironment(session, async () => {
          const watch = watching();
          const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
          const daemon = runDaemon(platformAt(root).place, target, undefined, chromeEnrolment(root, sourceOf(["a"]), watch.instrument).enrolment);
          await daemon.announced;
          try {
            const client = await served(target);
            const answer = structured(await client.called("whoami", { account: "a" }));
            client.close();
            const [generation] = watch.watched();
            if (generation === undefined) throw new Error("The lease started no Chrome for a.");
            return { answer, screens: await evaluatedIn(generation, "[screen.width, screen.height]", Schema.Array(Schema.Number)) };
          } finally {
            await daemon.stop();
          }
        }),
      ),
    );
    expect({ composing, ...observed }).toEqual({
      composing: true,
      answer: { id: "a" },
      screens: [
        [1920, 1080],
        [1920, 1080],
      ],
    });
  }, 120_000);
});

describe("the size of a page that reads on a Mac", () => {
  const Size = Schema.Array(Schema.Number);

  const sizesWith = async (intercept?: Parameters<typeof watching>[0]) => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["a"]);
    const watch = watching(intercept);
    const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
    return withSite(
      Effect.promise(async () => {
        const daemon = runDaemon(platformAt(root).place, target, undefined, chromeEnrolment(root, sourceOf(["a"]), watch.instrument).enrolment);
        await daemon.announced;
        try {
          const client = await served(target);
          const answer = structured(await client.called("whoami", { account: "a" }));
          client.close();
          const [generation] = watch.watched();
          if (generation === undefined) throw new Error("The lease started no Chrome for a.");
          const pages = await evaluatedIn(generation, "({ inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight], screen: [screen.width, screen.height] })", Schema.Struct({ inner: Size, outer: Size, screen: Size }));
          return { answer, pages };
        } finally {
          await daemon.stop();
        }
      }),
    );
  };

  const isEvaluation = Schema.is(Schema.Struct({ expression: Schema.String }));

  const withoutScreen: Parameters<typeof watching>[0] = (_, chrome) => (method, params, sessionId, within) =>
    method === "Runtime.evaluate" && isEvaluation(params) && params.expression.includes("screen") ? chrome.call(method, { ...params, expression: `((screen) => ${params.expression})({ width: 0, height: 0 })` }, sessionId, within) : chrome.call(method, params, sessionId, within);

  test.skipIf(process.platform !== "darwin")("is the size of the screen, inside and outside", async () => {
    const { answer, pages } = await sizesWith();
    expect({ answer, pages }).toEqual({ answer: { id: "a" }, pages: pages.map(({ screen }) => ({ inner: screen, outer: screen, screen })) });
    expect(pages).toHaveLength(2);
  }, 120_000);

  test.skipIf(process.platform !== "darwin")("is 1280 x 720 when the page sees no screen", async () => {
    const { answer, pages } = await sizesWith(withoutScreen);
    expect({ answer, pages: pages.map(({ inner, outer }) => ({ inner, outer })) }).toEqual({ answer: { id: "a" }, pages: Array.from({ length: 2 }, () => ({ inner: [1280, 720], outer: [1280, 720] })) });
  }, 120_000);
});

describe("an account that rests or leaves", () => {
  const leased = (site: FixtureSite["Service"], hold: (launch: number) => Effect.Effect<void> = () => Effect.void) =>
    Effect.gen(function* () {
      const started: Array<{ readonly account: string; readonly pid: number }> = [];
      const instrument: Instrument = (account, chrome) =>
        Effect.gen(function* () {
          started.push({ account, pid: chrome.pid });
          if (account === "a") yield* hold(started.filter((launch) => launch.account === "a").length);
          return chrome;
        });
      const source = sourceOf(["a", "b"]);
      const lease = Context.get(yield* Layer.build(chromeEnrolment(temporary("ownmcp-browsers-"), source, instrument).enrolment), AccountLease);
      const read = (account: string) =>
        Effect.map(
          Effect.exit(Effect.scoped(Effect.flatMap(lease.leaseOf(account).acquire(site.origin, { unpaused: Effect.void }), (executor) => executor.read({ account, operation: "held", method: "GET", url: "/api/held", subject: { reply: ["account", "id"] } })))),
          outcomeOf,
        );
      const running = (account: string) => started.some((launch) => launch.account === account && alive(launch.pid));
      const gone = SubscriptionRef.update(source, (rows) => rows.filter(({ account }) => account !== "a"));
      const pausing = (paused: boolean) => SubscriptionRef.update(source, (rows) => rows.map((row) => (row.account === "a" ? { ...row, paused } : row)));
      const endsSoon = Effect.map(Effect.promise(() => until(() => !running("a"), 10_000)), () => !running("a"));
      return { lease, read, running, gone, pausing, endsSoon, starts: () => started.filter(({ account }) => account === "a").length };
    });

  test("a rest ends the Chrome of a paused a alone, the next read of a starts a new one, a rest that a resume overtakes leaves it, and one beside the sign-in window of a ends the Chrome of a once the window closes", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, read, running, pausing, endsSoon, starts } = yield* leased(site);
        const first = [yield* read("a"), yield* read("b")];
        yield* pausing(true);
        yield* lease.rest("a");
        const resting = { a: running("a"), b: running("b"), starts: starts() };
        yield* pausing(false);
        const next = { read: yield* read("a"), starts: starts() };
        yield* lease.rest("a");
        const resumed = running("a");
        const scope = yield* Scope.make();
        const window = yield* Scope.provide(lease.window("a", site.origin), scope);
        yield* pausing(true);
        yield* lease.rest("a");
        const beside = { running: running("a"), ended: Option.isSome(yield* Effect.timeoutOption(window.ended, "1 second")) };
        yield* Scope.close(scope, Exit.void);
        return { first, resting, next, resumed, beside, closed: yield* endsSoon };
      }),
    );
    expect(observed).toEqual({ first: [200, 200], resting: { a: false, b: true, starts: 1 }, next: { read: 200, starts: 2 }, resumed: true, beside: { running: true, ended: false }, closed: true });
  }, 120_000);

  test("a pause and a resume beside the open sign-in window of a leave its reads and its Chrome as they are without them", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, read, running, pausing, starts } = yield* leased(site);
        yield* read("a");
        const scope = yield* Scope.make();
        yield* Scope.provide(lease.window("a", site.origin), scope);
        const opened = starts();
        const before = yield* read("a");
        yield* pausing(true);
        yield* lease.rest("a");
        yield* pausing(false);
        const after = yield* read("a");
        yield* Effect.sleep("2 seconds");
        const kept = running("a") && starts() === opened;
        yield* Scope.close(scope, Exit.void);
        return { before, after, kept };
      }),
    );
    expect(observed).toEqual({ before: "SessionUnavailable", after: "SessionUnavailable", kept: true });
  }, 120_000);

  test("a Chrome that starts for a paused a ends after its work, for the question who is signed in and for a sign-in window, and stays for the question once a is resumed", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, running, pausing, endsSoon, starts } = yield* leased(site);
        yield* pausing(true);
        const asked = [(yield* lease.identify("a")).size > 0, yield* endsSoon, starts()];
        const scope = yield* Scope.make();
        yield* Scope.provide(lease.window("a", site.origin), scope);
        const opened = running("a");
        yield* Scope.close(scope, Exit.void);
        const closed = yield* endsSoon;
        yield* pausing(false);
        yield* lease.identify("a");
        yield* Effect.sleep("2 seconds");
        return { asked, opened, closed, resumed: running("a") };
      }),
    );
    expect(observed).toEqual({ asked: [true, true, 1], opened: true, closed: true, resumed: true });
  }, 120_000);

  test("a rest waits for a request that still runs, which gets its answer, and then ends the Chrome of a", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, read, running, pausing } = yield* leased(site);
        const hold = yield* site.hold("held", "before");
        const reading = yield* Effect.forkChild(read("a"));
        yield* hold.reached;
        yield* pausing(true);
        const resting = yield* Effect.forkChild(lease.rest("a"));
        yield* Effect.sleep("1 second");
        const early = { running: running("a"), rested: resting.pollUnsafe() !== undefined };
        yield* hold.release;
        const answer = yield* Fiber.join(reading);
        yield* Fiber.join(resting);
        return { early, answer, after: running("a") };
      }),
    );
    expect(observed).toEqual({ early: { running: true, rested: false }, answer: 200, after: false });
  }, 120_000);

  test.skipIf(process.platform === "win32")("a send_message in the pipe of a held Chrome when its account is disconnected ends with OutcomeUnknown and stays maybe_committed, also when that Chrome goes on", async () => {
    const root = temporary("ownmcp-browsers-");
    const [account = ""] = await joinedIn(root, 1);
    grantedIn(root, { [account]: "readWrite" });
    const sending = Promise.withResolvers<number>();
    const carriesText = (params: object = {}) => ['"send":true', "in the pipe"].every((part) => String(Reflect.get(params, "expression")).includes(part));
    const watch = watching((_, chrome) => (method, params, ...rest) =>
      Effect.suspend(() => {
        if (method === "Runtime.evaluate" && carriesText(params)) {
          chromes.push(chrome.pid);
          process.kill(chrome.pid, "SIGSTOP");
          sending.resolve(chrome.pid);
        }
        return chrome.call(method, params, ...rest);
      }),
    );
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const hold = yield* site.hold("send", "after");
        return yield* Effect.promise(async () => {
          try {
            const { target } = await startedOn(root, chromeAs(root, "a", sessionOf, watch.instrument));
            const { outcome } = await assistantAt(target);
            const intentId = "i-1";
            const answer = outcome("send_message", { account, conversation: "c-1", text: "in the pipe", intentId });
            const pid = await sending.promise;
            const leaving = callAction(target, "account disconnect", { account });
            await Bun.sleep(6_000);
            process.kill(pid, "SIGCONT");
            const left = await leaving;
            return { left, answer: await answer, attempt: await outcome("ownmcp_attempt_show", { tool: "send_message", account, intentId }), ended: !alive(pid) };
          } finally {
            await Effect.runPromise(hold.release);
            await closeAll();
          }
        });
      }),
    );
    expect(observed).toEqual({ left: { account, state: "disconnected" }, answer: "OutcomeUnknown", attempt: expect.objectContaining({ state: "maybe_committed" }), ended: true });
  }, 120_000);

  const mutation = { account: "a", operation: "sendMessage", method: "POST", url: "/api/conversations/c-1/messages", body: JSON.stringify({ text: "beside a renewal" }), headers: { "content-type": "application/json" }, subject: { provider: "x-account", mismatch: 403 } };

  const borrowing = (lease: AccountLease["Service"], origin: string) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      return { ...(yield* Scope.provide(lease.leaseOf("a").acquire(origin, { unpaused: Effect.void }), scope)), done: Scope.close(scope, Exit.void) };
    });

  test("a renewed a keeps its Chrome until the write between its preparation and its send has ended, a second renewal joins the first, reads that come after it wait and share the next Chrome, and b keeps its own", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, read, running, starts } = yield* leased(site);
        yield* read("b");
        const call = yield* borrowing(lease, site.origin);
        const prepared = outcomeOf(yield* Effect.exit(Effect.as(call.prepare(mutation), { status: 200, headers: {}, body: "" })));
        const changes: Array<number> = [];
        yield* lease.renew(["a"], () => void changes.push(starts()));
        const waiting = yield* Effect.forkChild(Effect.all([read("a"), read("a")], { concurrency: 2 }));
        yield* lease.renew(["a"], () => void changes.push(starts()));
        yield* Effect.sleep("1 second");
        const during = { running: running("a"), waits: waiting.pollUnsafe() === undefined, starts: starts() };
        const sent = outcomeOf(yield* Effect.exit(call.read({ account: "a", operation: "held", method: "GET", url: "/api/held", subject: { reply: ["account", "id"] } })));
        yield* call.done;
        return { prepared, changes, during, sent, next: yield* Fiber.join(waiting), starts: starts(), b: running("b") };
      }),
    );
    expect(observed).toEqual({ prepared: 200, changes: [1, 1], during: { running: true, waits: true, starts: 1 }, sent: 200, next: [200, 200], starts: 2, b: true });
  }, 120_000);

  test("the question who is signed in waits for the renewal of a, and starts no Chrome when the site asked for a wait meanwhile", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, read, starts } = yield* leased(site);
        const hold = yield* site.hold("held", "before");
        const reading = yield* Effect.forkChild(read("a"));
        yield* hold.reached;
        yield* lease.renew(["a"]);
        let waits = false;
        const over = Effect.suspend(() => (waits ? Effect.fail(new SignInPaused({ error: { _tag: "Cooldown", until: DateTime.makeUnsafe(0), untilOrigin: "provider" } })) : Effect.void));
        const question = yield* Effect.forkChild(Effect.exit(lease.identify("a", { ...noPause, over })));
        yield* Effect.sleep("1 second");
        const during = { waits: question.pollUnsafe() === undefined, starts: starts() };
        waits = true;
        yield* hold.release;
        const answer = yield* Fiber.join(reading);
        const paused = Exit.isFailure(yield* Fiber.join(question));
        const startsWhilePaused = starts();
        waits = false;
        return { during, answer, paused, startsWhilePaused, later: (yield* lease.identify("a", { ...noPause, over })).size > 0, starts: starts() };
      }),
    );
    expect(observed).toEqual({ during: { waits: true, starts: 1 }, answer: 200, paused: true, startsWhilePaused: 1, later: true, starts: 2 });
  }, 120_000);

  test("a renewal is over while the old Chrome of a still waits for a read, and the read gets its answer", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, read, running } = yield* leased(site);
        const hold = yield* site.hold("held", "before");
        const reading = yield* Effect.forkChild(read("a"));
        yield* hold.reached;
        const renewing = yield* Effect.forkChild(lease.renew(["a"]));
        yield* Effect.sleep("1 second");
        const during = { over: renewing.pollUnsafe() !== undefined, running: running("a"), answered: reading.pollUnsafe() !== undefined };
        yield* hold.release;
        yield* Fiber.join(renewing);
        return { during, answer: yield* Fiber.join(reading) };
      }),
    );
    expect(observed).toEqual({ during: { over: true, running: true, answered: false }, answer: 200 });
  }, 120_000);

  test("a renewal ends the Chrome of a at its limit under a read that does not end, a retirement ends it at once, and a change that fails leaves a as it was", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, read, running, starts } = yield* leased(site);
        const stuck = (within: Duration.Input, ends: Effect.Effect<unknown>) =>
          Effect.gen(function* () {
            const hold = yield* site.hold("held", "before");
            const reading = yield* Effect.forkChild(read("a"));
            yield* hold.reached;
            const before = starts();
            const begun = yield* Clock.currentTimeMillis;
            yield* lease.renew(["a"], undefined, Duration.fromInputUnsafe(within));
            yield* ends;
            const cut = yield* Fiber.join(reading);
            const soon = (yield* Clock.currentTimeMillis) - begun < 20_000;
            yield* hold.release;
            return { cut, soon, next: yield* read("a"), started: starts() - before, running: running("a") };
          });
        const ends = [yield* stuck("2 seconds", Effect.void), yield* stuck("5 minutes", lease.retire("a"))];
        const failed = Exit.isFailure(yield* Effect.exit(lease.renew(["a"], () => {
          throw new Error("The change failed.");
        })));
        return { ends, failed, kept: yield* read("a"), starts: starts() };
      }),
    );
    const ended = { cut: expect.stringMatching(/^Session(Changed|Unavailable)$/), soon: true, next: 200, started: 1, running: true };
    expect(observed).toEqual({ ends: [ended, ended], failed: true, kept: 200, starts: 3 });
  }, 120_000);

  test("a renewal waits for a read and for the question who is signed in, a second one with a shorter limit cuts neither, and both get their answers from the old Chrome", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const asking = yield* Deferred.make<void>();
        const answers = yield* Deferred.make<void>();
        const started: Array<number> = [];
        let holds = false;
        const isQuestion = (params: object = {}) => String(Reflect.get(params, "expression")).includes("/session") && String(Reflect.get(params, "expression")).includes('"send":true');
        const instrument: Instrument = (_, chrome) =>
          Effect.sync(() => {
            started.push(chrome.pid);
            return {
              ...chrome,
              call: (method, params, ...rest) =>
                Effect.suspend(() => {
                  if (!holds || method !== "Runtime.evaluate" || !isQuestion(params)) return chrome.call(method, params, ...rest);
                  holds = false;
                  return Effect.andThen(Effect.andThen(Deferred.succeed(asking, undefined), Deferred.await(answers)), chrome.call(method, params, ...rest));
                }),
            };
          });
        const lease = Context.get(yield* Layer.build(chromeEnrolment(temporary("ownmcp-browsers-"), sourceOf(["a"]), instrument).enrolment), AccountLease);
        const read = Effect.map(Effect.exit(Effect.scoped(Effect.flatMap(lease.leaseOf("a").acquire(site.origin, { unpaused: Effect.void }), (executor) => executor.read({ account: "a", operation: "held", method: "GET", url: "/api/held", subject: { reply: ["account", "id"] } })))), outcomeOf);
        const renewedTwice = Effect.andThen(lease.renew(["a"], undefined, Duration.minutes(5)), Effect.andThen(lease.renew(["a"], undefined, Duration.millis(1)), Effect.sleep("1 second")));
        const kept = () => started.length === 1 && started.every(alive);
        const hold = yield* site.hold("held", "before");
        const reading = yield* Effect.forkChild(read);
        yield* hold.reached;
        yield* renewedTwice;
        const duringRead = kept();
        yield* hold.release;
        const answer = yield* Fiber.join(reading);
        const next = yield* read;
        started.splice(0, 1);
        holds = true;
        const question = yield* Effect.forkChild(lease.identify("a"));
        yield* Deferred.await(asking);
        yield* renewedTwice;
        const duringQuestion = kept();
        yield* Deferred.succeed(answers, undefined);
        const named = (yield* Fiber.join(question)).get(site.origin)?._tag;
        return { duringRead, answer, next, duringQuestion, named, last: yield* read, started: started.length };
      }),
    );
    expect(observed).toEqual({ duringRead: true, answer: 200, next: 200, duringQuestion: true, named: "Subject", last: 200, started: 2 });
  }, 120_000);

  test("a read that comes after a renewal gets the next Chrome of a although the old one fails to start", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const starting = yield* Deferred.make<void>();
        const fails = yield* Deferred.make<void>();
        let starts = 0;
        const instrument: Instrument = (_, chrome) =>
          Effect.suspend(() => {
            starts += 1;
            if (starts > 1) return Effect.succeed(chrome);
            const killed = Effect.andThen(Effect.sync(() => process.kill(chrome.pid, "SIGKILL")), chrome.ended);
            return Effect.as(Effect.andThen(Effect.andThen(Deferred.succeed(starting, undefined), Deferred.await(fails)), killed), chrome);
          });
        const lease = Context.get(yield* Layer.build(chromeEnrolment(temporary("ownmcp-browsers-"), sourceOf(["a"]), instrument).enrolment), AccountLease);
        const read = Effect.map(Effect.exit(Effect.scoped(Effect.flatMap(lease.leaseOf("a").acquire(site.origin, { unpaused: Effect.void }), (executor) => executor.read({ account: "a", operation: "held", method: "GET", url: "/api/held", subject: { reply: ["account", "id"] } })))), outcomeOf);
        const before = yield* Effect.forkChild(read);
        yield* Deferred.await(starting);
        yield* lease.renew(["a"]);
        const after = yield* Effect.forkChild(read);
        yield* Effect.sleep("300 millis");
        yield* Deferred.succeed(fails, undefined);
        return { before: yield* Fiber.join(before), after: yield* Fiber.join(after), starts };
      }),
    );
    expect(observed).toEqual({ before: "SessionUnavailable", after: 200, starts: 2 });
  }, 120_000);

  test("a that leaves between two reads loses its Chrome and gets no new one, and b keeps its own", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, read, running, gone, starts } = yield* leased(site);
        const first = [yield* read("a"), yield* read("b")];
        yield* gone;
        yield* lease.retire("a");
        const after = { a: running("a"), b: running("b") };
        return { first, after, reads: [yield* read("a"), yield* read("b")], starts: starts() };
      }),
    );
    expect(observed).toEqual({ first: [200, 200], after: { a: false, b: true }, reads: ["SessionUnavailable", 200], starts: 1 });
  }, 120_000);

  test("a that leaves loses its open sign-in window and its Chrome, gets no new window, and b keeps its Chrome", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, read, running, gone } = yield* leased(site);
        const first = [yield* read("a"), yield* read("b")];
        const window = yield* lease.window("a", site.origin);
        yield* gone;
        yield* lease.retire("a");
        const after = { a: running("a"), b: running("b"), ended: yield* window.ended };
        return { first, after, reads: [yield* read("a"), yield* read("b")], again: (yield* Effect.flip(lease.window("a", site.origin)))._tag };
      }),
    );
    expect(observed).toEqual({ first: [200, 200], after: { a: false, b: true, ended: "scopeClosed" }, reads: ["SessionUnavailable", 200], again: "SessionUnavailable" });
  }, 120_000);

  for (const launch of process.platform === "darwin" ? [1] : [1, 2]) {
    test(`a that leaves while its sign-in window opens, at the start of Chrome number ${launch}, gets no window and leaves no Chrome`, async () => {
      const observed = await withSite(
        Effect.gen(function* () {
          const site = yield* FixtureSite;
          const reached = yield* Deferred.make<void>();
          const released = yield* Deferred.make<void>();
          const { lease, running, gone } = yield* leased(site, (at) => (at === launch ? Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released)) : Effect.void));
          const scope = yield* Scope.make();
          const opening = yield* Effect.forkChild(Effect.exit(Scope.provide(lease.window("a", site.origin), scope)));
          yield* Deferred.await(reached);
          yield* gone;
          const leaving = yield* Effect.forkChild(lease.retire("a"));
          yield* Effect.sleep("500 millis");
          yield* Deferred.succeed(released, undefined);
          yield* Fiber.join(leaving);
          const exit = yield* Fiber.join(opening);
          const opened = Exit.isSuccess(exit) ? "opened" : Option.match(Exit.findErrorOption(exit), { onNone: () => "interrupted", onSome: ({ _tag }) => _tag });
          yield* Effect.sleep("2 seconds");
          const left = running("a");
          yield* Scope.close(scope, Exit.void);
          return { opened, left };
        }),
      );
      expect(observed).toEqual({ opened: "SessionUnavailable", left: false });
    }, 120_000);
  }
});

describe("the tab of a recording", () => {
  const every = { opens: () => true, shows: () => true };

  const Value = Schema.Struct({ result: Schema.Struct({ value: Schema.Json }) });

  const recordedOn = (site: FixtureSite["Service"], accounts: ReadonlyArray<Enrolled>, signedOut: () => boolean = () => false, seen: (chrome: Generation) => Generation = (chrome) => chrome) =>
    Effect.gen(function* () {
      const started: Array<{ readonly account: string; readonly chrome: Generation }> = [];
      const instrument: Instrument = (account, chrome) => Effect.as(Effect.sync(() => started.push({ account, chrome })), seen(chrome));
      const known = Effect.sync(() => accounts.map(({ account, integration }, at) => ({ account, integration, number: at + 1, placement: "device" as const, held: { ...firstConnection, signedOut: signedOut() } })));
      const { enrolment } = chromeEnrolment(temporary("ownmcp-browsers-"), sourceWith(accounts), instrument);
      const lease = Context.get(yield* Layer.build(Layer.provide(enrolment, Layer.succeed(AccountRegistry)({ ...unreadRegistry, known }))), AccountLease);
      const read = (account: string, { origin, url, reply } = { origin: site.origin, url: "/api/held", reply: ["account", "id"] }) =>
        Effect.map(
          Effect.exit(Effect.scoped(Effect.flatMap(lease.leaseOf(account).acquire(origin, { unpaused: Effect.void }), (executor) => executor.read({ account, operation: "held", method: "GET", url, subject: { reply } })))),
          outcomeOf,
        );
      const visits = (account: string, quiet: PageVisit["page"]["quiet"]) =>
        Effect.map(
          Effect.exit(Effect.scoped(Effect.flatMap(lease.leaseOf(account).acquire(site.origin, { unpaused: Effect.void }), (executor) => executor.visits?.({ account, operation: "page", startBy: Date.now() + 30_000 }, (open) => open({ account, operation: "page", url: `${site.origin}/reading/people/tamsin-vale`, page: { ...whole, ...(quiet === undefined ? {} : { quiet }) } })) ?? Effect.die("no page tools")))),
          (exit) => (Exit.isSuccess(exit) ? exit.value.kind : Cause.pretty(exit.cause)),
        );
      const running = (account: string) => started.filter((launch) => launch.account === account && alive(launch.chrome.pid)).length;
      const loaded = Effect.map(site.count("page"), ({ requests }) => requests);
      const opened = (account: string) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const recording = yield* Scope.provide(lease.recording(account), scope);
          const tab = yield* Scope.provide(recording.tab(every), scope);
          const { sessionId } = yield* Effect.flatMap(tab.generation.call("Target.attachToTarget", { targetId: tab.target, flatten: true }), Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String })));
          const evaluated = (expression: string) => Effect.map(Effect.flatMap(tab.generation.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId), Schema.decodeUnknownEffect(Value)), ({ result }) => result.value);
          const goes = (address: string) =>
            Effect.gen(function* () {
              yield* tab.generation.call("Page.navigate", { url: `${site.origin}${address}` }, sessionId);
              yield* Effect.repeat(Effect.orElseSucceed(evaluated(`document.readyState === "complete" && location.href === ${JSON.stringify(`${site.origin}${address}`)}`), () => false), { until: (isThere) => isThere === true, schedule: Schedule.spaced("50 millis") }).pipe(Effect.timeout("15 seconds"));
            });
          return { tab, evaluated, goes, doubt: recording.doubt, answers: recording.answers, end: Scope.close(scope, Exit.void) };
        });
      const targetsOf = (chrome: Generation) => Effect.map(Effect.flatMap(chrome.call("Target.getTargets", { filter: [{}] }), Schema.decodeUnknownEffect(Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String })) }))), ({ targetInfos }) => targetInfos.flatMap(({ targetId, type }) => (type === "page" ? [targetId] : [])));
      return { lease, read, visits, running, loaded, opened, targetsOf, starts: () => started.length };
    });

  test("a Chrome that only records loads one page for each navigation and none besides, refuses a second recording of its account, stands beside one of another account, and ends with its recording", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { loaded, opened, running } = yield* recordedOn(site, [enrolled("a"), enrolled("b")]);
        const a = yield* opened("a");
        const begun = yield* loaded;
        yield* a.goes("/next");
        const once = yield* loaded;
        yield* a.goes("/home");
        const twice = yield* loaded;
        const second = outcomeOf(yield* Effect.exit(Effect.as(opened("a"), { status: 200 })));
        const b = yield* opened("b");
        const beside = [running("a"), running("b")];
        yield* a.end;
        const after = [running("a"), running("b")];
        yield* b.end;
        return { begun, once, twice, second, beside, after, last: running("b") };
      }),
    );
    expect(observed).toEqual({ begun: 0, once: 1, twice: 2, second: "SessionUnavailable", beside: [1, 1], after: [0, 1], last: 0 });
  }, 120_000);

  test("20 calls of the same account and 20 of another one answer beside an open recording, and its tab goes on", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { opened, read, running } = yield* recordedOn(site, [enrolled("a"), enrolled("b")]);
        const { goes, evaluated, end } = yield* opened("a");
        yield* goes("/home");
        const calls = yield* Effect.forkScoped(Effect.forEach(["a", "b"], (account) => Effect.forEach(Array.from({ length: 20 }), () => read(account), { concurrency: 4 }), { concurrency: 2 }));
        for (const address of ["/next", "/home", "/next"]) yield* goes(address);
        const answers = yield* Fiber.join(calls);
        const seen = { answers: answers.map((all) => [all.length, ...new Set(all)]), title: yield* evaluated("document.title"), running: [running("a"), running("b")] };
        yield* end;
        return seen;
      }),
    );
    expect(observed).toEqual({ answers: [[20, 200], [20, 200]], title: "Next", running: [1, 1] });
  }, 120_000);

  test("a call beside a recording answers although Chrome names the tab of that call only after its page has asked to load", async () => {
    const named = (chrome: Generation): Generation => ({ ...chrome, call: (method, ...rest) => (method === "Target.createTarget" ? Effect.tap(chrome.call(method, ...rest), () => Effect.sleep("500 millis")) : chrome.call(method, ...rest)) });
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { opened, read } = yield* recordedOn(site, [enrolled("a")], () => false, named);
        const { goes, evaluated, end } = yield* opened("a");
        yield* goes("/next");
        const answer = yield* read("a");
        const title = yield* evaluated("document.title");
        yield* end;
        return { answer, title };
      }),
    );
    expect(observed).toEqual({ answer: 200, title: "Next" });
  }, 120_000);

  test("a recording that starts while a page tool of its account reads keeps its tab, and so does one that is open when the next page tool starts and ends", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { opened, visits } = yield* recordedOn(site, [enrolled("a")]);
        const reading = yield* Effect.forkScoped(visits("a", { forMs: 3_000, withinMs: 20_000 }));
        const asked = Effect.repeat(site.arrivals, { until: (all) => all.some(({ path }) => path.includes("/reading/people/")), schedule: Schedule.spaced("50 millis") });
        yield* Effect.raceFirst(asked, Effect.flatMap(Fiber.join(reading), (answer) => Effect.die(`The page tool ended before its page: ${answer}`)));
        const { goes, evaluated, end } = yield* opened("a");
        yield* goes("/home");
        const first = yield* Fiber.join(reading);
        const second = yield* visits("a", undefined);
        yield* goes("/next");
        const title = yield* evaluated("document.title");
        yield* end;
        return { reads: [first, second], title };
      }),
    );
    expect(observed).toEqual({ reads: ["read", "read"], title: "Next" });
  }, 120_000);

  test("the question who is signed in leaves the tab of an account without a known person at one origin, and its Chrome ends with the recording", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const a = enrolled("a");
        const { opened, running, starts } = yield* recordedOn(site, [{ ...a, bindings: a.bindings.filter(({ origin }) => origin === site.origin) }]);
        const { answers, goes, evaluated, end } = yield* opened("a");
        const found = (yield* answers(() => Effect.void)).get(site.origin)?.report;
        yield* goes("/next");
        const seen = { found, title: yield* evaluated("document.title"), starts: starts(), during: running("a") };
        yield* end;
        return { ...seen, after: running("a") };
      }),
    );
    expect(observed).toEqual({ found: { _tag: "Subject", subject: "a" }, title: "Next", starts: 1, during: 1, after: 0 });
  }, 120_000);

  for (const origins of ["each", "one"] as const)
    test(`the end of a recording waits for a running call of its account with a known person at ${origins} origin, and a call that starts meanwhile answers too`, async () => {
      const observed = await withSite(
        Effect.gen(function* () {
          const site = yield* FixtureSite;
          const a = enrolled("a");
          const { lease, opened, read, running } = yield* recordedOn(site, [origins === "each" ? a : { ...a, bindings: a.bindings.filter(({ origin }) => origin === site.origin) }]);
          yield* read("a");
          const held = yield* site.hold("send", "after");
          const sending = yield* Effect.forkChild(
            Effect.exit(
              Effect.scoped(
                Effect.gen(function* () {
                  const executor = yield* lease.leaseOf("a").acquire(site.origin, { unpaused: Effect.void });
                  const { body } = yield* executor.read({ account: "a", operation: "compose", method: "GET", url: "/api/compose?conversation=c-1", subject: { reply: ["account"] } });
                  const { token } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ token: Schema.String })))(body);
                  return yield* executor.write({ account: "a", operation: "sendMessage", method: "POST", url: "/api/conversations/c-1/messages", body: JSON.stringify({ text: "Lunch at noon", token }), headers: { "content-type": "application/json" }, cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "raw" } }, subject: { provider: "x-account", mismatch: 412 } });
                }).pipe(Effect.provideService(Admitted, { claim: "c-1", account: "a" })),
              ),
            ),
          );
          yield* held.reached.pipe(Effect.timeout("30 seconds"));
          const { goes, end } = yield* opened("a");
          yield* goes("/home");
          const ending = yield* Effect.forkChild(end);
          yield* Effect.sleep("1 second");
          const late = yield* Effect.forkChild(read("a"));
          yield* Effect.sleep("1 second");
          yield* held.release;
          const sent = outcomeOf(yield* Fiber.join(sending));
          yield* Fiber.join(ending);
          const arrived = (yield* site.messages("a", "c-1")).filter(({ text }) => text === "Lunch at noon").length;
          return { sent, arrived, late: yield* Fiber.join(late), running: running("a") };
        }),
      );
      expect(observed).toEqual({ sent: 201, arrived: 1, late: 200, running: 1 });
    }, 120_000);

  test("an account is in doubt when the engine starts, and the answers of every origin to its tools or to the question end that doubt", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { opened, read } = yield* recordedOn(site, [enrolled("a"), enrolled("b")]);
        const isInDoubt = (recording: Effect.Success<ReturnType<typeof opened>>) => Effect.map(recording.doubt, (doubt) => doubt !== undefined);
        const a = yield* opened("a");
        const before = yield* isInDoubt(a);
        const answer = yield* read("a");
        const between = yield* isInDoubt(a);
        const second = yield* read("a", { origin: site.transportOrigin, url: "/transport/compose?conversation=c-1", reply: ["account"] });
        const after = yield* isInDoubt(a);
        yield* a.end;
        const b = yield* opened("b");
        const other = yield* isInDoubt(b);
        yield* b.answers(() => Effect.void);
        const asked = yield* isInDoubt(b);
        yield* b.end;
        return { before, answer, between, second, after, other, asked };
      }),
    );
    expect(observed).toEqual({ before: true, answer: 200, between: true, second: 200, after: false, other: true, asked: false });
  }, 120_000);

  test("a tab that is cut while its Chrome starts leaves no Chrome, and a tool that started it keeps it", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, read, running, starts } = yield* recordedOn(site, [enrolled("a"), enrolled("b")]);
        const cut = (account: string, after: number) =>
          Effect.scoped(
            Effect.gen(function* () {
              const { tab } = yield* lease.recording(account);
              const opening = yield* Effect.forkChild(Effect.scoped(tab(every)));
              yield* Effect.sleep(after);
              yield* Fiber.interrupt(opening);
            }),
          );
        const emptied = Effect.repeat(Effect.sync(() => running("a")), { until: (count) => count === 0, schedule: Schedule.max([Schedule.spaced("250 millis"), Schedule.recurs(40)]) });
        const left = yield* Effect.forEach([50, 300, 900], (after) => Effect.andThen(Effect.andThen(cut("a", after), Effect.sleep("1500 millis")), emptied));
        const before = starts();
        const reading = yield* Effect.forkChild(read("b"));
        yield* cut("b", 200);
        const answer = yield* Fiber.join(reading);
        yield* Effect.sleep("2 seconds");
        return { left, answer, kept: running("b"), starts: starts() - before };
      }),
    );
    expect(observed).toEqual({ left: [0, 0, 0], answer: 200, kept: 1, starts: 1 });
  }, 120_000);

  test("a tab with unsaved text closes with its recording without a question, and the Chrome of its account answers on", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { opened, read, targetsOf, starts } = yield* recordedOn(site, [enrolled("a")]);
        const first = yield* read("a");
        const { tab, evaluated, goes, end } = yield* opened("a");
        yield* goes("/reading/?dialog=beforeunload");
        yield* evaluated(`document.body.append(document.createElement("textarea")); document.querySelector("textarea").focus(); document.execCommand("insertText", false, "Not sent yet")`);
        const typed = yield* evaluated(`document.querySelector("textarea").value`);
        const during = yield* read("a");
        yield* end;
        const isListed = Effect.map(targetsOf(tab.generation), (all) => all.includes(tab.target));
        const left = yield* Effect.repeat(isListed, { while: (listed) => listed, schedule: Schedule.max([Schedule.spaced("50 millis"), Schedule.recurs(100)]) });
        return { first, typed, during, left, after: yield* read("a"), starts: starts() };
      }),
    );
    expect(observed).toEqual({ first: 200, typed: "Not sent yet", during: 200, left: false, after: 200, starts: 1 });
  }, 120_000);

  test("an account that the site signed out records, a rest leaves its Chrome until the recording ends, and its tools stay refused", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, opened, read, running } = yield* recordedOn(site, [enrolled("a")], () => true);
        const refused = yield* read("a");
        const { goes, evaluated, end } = yield* opened("a");
        yield* lease.rest("a");
        yield* goes("/login");
        const during = { title: yield* evaluated("document.title"), running: running("a") };
        yield* end;
        return { refused, during, after: running("a") };
      }),
    );
    expect(observed).toEqual({ refused: "SessionUnavailable", during: { title: "Sign in", running: 1 }, after: 0 });
  }, 120_000);

  test("a tab tells who is signed in, asks once while the page and its cookies stay, and notices another person with and without a new page", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { opened } = yield* recordedOn(site, [enrolled("a")]);
        const { tab, goes, evaluated, end } = yield* opened("a");
        const signsIn = (account: string) => Effect.asVoid(evaluated(`fetch("/session", { method: "POST", body: JSON.stringify({ account: "${account}" }) }).then(({ status }) => status)`));
        const standing = [];
        const asked = Effect.map(site.count("session"), ({ requests }) => requests);
        yield* goes("/next");
        standing.push(yield* tab.standing);
        yield* signsIn("a");
        yield* goes("/home");
        const before = yield* asked;
        standing.push(yield* tab.standing, yield* tab.standing);
        const questions = (yield* asked) - before;
        yield* signsIn("b");
        standing.push(yield* tab.standing);
        yield* signsIn("a");
        standing.push(yield* tab.standing);
        yield* signsIn("b");
        yield* goes("/next");
        standing.push(yield* tab.standing);
        yield* end;
        return { standing, questions };
      }),
    );
    expect(observed).toEqual({ standing: ["signedOut", "signedIn", "signedIn", "otherAccount", "signedIn", "otherAccount"], questions: 1 });
  }, 120_000);

  test("a window that the page of an account without a sign-in opens is closed, loads nothing, and leaves the recording where it was", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { loaded, opened, running, targetsOf } = yield* recordedOn(site, [enrolledOpen("open-1")]);
        const { tab, goes, evaluated, end } = yield* opened("open-1");
        yield* goes("/home");
        const before = { pages: yield* loaded, targets: (yield* targetsOf(tab.generation)).length };
        yield* evaluated(`window.open("/next"); 1`);
        yield* Effect.sleep("2 seconds");
        const after = { pages: yield* loaded, targets: (yield* targetsOf(tab.generation)).length };
        const named = yield* tab.refused;
        yield* goes("/next");
        const seen = { opened: after.pages - before.pages, more: after.targets - before.targets, named: named.map((address) => new URL(address).pathname), title: yield* evaluated("document.title"), running: running("open-1") };
        yield* end;
        return { ...seen, last: running("open-1") };
      }),
    );
    expect(observed).toEqual({ opened: 0, more: 0, named: ["/next"], title: "Next", running: 1, last: 0 });
  }, 120_000);

  test("a killed Chrome ends the tab, and the next tab of the recording stands in a new one", async () => {
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const { lease, running, starts } = yield* recordedOn(site, [enrolled("a")]);
        const recording = yield* lease.recording("a");
        const scope = yield* Scope.make();
        const first = yield* Scope.provide(recording.tab(every), scope);
        process.kill(first.generation.pid, "SIGKILL");
        const ended = Option.isSome(yield* Effect.timeoutOption(first.gone, "10 seconds"));
        yield* Scope.close(scope, Exit.void);
        const second = yield* recording.tab(every);
        return { ended, isNew: second.generation.pid !== first.generation.pid, running: running("a"), starts: starts() };
      }),
    );
    expect(observed).toEqual({ ended: true, isNew: true, running: 1, starts: 2 });
  }, 120_000);
});

describe("a Chrome that stands still", () => {
  const away = { error: "NetworkUnavailable" };

  const unavailable = { error: "SessionUnavailable" };

  const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect);

  const standing = async <A>(pids: ReadonlyArray<number>, use: () => Promise<A>) => {
    if (pids.length === 0) throw new Error("No process was found to stop.");
    try {
      for (const pid of pids) suspend(pid);
      return await use();
    } finally {
      goesOn(pids);
    }
  };

  const running = async (pids: ReadonlyArray<number>) => (await Effect.runPromise(processTable())).flatMap(({ pid, zombie }) => (pids.includes(pid) && !zombie ? [pid] : []));

  const goesOn = (pids: ReadonlyArray<number>) => {
    for (const pid of pids) {
      try {
        resume(pid);
      } catch {}
    }
  };

  const networkOf = async ({ pid }: Pick<Watched, "pid">) => (await processesOf(pid)).network;

  const every = 3_000;

  const withQuestions = <A>(use: (engine: AccountEngine, site: FixtureSite["Service"]) => Promise<A>, intercept?: Parameters<typeof watching>[0]) =>
    withEngine([enrolled("a")], use, undefined, intercept, undefined, Duration.millis(every));

  const silentFor = async ({ pass }: AccountEngine["time"], rounds = 12) => {
    for (let round = 0; round < rounds; round += 1) await pass(every);
  };

  const meetsSilence = async ({ pass, passBesidePing }: AccountEngine["time"]) => {
    await passBesidePing(5_000);
    await pass(15_000);
  };

  const delivered = async (site: FixtureSite["Service"]) => (await run(site.messages("a", "c-1"))).filter(({ text }) => text === "Hello").length;

  const sending = (method: string, params: object = {}) => method === "Runtime.evaluate" && ['"send":true', "Hello"].every((part) => String(Reflect.get(params, "expression")).includes(part));

  const preparing = (method: string, params: object = {}) => method === "Runtime.evaluate" && String(Reflect.get(params, "expression")).includes('"send":false');

  const stoodAt = (reached: typeof sending, place: "network" | "pages") => {
    const held: Array<number> = [];
    const intercept: Parameters<typeof watching>[0] = (_, chrome) => (method, params, ...rest) =>
      Effect.andThen(
        Effect.promise(async () => {
          if (!reached(method, params) || held.length > 0) return;
          for (const pid of (await processesOf(chrome.pid))[place]) {
            try {
              suspend(pid);
              held.push(pid);
            } catch (error) {
              if (alive(pid)) throw error;
            }
          }
        }),
        chrome.call(method, params, ...rest),
      );
    return { held, intercept };
  };

  const stoodAtSend = (place: "network" | "pages") => stoodAt(sending, place);

  const chromeOf = (watch: AccountEngine["watch"]) => {
    const { pid, chrome } = lastOf(watch.watched());
    return { pid, end: Effect.runPromise(chrome.stopped), stopped: () => watch.watched().some((each) => each.pid === pid && each.stopped) };
  };

  test("that goes on after 30 seconds keeps its place, and the next whoami of a comes from it", async () => {
    const observed = await withQuestions(async ({ time, watch, whoami }) => {
      await whoami();
      const { pid, stopped } = chromeOf(watch);
      const during = await standing([pid], async () => {
        const reading = whoami();
        await meetsSilence(time);
        await silentFor(time, 10);
        return reading;
      });
      const after = await whoami();
      await until(() => time.idle(every), 15_000);
      await Bun.sleep(1_000);
      return { during, after, stopped: stopped(), starts: watch.watched().length };
    });
    expect(observed).toEqual({ during: unavailable, after: { id: "a" }, stopped: false, starts: 1 });
  }, 120_000);

  test("for longer is killed without a person, leaves no process, and the next whoami of a comes from a new one", async () => {
    const observed = await withQuestions(async ({ time, watch, whoami }) => {
      await whoami();
      const { pid, end } = chromeOf(watch);
      const { all } = await processesOf(pid);
      return await standing([pid], async () => {
        const reading = whoami();
        await meetsSilence(time);
        const during = await reading;
        await silentFor(time);
        const { step: stoppedAt, resolved } = await end;
        return { during, stoppedAt, resolved, left: await running(all), next: await whoami(), starts: watch.watched().length };
      });
    });
    expect(observed).toEqual({ during: unavailable, stoppedAt: 3, resolved: true, left: [], next: { id: "a" }, starts: 2 });
  }, 120_000);

  test("in its network process alone costs the read that meets it, and the reads after its end come from a new one", async () => {
    const observed = await withQuestions(async ({ time, watch, whoami }) => {
      await whoami();
      const { pid, end } = chromeOf(watch);
      return await standing(await networkOf({ pid }), async () => {
        const reading = whoami();
        await time.waits(pageQuestion);
        time.skip(60_001);
        const during = await reading;
        await silentFor(time);
        await end;
        return { during, next: await whoami(), starts: watch.watched().length };
      });
    });
    expect(observed).toEqual({ during: away, next: { id: "a" }, starts: 2 });
  }, 120_000);

  test("in its network process at the send of a message ends before the OutcomeUnknown of that message, which comes within 65 seconds, and the message never reaches the site", async () => {
    const { held, intercept } = stoodAtSend("network");
    const observed = await withQuestions(
      async ({ time, watch, whoami, send }, site) => {
        await whoami();
        const { pid } = chromeOf(watch);
        const { all } = await processesOf(pid);
        const begun = time.now();
        const sent = send();
        await until(() => held.length > 0, 30_000);
        await time.waits(pageQuestion);
        time.skip(45_000);
        await Bun.sleep(500);
        time.skip(14_000);
        const answer = await sent;
        const took = time.now() - begun;
        const left = await running(all);
        goesOn(held);
        await Bun.sleep(1_000);
        return { answer, inTime: took >= 60_000 && took <= 65_000, left, held: held.length > 0, delivered: await delivered(site), next: await whoami(), starts: watch.watched().length };
      },
      intercept,
    );
    expect(observed).toEqual({ answer: { error: "OutcomeUnknown" }, inTime: true, left: [], held: true, delivered: 0, next: { id: "a" }, starts: 2 });
  }, 180_000);

  test("in its network process at the send of a message, and is killed then, leaves no process at the OutcomeUnknown of that message, and the message never reaches the site", async () => {
    const { held, intercept } = stoodAtSend("network");
    const observed = await withQuestions(
      async ({ time, watch, whoami, send }, site) => {
        await whoami();
        const { pid } = chromeOf(watch);
        const { all } = await processesOf(pid);
        const sent = send();
        await until(() => held.length > 0, 30_000);
        await time.waits(pageQuestion);
        process.kill(pid, "SIGKILL");
        const answer = await sent;
        const left = await running(all);
        goesOn(held);
        await Bun.sleep(1_000);
        return { answer, left, delivered: await delivered(site), next: await whoami(), starts: watch.watched().length };
      },
      intercept,
    );
    expect(observed).toEqual({ answer: { error: "OutcomeUnknown" }, left: [], delivered: 0, next: { id: "a" }, starts: 2 });
  }, 120_000);

  test("in its pages at the send of a message ends without another call, and the message never reaches the site", async () => {
    const { held, intercept } = stoodAtSend("pages");
    const observed = await withQuestions(
      async ({ time, watch, whoami, send }, site) => {
        await whoami();
        const { stopped } = chromeOf(watch);
        const sent = send();
        await until(() => held.length > 0, 30_000);
        await time.waits(pageQuestion);
        time.skip(60_001);
        const answer = await sent;
        await silentFor(time);
        await until(stopped, 30_000);
        const ended = stopped();
        goesOn(held);
        await Bun.sleep(1_000);
        return { answer, ended, delivered: await delivered(site), next: await whoami(), starts: watch.watched().length };
      },
      intercept,
    );
    expect(observed).toEqual({ answer: { error: "OutcomeUnknown" }, ended: true, delivered: 0, next: { id: "a" }, starts: 2 });
  }, 120_000);

  test("in its pages at the preparation of a message ends without another call, that message was not sent, and the next one of a comes from a new one", async () => {
    const { held, intercept } = stoodAt(preparing, "pages");
    const observed = await withQuestions(
      async ({ root, time, watch, whoami, send }, site) => {
        await whoami();
        const { stopped } = chromeOf(watch);
        const sent = send();
        await until(() => held.length > 0, 30_000);
        await time.waits(pageQuestion);
        time.skip(60_001);
        const answer = await sent;
        await silentFor(time);
        await until(stopped, 30_000);
        const ended = stopped();
        goesOn(held);
        await Bun.sleep(1_000);
        const claims = (await withJournal(root, "retained", (journal) => journal.claims)).filter(({ operation }) => operation === "sendMessage").map(({ outcome }) => outcome);
        const before = await delivered(site);
        await send();
        return { answer, ended, claims, before, after: await delivered(site), starts: watch.watched().length };
      },
      intercept,
    );
    expect(observed).toEqual({ answer: away, ended: true, claims: ["not_sent"], before: 0, after: 1, starts: 2 });
  }, 120_000);

  test("is not what one lost command looks like: a message whose preparation gets no answer was not sent after 60 seconds, the next one of a goes out from the same Chrome, and a pause of a waits for neither", async () => {
    const reached = Promise.withResolvers<void>();
    let lost = false;
    const observed = await withQuestions(
      async ({ lease, time, watch, whoami, send }, site) => {
        await whoami();
        const { stopped } = chromeOf(watch);
        const sent = send();
        await reached.promise;
        time.skip(60_001);
        const answer = await sent;
        const before = await delivered(site);
        await send();
        await until(() => time.idle(every), 15_000);
        await Bun.sleep(1_000);
        const seen = { before, after: await delivered(site), stopped: stopped(), starts: watch.watched().length };
        return { answer, ...seen, paused: await within(Effect.runPromise(lease.rest("a")), 30_000) };
      },
      (_, chrome) => (method, params, ...rest) => {
        if (lost || !preparing(method, params)) return chrome.call(method, params, ...rest);
        lost = true;
        reached.resolve();
        return Effect.never;
      },
    );
    expect(observed).toEqual({ answer: away, before: 0, after: 1, stopped: false, starts: 1, paused: true });
  }, 120_000);

  test("in one page alone lets a read of another origin of a end, and then a new one answers for that page", async () => {
    const observed = await withQuestions(async ({ lease, time, watch, whoami }, site) => {
      await whoami();
      const { stopped } = chromeOf(watch);
      const { chrome, pid, made } = lastOf(watch.watched());
      const answers = async (targetId = "") => within(evaluateIn({ ...lastOf(watch.watched()), chrome }, targetId, "1").catch(() => undefined), 1_500);
      const stopPage = async () => {
        for (const page of (await processesOf(pid)).pages) {
          try {
            suspend(page);
          } catch (error) {
            if (alive(page)) throw error;
            continue;
          }
          if (!(await answers(made[1]))) return page;
          goesOn([page]);
        }
        throw new Error("No process holds the second page of a.");
      };
      return await standing([await stopPage()], async () => {
        const other = await answers(made[0]);
        const read = async (origin: string, url: string) => {
          const request = { account: "a", operation: "held", method: "GET", url, subject: { reply: ["account", "id"] } } as const;
          const answer = Effect.scoped(Effect.flatMap(lease.leaseOf("a").acquire(origin, { unpaused: Effect.void }), (executor) => executor.read(request)));
          return outcomeOf(await Effect.runPromiseExit(Effect.provideService(answer, Clock.Clock, time.clock)));
        };
        const hold = await run(site.hold("held", "before"));
        const reading = read(site.origin, "/api/held");
        await run(hold.reached);
        const meeting = read(site.transportOrigin, "/session");
        await time.pass(15_000);
        const during = await meeting;
        await silentFor(time);
        await Bun.sleep(1_000);
        const waits = !stopped();
        await run(hold.release);
        const beside = await reading;
        await until(stopped, 30_000);
        return { other, during, waits, beside, stopped: stopped(), next: await read(site.transportOrigin, "/session"), starts: watch.watched().length };
      });
    });
    expect(observed).toEqual({ other: true, during: "SessionUnavailable", waits: true, beside: 200, stopped: true, next: 200, starts: 2 });
  }, 120_000);

  test("is not what a silent site looks like: a message without an answer leaves a second one of a alone, and both used the same Chrome", async () => {
    const observed = await withQuestions(async ({ time, watch, whoami, send }, site) => {
      await whoami();
      const { stopped } = chromeOf(watch);
      const first = await run(site.hold("send", "before"));
      const silent = send();
      await run(first.reached);
      time.skip(30_000);
      const second = await run(site.hold("send", "before"));
      const beside = send("Hello again");
      await run(second.reached);
      time.skip(16_000);
      await Bun.sleep(1_000);
      time.skip(15_000);
      const unknown = await silent;
      await until(() => time.started(every) > 0 && time.idle(every), 15_000);
      await Bun.sleep(1_000);
      const kept = !stopped();
      await run(second.release);
      const sent = await beside;
      await run(first.release);
      return { unknown, kept, sent: named(sent), starts: watch.watched().length };
    });
    expect(observed).toEqual({ unknown: { error: "OutcomeUnknown" }, kept: true, sent: true, starts: 1 });
  }, 120_000);

  test("together with the engine for 120 seconds, as in a sleep of the computer, keeps its place", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["a"]);
    const observed = await withSite(
      Effect.promise(async () => {
        const { target, child, logs } = engineProcess(root, ["a"]);
        await logs;
        const client = await served(target);
        const whoami = async () => structured(await client.called("whoami", { account: "a" }));
        try {
          const first = await whoami();
          const pid = pidOf(root, "a") ?? 0;
          chromes.push(pid);
          const during = await standing([pid], async () => {
            const asked = whoami();
            await Bun.sleep(8_000);
            await standing([child.pid], () => Bun.sleep(120_000));
            return asked;
          });
          await Bun.sleep(8_000);
          return { first, during, after: await whoami(), kept: pidOf(root, "a") === pid && alive(pid) };
        } finally {
          client.close();
        }
      }),
    );
    expect(observed).toEqual({ first: { id: "a" }, during: expect.anything(), after: { id: "a" }, kept: true });
  }, 240_000);

  test("in its network process at its first tab fails that whoami of a, and the next one comes from a new one", async () => {
    let held: ReadonlyArray<number> = [];
    const observed = await withQuestions(
      async ({ time, watch, whoami }) => {
        const first = whoami();
        await until(() => held.length > 0, 30_000);
        await time.pass(10_000);
        await time.passStopOfHanging();
        const during = await first;
        const next = await whoami();
        goesOn(held);
        return { during, held: held.length > 0, next, starts: watch.watched().length };
      },
      (_, chrome) => (method, ...rest) =>
        Effect.andThen(
          Effect.promise(async () => {
            if (method !== "Target.createTarget" || held.length > 0) return;
            held = await networkOf(chrome);
            for (const pid of held) suspend(pid);
          }),
          chrome.call(method, ...rest),
        ),
    );
    expect(observed).toEqual({ during: { error: expect.stringMatching(/^(Network|Session)Unavailable$/) }, held: true, next: { id: "a" }, starts: 2 });
  }, 120_000);
});

describe("an anonymous account across Chrome generations", () => {
  test("B7: open-1 at a class limit of 1 stays RateLimited after its Chrome is killed, passes on a new Chrome at a limit of 2 with 2 units spent, stays RateLimited after an engine restart, and keeps one browser directory", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["open-1"]);
    const clock = harnessClock();
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        return yield* Effect.promise(async () => {
          const steps: Array<unknown> = [];
          const step = async (label: string, answer: unknown, engine: { readonly chrome: { readonly acquired: () => ReadonlyArray<string> } }) =>
            steps.push({ label, answer, stations: await stationRequests(site), leases: engine.chrome.acquired().length });
          const first = await openEngine(root, clock);
          try {
            await limitTo(first.target, "open-1", 1);
            await step("first", await first.read(), first);
            const killed = pidOf(root, "open-1");
            if (killed === undefined) throw new Error("open-1 recorded no Chrome.");
            await step("limited", await first.read(), first);
            process.kill(killed, "SIGKILL");
            await until(() => !alive(killed), 10_000);
            await step("after the kill", await first.read(), first);
            steps.push({ killed: !alive(killed), successor: ![undefined, killed].includes(pidOf(root, "open-1")) });
            await limitTo(first.target, "open-1", 2);
            await step("raised", await first.read(), first);
            const relaunched = pidOf(root, "open-1");
            steps.push({ relaunched: relaunched !== undefined && relaunched !== killed, shown: await readClassOf(first.target, "open-1").then(({ spent, remaining }) => ({ spent, remaining })) });
          } finally {
            await first.stop();
          }
          const second = await openEngine(root, clock);
          try {
            await step("restarted", await second.read(), second);
          } finally {
            await second.stop();
          }
          return { steps, directories: browserDirectories(root) };
        });
      }),
    );
    expect(observed).toEqual({
      steps: [
        { label: "first", answer: "public", stations: 1, leases: 1 },
        { label: "limited", answer: "RateLimited", stations: 1, leases: 1 },
        { label: "after the kill", answer: "RateLimited", stations: 1, leases: 1 },
        { killed: true, successor: false },
        { label: "raised", answer: "public", stations: 2, leases: 2 },
        { relaunched: true, shown: { spent: 2, remaining: 0 } },
        { label: "restarted", answer: "RateLimited", stations: 2, leases: 0 },
      ],
      directories: [Buffer.from("open-1", "utf8").toString("hex")],
    });
  }, 120_000);

  test("D4: a page target opened in the Chrome of open-1 at the sign-in URL is closed and ends the generation, the next Chrome starts on an emptied profile and reads public, and the limits and the journal count the reads alone", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["open-1"]);
    const gate = Promise.withResolvers<void>();
    let holds = false;
    const watch = watching((_, chrome) => (method, params, sessionId, within_) =>
      Effect.andThen(
        Effect.promise(async () => (holds && method === "Target.closeTarget" ? gate.promise : undefined)),
        chrome.call(method, params, sessionId, within_),
      ),
    );
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        return yield* Effect.promise(async () => {
          const engine = await openEngine(root, harnessClock(), watch.instrument);
          try {
            const first = await engine.read();
            const [generation] = watch.watched();
            if (generation === undefined) throw new Error("The lease started no Chrome for open-1.");
            const before = await counted(engine.target, root, "open-1");
            holds = true;
            const { targetId } = Schema.decodeUnknownSync(Created)(await Effect.runPromise(generation.chrome.call("Target.createTarget", { url: `${site.origin}/open/sign-in`, background: true })));
            const confirmed = await until(async () => (await Effect.runPromise(site.count("seen"))).requests > 0, 10_000).then(async () => (await Effect.runPromise(site.count("seen"))).requests > 0);
            writeFileSync(marker(root), "");
            gate.resolve();
            const ended = await within(Effect.runPromise(generation.chrome.stopped), 15_000);
            const listed = await pagesIn(generation).then(
              (pages) => pages.includes(targetId),
              () => false,
            );
            const after = await counted(engine.target, root, "open-1");
            const next = await engine.read();
            const successor = pidOf(root, "open-1");
            return {
              first,
              confirmed,
              listed,
              ended,
              unchanged: JSON.stringify(after) === JSON.stringify(before),
              before,
              next,
              successor: successor !== undefined && successor !== generation.pid,
              markerAfter: existsSync(marker(root)),
              final: await counted(engine.target, root, "open-1"),
              unexplained: unexplainedPages(watch.watched(), [targetId]),
            };
          } finally {
            gate.resolve();
            await engine.stop();
          }
        });
      }),
    );
    expect(observed).toEqual({
      first: "public",
      confirmed: true,
      listed: false,
      ended: true,
      unchanged: true,
      before: { spent: 1, remaining: 499, claims: 1 },
      next: "public",
      successor: true,
      markerAfter: false,
      final: { spent: 2, remaining: 498, claims: 2 },
      unexplained: [],
    });
  }, 120_000);

  test.skipIf(process.platform === "darwin")("D4: a page that the bound tab of open-1 opens itself, which Chrome does not create from the hidden tab on macOS, ends the generation, and the next read starts a new Chrome on an emptied profile and returns public", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["open-1"]);
    const watch = watching();
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        return yield* Effect.promise(async () => {
          const engine = await openEngine(root, harnessClock(), watch.instrument);
          try {
            const first = await engine.read();
            const [generation] = watch.watched();
            if (generation === undefined) throw new Error("The lease started no Chrome for open-1.");
            await evaluatedIn(generation, `setTimeout(() => window.open(${JSON.stringify(`${site.origin}/open/sign-in`)}), 0) > 0`, Schema.Literal(true));
            const ended = await within(Effect.runPromise(generation.chrome.stopped), 15_000);
            writeFileSync(marker(root), "");
            const next = await engine.read();
            const successor = pidOf(root, "open-1");
            return { first, ended, next, successor: successor !== undefined && successor !== generation.pid, markerAfter: existsSync(marker(root)) };
          } finally {
            await engine.stop();
          }
        });
      }),
    );
    expect(observed).toEqual({ first: "public", ended: true, next: "public", successor: true, markerAfter: false });
  }, 120_000);

  test("D5: a navigation of the bound tab of open-1 during a held probe ends that read with SessionChanged and no stations request, and the next Chrome starts on an emptied profile and reads public", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["open-1"]);
    const watch = watching();
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        return yield* Effect.promise(async () => {
          const engine = await openEngine(root, harnessClock(), watch.instrument);
          try {
            const first = await engine.read();
            const [generation] = watch.watched();
            if (generation === undefined) throw new Error("The lease started no Chrome for open-1.");
            const call = (method: string, params: object, sessionId?: string) => Effect.runPromise(generation.chrome.call(method, params, sessionId));
            const bound = Schema.decodeUnknownSync(Targets)(await call("Target.getTargets", { filter: [{}] })).targetInfos.find(({ type, url }) => type !== "tab" && url.startsWith(`${site.origin}/`));
            if (bound === undefined) throw new Error("No target holds the origin.");
            const { sessionId } = Schema.decodeUnknownSync(Attached)(await call("Target.attachToTarget", { targetId: bound.targetId, flatten: true }));
            const hold = await Effect.runPromise(site.hold("status", "before"));
            const held = engine.read();
            await Effect.runPromise(hold.reached);
            await call("Page.navigate", { url: `${site.origin}/open/sign-in` }, sessionId);
            await Effect.runPromise(hold.release);
            const interrupted = await held;
            const stations = await stationRequests(site);
            const ended = await within(Effect.runPromise(generation.chrome.stopped), 15_000);
            writeFileSync(marker(root), "");
            const next = await engine.read();
            const successor = pidOf(root, "open-1");
            return { first, interrupted, stations, ended, next, successor: successor !== undefined && successor !== generation.pid, markerAfter: existsSync(marker(root)), unexplained: unexplainedPages(watch.watched()) };
          } finally {
            await engine.stop();
          }
        });
      }),
    );
    expect(observed).toEqual({ first: "public", interrupted: "SessionChanged", stations: 1, ended: true, next: "public", successor: true, markerAfter: false, unexplained: [] });
  }, 120_000);

  test("D5, cross-origin: the bound tab of open-1 replaced by a document at the second fixture origin makes the next read SessionChanged with no stations request and ends the generation, and the read after it starts a new Chrome on an emptied profile and returns public", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["open-1"]);
    const watch = watching();
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        return yield* Effect.promise(async () => {
          const engine = await openEngine(root, harnessClock(), watch.instrument);
          try {
            const first = await engine.read();
            const [generation] = watch.watched();
            if (generation === undefined) throw new Error("The lease started no Chrome for open-1.");
            const call = (method: string, params: object, sessionId?: string) => Effect.runPromise(generation.chrome.call(method, params, sessionId));
            const bound = Schema.decodeUnknownSync(Targets)(await call("Target.getTargets", { filter: [{}] })).targetInfos.find(({ type, url }) => type !== "tab" && url.startsWith(`${site.origin}/`));
            if (bound === undefined) throw new Error("No target holds the origin.");
            const { sessionId } = Schema.decodeUnknownSync(Attached)(await call("Target.attachToTarget", { targetId: bound.targetId, flatten: true }));
            const elsewhere = `${site.transportOrigin}/transport`;
            await call("Page.navigate", { url: elsewhere }, sessionId);
            const moved = async () => Schema.decodeUnknownSync(Frame)(await call("Page.getFrameTree", {}, sessionId)).frameTree.frame.url === elsewhere;
            await until(moved, 10_000);
            const loaded = await moved();
            const replaced = await engine.read();
            const stations = await stationRequests(site);
            const ended = await within(Effect.runPromise(generation.chrome.stopped), 15_000);
            writeFileSync(marker(root), "");
            const next = await engine.read();
            const successor = pidOf(root, "open-1");
            return { first, loaded, replaced, stations, ended, next, successor: successor !== undefined && successor !== generation.pid, markerAfter: existsSync(marker(root)), unexplained: unexplainedPages(watch.watched()) };
          } finally {
            await engine.stop();
          }
        });
      }),
    );
    expect(observed).toEqual({ first: "public", loaded: true, replaced: "SessionChanged", stations: 1, ended: true, next: "public", successor: true, markerAfter: false, unexplained: [] });
  }, 120_000);

  test("D11: a live process that no record names holds the profile of open-1, so list_stations ends with SessionUnavailable, no Chrome starts, the site sees no request, and the holder and the files in the profile stay", async () => {
    const root = temporary("ownmcp-browsers-");
    await seeded(root, ["open-1"]);
    const { profile } = accountLayout(root, "open-1");
    mkdirSync(profile, { recursive: true });
    writeFileSync(marker(root), "kept");
    const holder = longRunning([`--user-data-dir=${profile}`]);
    children.push(holder);
    await until(async () => (await holding(root, ["open-1"])).includes(holder.pid), 10_000);
    const watch = watching();
    const observed = await withSite(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        return yield* Effect.promise(async () => {
          const engine = await openEngine(root, harnessClock(), watch.instrument);
          try {
            const answer = await engine.read();
            const requests = await Effect.runPromise(Effect.all((["page", "status", "stations"] as const).map((operation) => Effect.map(site.count(operation), ({ requests: sent }) => sent))));
            return { answer, launched: watch.watched().length, requests, holder: alive(holder.pid), marker: existsSync(marker(root)) ? readFileSync(marker(root), "utf8") : "absent" };
          } finally {
            await engine.stop();
          }
        });
      }),
    );
    expect(observed).toEqual({ answer: "SessionUnavailable", launched: 0, requests: [0, 0, 0], holder: true, marker: "kept" });
  }, 60_000);
});

