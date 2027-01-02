import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Duration, Effect, Exit, PubSub, Result, Schema, Scope } from "effect";
import { locate } from "../locator.ts";
import { processTable } from "../processes.ts";
import type { Layout } from "../profile.ts";
import { type Generation, generation, stopSteps } from "../supervisor.ts";
import { foreground } from "./foreground.ts";
import { suspend, suspended } from "./hold.ts";
import { echo, largeNames, largePageNames, largePages, larges, largeText } from "./large.ts";
import { removeOnceReleased } from "./removal.ts";
import { alive, holders, run, withData, withEnvironment } from "./support.ts";

const userDumps =
  process.platform === "win32"
    ? path.join(process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local"), "Google", "Chrome", "User Data", "Crashpad")
    : process.platform === "darwin"
      ? path.join(homedir(), "Library", "Application Support", "Google", "Chrome", "Crashpad")
      : path.join(homedir(), ".config", "google-chrome", "Crash Reports");

const stopRounds = 10;
const fullStopBudgetMs = 35_000;
const underFullLoad = process.env["OWNMCP_TEST_LOAD"] === "full";
const stopRoundP95UnderLoadMs = 36_000;
const stopMarginMs = 60_000;

const sweptDumps = process.platform === "win32";

const dumpWait = Duration.seconds(sweptDumps ? 5 : 10);

const filesIn = (directory: string) => (existsSync(directory) ? readdirSync(directory, { recursive: true, encoding: "utf8" }).map((name) => path.join(directory, name)) : []);

const dumpsIn = (directory: string) => filesIn(directory).filter((file) => /\.dmp$/i.test(file));

const crashFilesIn = (directory: string) => filesIn(directory).filter((file) => /\.(?:dmp|dump)$/i.test(file) || /Crashpad|Crash Reports/.test(file));

const marked = (file: string, marker: string) => {
  try {
    const bytes = readFileSync(file);
    return bytes.includes(Buffer.from(marker, "utf8")) || bytes.includes(Buffer.from(marker, "utf16le"));
  } catch {
    return false;
  }
};

const uploadRecord = (database: string) => {
  const settings = path.join(database, "settings.dat");
  if (!existsSync(settings)) return { enabled: false, lastAttempt: 0 };
  const bytes = readFileSync(settings);
  return { enabled: (bytes.readUInt32LE(8) & 1) === 1, lastAttempt: Number(bytes.readBigInt64LE(16)) };
};

const exitState = (profile: string) => {
  try {
    const preferences = JSON.parse(readFileSync(path.join(profile, "Default", "Preferences"), "utf8")) as { readonly profile?: { readonly exit_type?: unknown; readonly exited_cleanly?: unknown } };
    return { exitType: preferences.profile?.exit_type, exitedCleanly: preferences.profile?.exited_cleanly, unreadable: undefined };
  } catch (error) {
    return { exitType: undefined, exitedCleanly: undefined, unreadable: error instanceof Error ? error.message : String(error) };
  }
};

const windowsProcess = () =>
  dlopen("kernel32.dll", {
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    GetExitCodeProcess: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    IsProcessInJob: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  }).symbols;

const describeLeftovers = async (pids: ReadonlyArray<number>) => {
  const kernel = windowsProcess();
  const rows = await Effect.runPromise(processTable());
  const described = pids.map((pid) => {
    const row = rows.find((entry) => entry.pid === pid);
    const handle = kernel.OpenProcess(0x1000, 0, pid);
    if (!handle) return { pid, name: row?.name, parent: row?.parent, opened: false };
    try {
      const exit = Uint32Array.of(0);
      const inJob = Int32Array.of(0);
      return {
        pid,
        name: row?.name,
        parent: row?.parent,
        parentName: rows.find((entry) => entry.pid === row?.parent)?.name,
        exitCode: kernel.GetExitCodeProcess(handle, exit) ? exit[0] : undefined,
        inAnyJob: kernel.IsProcessInJob(handle, null, inJob) ? inJob[0] === 1 : undefined,
      };
    } finally {
      kernel.CloseHandle(handle);
    }
  });
  await Bun.sleep(10_000);
  const later = new Set((await Effect.runPromise(processTable())).map((entry) => entry.pid));
  return described.map((entry) => ({ ...entry, listedAfter10s: later.has(entry.pid) }));
};

let executable = "";
let anchor: Bun.Subprocess | undefined;

type StopRecord = {
  readonly step: number;
  readonly leaderMs: number | undefined;
  readonly zeroMs: number | undefined;
  readonly resolved: boolean;
  readonly scanZeroMs: number | undefined;
  readonly exit: ReturnType<typeof exitState>;
  readonly pages: number;
  readonly left: ReadonlyArray<number>;
};

const adapter = process.platform === "win32" ? "native job" : "posix process group";

const scanUntilEmpty = async (layout: Layout, since: number) => {
  for (;;) {
    const left = await holders(layout);
    const at = Date.now() - since;
    if (left.length === 0) return { left, scanZeroMs: at };
    if (at >= fullStopBudgetMs) return { left, scanZeroMs: undefined };
    await Bun.sleep(200);
  }
};

const preferencesWritten = (layout: Layout) =>
  Effect.gen(function* () {
    const preferences = path.join(layout.profile, "Default", "Preferences");
    const deadline = Date.now() + 20_000;
    while (!existsSync(preferences) && Date.now() < deadline) yield* Effect.sleep(Duration.millis(200));
  });

const tenStops = async (beforeStop: (layout: Layout) => Effect.Effect<void> = () => Effect.void) => {
  const stops: Array<StopRecord> = [];
  for (let stop = 0; stop < stopRounds; stop++) {
    await withData(async (_data, layout) => {
      const observed = await run(
        Effect.gen(function* () {
          const opened = yield* Effect.scoped(
            Effect.gen(function* () {
              const started = yield* generation({ executable, layout, admission: Effect.void });
              yield* started.call("Target.createTarget", { url: "about:blank", background: true });
              yield* beforeStop(layout);
              const targets = (yield* started.call("Target.getTargets")) as { readonly targetInfos: ReadonlyArray<{ readonly type: string }> };
              return { started, pages: targets.targetInfos.filter((target) => target.type === "page").length, closing: Date.now() };
            }),
          );
          const stopped = yield* opened.started.stopped;
          return { opened, stopped };
        }),
      );
      const scanned = await scanUntilEmpty(layout, observed.opened.closing);
      const recorded: StopRecord = {
        step: observed.stopped.step,
        leaderMs: observed.stopped.leaderMs,
        zeroMs: observed.stopped.zeroMs,
        resolved: observed.stopped.resolved,
        scanZeroMs: scanned.scanZeroMs,
        exit: exitState(layout.profile),
        pages: observed.opened.pages,
        left: scanned.left,
      };
      const { product, revision } = observed.opened.started.version;
      const leftovers = recorded.left.length > 0 && process.platform === "win32" ? await describeLeftovers(recorded.left) : undefined;
      console.log(`stop ${stop + 1}: ${JSON.stringify({ ...recorded, product, build: revision, channel: "stable", adapter, leftovers })}`);
      stops.push(recorded);
    });
  }
  return stops;
};

const portIn = (file: string) => {
  try {
    return /^(\d+)\r?\n/.exec(readFileSync(file, "utf8"))?.[1];
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "EBUSY" || error.code === "EPERM")) return undefined;
    throw error;
  }
};

