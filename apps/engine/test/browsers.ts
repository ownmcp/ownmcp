import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp/contracts/grant";
import { FixtureSite, fixedPorts, layerWith } from "../../../fixtures/site/site.ts";
import { Cause, Context, Duration, Effect, Exit, Fiber, Layer, Logger, Option, Ref, type Scope } from "effect";
import { holdersOf, processTable } from "../../../packages/browser/processes.ts";
import { accountLayout } from "../../../packages/browser/profile.ts";
import type { Enrolled } from "../src/accounts.ts";
import { AccountLease } from "../src/dispatch.ts";
import { type Endpoint } from "../src/endpoint.ts";
import { EngineFenced } from "../src/errors.ts";
import { callAction, chromeEnrolment, enrolled, errorClassOf, mcpAt, platformAt, runDaemon, seedAccounts, testEndpoint, withJournal } from "./platform-engine.ts";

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
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const temporary = (prefix: string) => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", prefix));
  directories.push(directory);
  return directory;
};

const everyAccount: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

const sourceOf = (accounts: ReadonlyArray<string>) => Ref.makeUnsafe<ReadonlyArray<Enrolled>>(accounts.map((account) => enrolled(account)));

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

const engineProcess = (root: string, accounts: ReadonlyArray<string>) => {
  const target = testEndpoint(temporary("ownmcp-browsers-endpoint-"));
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
  await callAction(target, "client grant", everyAccount);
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
  test("E1: an engine killed with an open page in a and b leaves both Chromes, and the next engine of the installed composition ends both soon after its start with no call and logs one line per account", async () => {
    await withSite(
      Effect.promise(async () => {
        const root = temporary("ownmcp-browsers-");
        await seedAccounts(root);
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
    expect({ bare: bare.exitCode !== 0, reset: reset.exitCode !== 0, usage: reset.stderr.includes("--reset"), files: hashes(data) }).toEqual({ bare: true, reset: true, usage: true, files: before });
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
        yield* Effect.orDie(leases.leaseOf("a").acquire(site.origin));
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
        const read = (account: string) => Effect.exit(Effect.scoped(Effect.flatMap(leases.leaseOf(account).acquire(site.origin), (executor) => executor.read(held(account)))));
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
          inventory: { destinations: [], selections: [] },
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
        await seedAccounts(root);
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