const devToolsPort = async (file: string) => {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const port = portIn(file);
    if (port !== undefined) return port;
    if (Date.now() >= deadline) throw new Error(`no DevTools port in ${file} within 30 s`);
    await Bun.sleep(200);
  }
};

const unrelatedChrome = async (directory: string) => {
  const profile = path.join(directory, "unrelated");
  const chrome = Bun.spawn([executable, `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--no-startup-window"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: process.platform !== "win32",
  });
  const portFile = path.join(profile, "DevToolsActivePort");
  const port = await devToolsPort(portFile);
  const answers = async () => {
    try {
      const reply = (await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) })).json()) as { readonly Browser?: string };
      return reply.Browser;
    } catch {
      return undefined;
    }
  };
  return {
    pid: chrome.pid,
    answers,
    running: () => chrome.exitCode === null && chrome.signalCode === null,
    close: async () => {
      if (process.platform === "win32") Bun.spawnSync(["taskkill.exe", "/T", "/F", "/PID", String(chrome.pid)], { stdout: "ignore", stderr: "ignore" });
      else {
        try {
          process.kill(-chrome.pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
        }
      }
      await chrome.exited;
    },
  };
};

const withUnrelatedChrome = async <A>(use: () => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-unrelated-"));
  const other = await unrelatedChrome(directory);
  try {
    const before = await other.answers();
    const result = await use();
    return { result, unrelated: { before, running: other.running(), after: await other.answers() } };
  } finally {
    await other.close();
    await Bun.sleep(1000);
    await removeOnceReleased(directory);
  }
};

beforeAll(async () => {
  executable = (await Effect.runPromise(locate)).executable;
  if (process.platform === "linux" && process.env["DISPLAY"] !== undefined) {
    anchor = Bun.spawn(["xterm", "-title", "foreground anchor"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await Bun.sleep(1500);
  }
});

afterAll(() => anchor?.kill());

describe("the installed Google Chrome Stable", () => {
  test("is located at M158 or later, and the generation answers as that build", async () => {
    await withData(async (_data, layout) => {
      const installation = await Effect.runPromise(locate);
      const product = await run(Effect.scoped(Effect.map(generation({ executable, layout, admission: Effect.void }), (opened) => opened.version.product)));
      expect({ major: Number(installation.version.split(".")[0]) >= 158, product }).toEqual({ major: true, product: `Chrome/${installation.version}` });
    });
  }, 60_000);

  test("twenty starts leave the frontmost window unchanged", async () => {
    const current = await foreground();
    const before = current();
    expect(before).not.toBe("");
    const changes: Array<string> = [];
    for (let start = 0; start < 20; start++) {
      await withData(async (_data, layout) => {
        const watching = setInterval(() => {
          const now = current();
          if (now !== "" && now !== before) changes.push(now);
        }, 100);
        try {
          await run(Effect.scoped(Effect.flatMap(generation({ executable, layout, admission: Effect.void }), () => Effect.sleep(Duration.millis(300)))));
        } finally {
          clearInterval(watching);
        }
      });
    }
    expect(changes).toEqual([]);
  }, 300_000);

  test.skipIf(underFullLoad)("most of ten stops with one open page end at step 1 within 5 s, a slower one goes to step 2 only after 5 s, no process of the profile is left within 25 s after the leader, and an unrelated Chrome keeps answering", async () => {
    const { result: stops, unrelated } = await withUnrelatedChrome(() => tenStops(preferencesWritten));
    console.log(`unrelated Chrome: ${JSON.stringify(unrelated)}`);
    expect({
      mostEndAtStep1: stops.filter((stopped) => stopped.step === 1 && (stopped.leaderMs ?? Infinity) < 5000).length > stopRounds / 2,
      stops: stops.map((stopped) => ({
        waitedForStep1: stopped.step === 1 || (stopped.leaderMs ?? 0) >= 5000,
        zeroWithin: stopped.resolved && (stopped.zeroMs ?? Infinity) - (stopped.leaderMs ?? 0) <= 25_000,
        pages: stopped.pages,
        left: stopped.left,
      })),
      unrelated: { answeredBefore: unrelated.before !== undefined, running: unrelated.running, answersAfter: unrelated.after !== undefined },
    }).toEqual({
      mostEndAtStep1: true,
      stops: Array.from({ length: stopRounds }, () => ({ waitedForStep1: true, zeroWithin: true, pages: 1, left: [] })),
      unrelated: { answeredBefore: true, running: true, answersAfter: true },
    });
  }, stopRounds * stopRoundP95UnderLoadMs + stopMarginMs);

  test.if(underFullLoad)("under full CPU load ten stops with one open page each end within the full budget of 35 s, and an independent process scan finds the profile free within 35 s", async () => {
    const stops = await tenStops();
    expect(
      stops.map((stopped) => ({
        ended: stopped.resolved && (stopped.zeroMs ?? Infinity) <= fullStopBudgetMs,
        scanned: (stopped.scanZeroMs ?? Infinity) <= fullStopBudgetMs,
        pages: stopped.pages,
        left: stopped.left,
      })),
    ).toEqual(Array.from({ length: stopRounds }, () => ({ ended: true, scanned: true, pages: 1, left: [] })));
  }, stopRounds * stopRoundP95UnderLoadMs + stopMarginMs);

  test.skipIf(process.platform !== "win32")("a restart after a stop that ends Chrome by force reads the exit state before, during and after it and restores no page", async () => {
    await withData(async (_data, layout) => {
      const forced = await run(
        Effect.gen(function* () {
          const opened = yield* Effect.scoped(
            Effect.gen(function* () {
              const started = yield* generation({ executable, layout, admission: Effect.void });
              yield* started.call("Target.createTarget", { url: "about:blank", background: true });
              yield* preferencesWritten(layout);
              suspend(started.pid);
              return started;
            }),
          );
          return yield* opened.stopped;
        }),
      );
      const before = exitState(layout.profile);
      const restarted = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const started = yield* generation({ executable, layout, admission: Effect.void });
            yield* Effect.sleep(Duration.millis(2000));
            const targets = (yield* started.call("Target.getTargets")) as { readonly targetInfos: ReadonlyArray<{ readonly type: string; readonly url: string }> };
            return {
              targets: targets.targetInfos.map((target) => `${target.type} ${target.url}`),
              restoredPages: targets.targetInfos.filter((target) => target.type === "page").map((target) => target.url),
              during: exitState(layout.profile),
            };
          }),
        ),
      );
      const after = exitState(layout.profile);
      console.log(`restart after a forced stop: ${JSON.stringify({ step: forced.step, leaderMs: forced.leaderMs, zeroMs: forced.zeroMs, before, ...restarted, after })}`);
      expect({
        forced: forced.step >= 2,
        exitTypes: [before, restarted.during, after].map((state) => typeof state.exitType),
        restoredPages: restarted.restoredPages,
        left: await holders(layout),
      }).toEqual({ forced: true, exitTypes: ["string", "string", "string"], restoredPages: [], left: [] });
    });
  }, 120_000);

  test("a renderer crash with a marked page leaves no file with the marker in or outside the generation, no dump in it on Windows, and Crashpad records no upload", async () => {
    await withData(async (data, layout) => {
      const marker = `ownmcp-crash-marker-${crypto.randomUUID()}`;
      const page = `data:text/html,<p>${marker}</p><script>globalThis.held = ${JSON.stringify(marker)}.repeat(4096)</script>`;
      const before = new Set(dumpsIn(data));
      const userBefore = new Set(dumpsIn(userDumps));
      let uploads = { enabled: true, lastAttempt: -1 };
      const observed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* generation({ executable, layout, admission: Effect.void });
            yield* Effect.addFinalizer(() => Effect.sync(() => (uploads = uploadRecord(opened.crashDumps))));
            const created = (yield* opened.call("Target.createTarget", { url: page, background: true })) as { readonly targetId: string };
            yield* Effect.sleep(Duration.millis(1000));
            const attached = (yield* opened.call("Target.attachToTarget", { targetId: created.targetId, flatten: true })) as { readonly sessionId: string };
            yield* Effect.ignore(opened.call("Page.crash", undefined, attached.sessionId, Duration.seconds(2)));
            const deadline = Date.now() + Duration.toMillis(dumpWait);
            while ((sweptDumps || dumpsIn(opened.crashDumps).length === 0) && Date.now() < deadline) yield* Effect.sleep(Duration.millis(100));
            yield* Effect.sleep(Duration.millis(1000));
            return {
              directory: opened.directory,
              crashDumps: opened.crashDumps,
              generation: dumpsIn(opened.crashDumps).length,
              markedInGeneration: filesIn(opened.crashDumps).filter((file) => marked(file, marker)).length,
            };
          }),
        ),
      );
      const newDumps = dumpsIn(data).filter((file) => !file.startsWith(observed.directory) && !before.has(file));
      const newInUser = dumpsIn(userDumps).filter((file) => !userBefore.has(file));
      const markedOutside = crashFilesIn(data).filter((file) => !file.startsWith(observed.crashDumps) && marked(file, marker));
      const markedInUser = filesIn(userDumps).filter((file) => marked(file, marker));
      console.log(`crash: ${JSON.stringify({ ...observed, uploadsBeforeTheStop: uploads, newDumps, newInUser, markedOutside, markedInUser })}`);
      expect({
        markedInUser,
        newInUser,
        markedOutside,
        newDumps,
        uploads,
        generation: sweptDumps ? observed.generation === 0 : observed.generation > 0,
        markedInGeneration: observed.markedInGeneration,
        removed: !existsSync(observed.directory),
      }).toEqual({ markedInUser: [], newInUser: [], markedOutside: [], newDumps: [], uploads: { enabled: false, lastAttempt: 0 }, generation: true, markedInGeneration: 0, removed: true });
    });
  }, 120_000);

  test("a Chrome that outlives its killed engine is ended before the next start, which starts one Chrome", async () => {
    await withData(async (data, layout) => {
      const engine = Bun.spawn([process.execPath, path.join(import.meta.dir, "engine-child.ts"), executable, data], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
      const first = JSON.parse(new TextDecoder().decode((await engine.stdout.getReader().read()).value)) as { readonly pid: number };
      if (process.platform !== "win32") process.kill(-first.pid, "SIGSTOP");
      engine.kill("SIGKILL");
      await engine.exited;
      const leftBehind = (await holders(layout)).length > 0;
      const next = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* generation({ executable, layout, admission: Effect.void });
            return { oldAlive: alive(first.pid), newHolds: (yield* Effect.promise(() => holders(layout))).includes(opened.pid) };
          }),
        ),
      );
      expect({ leftBehind: process.platform === "win32" ? "job" : leftBehind, ...next, left: await holders(layout) }).toEqual({ leftBehind: process.platform === "win32" ? "job" : true, oldAlive: false, newHolds: true, left: [] });
    });
  }, 120_000);

  test.skipIf(process.platform === "win32")("a Chrome suspended past the per-call limit fails the call with NoAnswer, and the request reaches Chrome once", async () => {
    await withData(async (_data, layout) => {
      const observed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const started = yield* generation({ executable, layout, admission: Effect.void });
            const resume = yield* suspended(started.pid);
            yield* Effect.forkScoped(Effect.andThen(Effect.sleep(Duration.seconds(45)), resume));
            const answer = yield* Effect.result(started.call("Target.createTarget", { url: "about:blank", background: true }));
            yield* resume;
            const targets = (yield* started.call("Target.getTargets")) as { readonly targetInfos: ReadonlyArray<{ readonly type: string }> };
            return {
              answer: Result.isSuccess(answer) ? "answered" : answer.failure._tag === "NoAnswer" ? { _tag: answer.failure._tag, method: answer.failure.method } : { _tag: answer.failure._tag },
              pages: targets.targetInfos.filter((target) => target.type === "page").length,
            };
          }),
        ),
      );
      expect(observed).toEqual({ answer: { _tag: "NoAnswer", method: "Target.createTarget" }, pages: 1 });
    });
  }, 120_000);

  test("a cookie set just before Chrome hangs for 8 s is there after the stop ends Chrome at step 2 and Chrome starts again", async () => {
    await withData(async (_data, layout) => {
      const cookie = { name: "signed-in", value: crypto.randomUUID(), domain: "example.test", path: "/" };
      const ended = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const outer = yield* Effect.scope;
            const opened = yield* Effect.scoped(
              Effect.gen(function* () {
                const started = yield* generation({ executable, layout, admission: Effect.void, steps: Effect.succeed({ ...stopSteps, terminate: Duration.seconds(60) }) });
                yield* started.call("Target.createTarget", { url: "about:blank", background: true });
                yield* preferencesWritten(layout);
                yield* started.call("Storage.setCookies", { cookies: [{ ...cookie, expires: Date.now() / 1000 + 86_400 }] });
                const resume = yield* Scope.provide(suspended(started.pid), outer);
                yield* Effect.forkIn(Effect.andThen(Effect.sleep(Duration.seconds(8)), resume), outer);
                return started;
              }),
            );
            return yield* opened.stopped;
          }),
        ),
      );
      const kept = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const started = yield* generation({ executable, layout, admission: Effect.void });
            const { cookies } = (yield* started.call("Storage.getCookies")) as { readonly cookies: ReadonlyArray<{ readonly name: string; readonly value: string }> };
            return cookies.filter(({ name }) => name === cookie.name).map(({ value }) => value);
          }),
        ),
      );
      console.log(`stop of a held Chrome: ${JSON.stringify({ ...ended, kept: kept.length })}`);
      expect({ step: ended.step, resolved: ended.resolved, kept }).toEqual({ step: 2, resolved: true, kept: [cookie.value] });
    });
  }, 180_000);

  test("a Chrome that hangs for good is ended at step 3 within 35 s, and no process of the profile is left", async () => {
    await withData(async (_data, layout) => {
      const ended = await run(
        Effect.gen(function* () {
          const opened = yield* Effect.scoped(Effect.tap(generation({ executable, layout, admission: Effect.void }), ({ pid }) => Effect.sync(() => suspend(pid))));
          return yield* opened.stopped;
        }),
      );
      console.log(`stop of a Chrome that hangs for good: ${JSON.stringify(ended)}`);
      expect({ step: ended.step, within: (ended.zeroMs ?? Infinity) <= fullStopBudgetMs, left: await holders(layout) }).toEqual({ step: 3, within: true, left: [] });
    });
  }, 120_000);

  const mebibyte = 1024 * 1024;

  const Created = Schema.decodeUnknownEffect(Schema.Struct({ targetId: Schema.String }));
  const Attached = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));
  const Evaluated = Schema.decodeUnknownEffect(Schema.Struct({ result: Schema.Struct({ value: Schema.Unknown }) }));

  const tabAt = (chrome: Generation, host: string) =>
    Effect.gen(function* () {
      const { targetId } = yield* Effect.flatMap(chrome.call("Target.createTarget", { url: `http://${host}/`, background: true }), Created);
      const { sessionId } = yield* Effect.flatMap(chrome.call("Target.attachToTarget", { targetId, flatten: true }), Attached);
      const evaluate = (expression: string) =>
        Effect.map(Effect.flatMap(chrome.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId, Duration.seconds(30)), Evaluated), ({ result }) => result.value);
      while ((yield* evaluate(`document.readyState === "complete" && location.host === ${JSON.stringify(host)}`)) !== true) yield* Effect.sleep(Duration.millis(50));
      return { sessionId, evaluate };
    });

  const twoTabs = <A, E>(use: (chrome: Generation, tab: Effect.Success<ReturnType<typeof tabAt>>, other: Effect.Success<ReturnType<typeof tabAt>>, host: string) => Effect.Effect<A, E, Scope.Scope>, budget?: number) =>
    withData((_data, layout) =>
      run(
        Effect.scoped(
          Effect.gen(function* () {
            const host = yield* echo;
            const chrome = yield* generation({ executable, layout, admission: Effect.void, ...(budget === undefined ? {} : { budget }) });
            return yield* use(chrome, yield* tabAt(chrome, host), yield* tabAt(chrome, host), host);
          }),
        ),
      ).then(async (seen) => ({ seen, left: await holders(layout) })),
    );

  test.each(largeNames)("%s of a page is skipped with a mark, and another tab answers", async (name) => {
    const { methods, script } = larges[name];
    const { seen } = await twoTabs((chrome, tab, other, host) =>
      Effect.gen(function* () {
        const events = yield* chrome.events;
        yield* chrome.call("Network.enable", {}, tab.sessionId);
        const done = yield* tab.evaluate(script(host));
        const answered = yield* other.evaluate("1 + 1");
        const marks = (yield* PubSub.takeUpTo(events, Number.POSITIVE_INFINITY)).flatMap(({ method, sessionId, skipped }) => (skipped === true ? [[method, sessionId === tab.sessionId]] : []));
        return { done, answered, marks };
      }),
    );
    expect(seen).toEqual({ done: true, answered: 2, marks: methods.map((method) => [method, true]) });
  }, 120_000);

  test.each(largePageNames)("%s is skipped with a mark, and another tab answers", async (name) => {
    const { methods, script } = largePages[name];
    const { seen } = await twoTabs((chrome, tab, other) =>
      Effect.gen(function* () {
        const events = yield* chrome.events;
        yield* chrome.call("Page.enable", {}, tab.sessionId);
        yield* tab.evaluate(script);
        const answers = [yield* tab.evaluate("1 + 1"), yield* other.evaluate("1 + 1")];
        const marks = (yield* PubSub.takeUpTo(events, Number.POSITIVE_INFINITY)).flatMap(({ method, sessionId, skipped }) => (skipped === true ? [[method, sessionId === tab.sessionId]] : []));
        return { answers, marks };
      }),
    );
    expect(seen).toEqual({ answers: [2, 2], marks: methods.map((method) => [method, true]) });
  }, 120_000);

  test("an answer over the budget fails its own call alone, and the open call of another tab gets its answer", async () => {
    const { seen } = await twoTabs((_chrome, tab, other) =>
      Effect.gen(function* () {
        const [open, failed] = yield* Effect.all(
          [
            other.evaluate("new Promise((resolve) => { globalThis.release = resolve; })"),
            Effect.gen(function* () {
              while ((yield* other.evaluate(`typeof globalThis.release === "function"`)) !== true) yield* Effect.sleep(Duration.millis(20));
              const failure = yield* Effect.flip(tab.evaluate(largeText));
              yield* other.evaluate("void release(7)").pipe(Effect.ignore);
              return failure._tag;
            }),
          ],
          { concurrency: 2 },
        );
        return { open, failed, after: yield* tab.evaluate("1 + 1") };
      }),
    );
    expect(seen).toEqual({ open: 7, failed: "AnswerTooLarge", after: 2 });
  }, 120_000);

  test("a target event over the budget ends the generation, and no process of the profile remains", async () => {
    const ended = await twoTabs((chrome, tab) =>
      Effect.gen(function* () {
        yield* chrome.call("Target.setDiscoverTargets", { discover: true });
        yield* Effect.ignore(tab.evaluate(`history.pushState(0, "", "/#" + "x".repeat(${1.5 * mebibyte}))`));
        return (yield* chrome.ended)._tag;
      }),
      mebibyte,
    );
    expect(ended).toEqual({ seen: "FrameTooLarge", left: [] });
  }, 120_000);

  test.skipIf(process.platform !== "linux")("a start without a display fails and names the missing display", async () => {
    const failure = await withEnvironment({ DISPLAY: "", WAYLAND_DISPLAY: "" }, () => withData((_, layout) => run(Effect.flip(Effect.scoped(generation({ executable, layout, admission: Effect.void }))))));
    expect(failure).toMatchObject({ _tag: "SetupFailed", setup: "the first answer of Chrome", detail: expect.stringContaining("no display, DISPLAY is not set") });
  }, 60_000);

  test("a first answer over the budget fails the start, and no process of the profile remains", async () => {
    await withData(async (_data, layout) => {
      const exit = await run(Effect.exit(Effect.scoped(generation({ executable, layout, admission: Effect.void, budget: 64 }))));
      expect({ failure: Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "none", left: await holders(layout) }).toEqual({ failure: expect.stringContaining("AnswerTooLarge"), left: [] });
    });
  }, 60_000);
});
