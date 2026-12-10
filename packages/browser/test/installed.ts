import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Duration, Effect, Exit } from "effect";
import { locate } from "../locator.ts";
import { generation } from "../supervisor.ts";
import { foreground } from "./foreground.ts";
import { alive, holders, run, withData } from "./support.ts";

const userDumps =
  process.platform === "win32"
    ? path.join(process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local"), "Google", "Chrome", "User Data", "Crashpad")
    : process.platform === "darwin"
      ? path.join(homedir(), "Library", "Application Support", "Google", "Chrome", "Crashpad")
      : path.join(homedir(), ".config", "google-chrome", "Crash Reports");

const stopRounds = 10;
const stopRoundP95UnderLoadMs = 36_000;
const stopMarginMs = 60_000;

const dumpWait = process.platform === "win32" ? undefined : Duration.seconds(10);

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

let executable = "";
let anchor: Bun.Subprocess | undefined;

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

  test("ten stops with one open page each end at step 1, the leader within 5 s and no process of the profile within 25 s after it", async () => {
    const stops: Array<{ readonly step: number; readonly leaderMs: number | undefined; readonly zeroMs: number | undefined; readonly resolved: boolean; readonly pages: number; readonly version: string; readonly left: ReadonlyArray<number> }> = [];
    for (let stop = 0; stop < stopRounds; stop++) {
      await withData(async (_data, layout) => {
        const observed = await run(
          Effect.gen(function* () {
            const opened = yield* Effect.scoped(
              Effect.gen(function* () {
                const started = yield* generation({ executable, layout, admission: Effect.void });
                yield* started.call("Target.createTarget", { url: "about:blank", background: true });
                const targets = (yield* started.call("Target.getTargets")) as { readonly targetInfos: ReadonlyArray<{ readonly type: string }> };
                return { started, pages: targets.targetInfos.filter((target) => target.type === "page").length };
              }),
            );
            const stopped = yield* opened.started.stopped;
            return { step: stopped.step, leaderMs: stopped.leaderMs, zeroMs: stopped.zeroMs, resolved: stopped.resolved, pages: opened.pages, version: opened.started.version.product };
          }),
        );
        const recorded = { ...observed, left: await holders(layout) };
        console.log(`stop ${stop + 1}: ${JSON.stringify(recorded)}`);
        stops.push(recorded);
      });
    }
    expect(
      stops.map((stopped) => ({
        step: stopped.step,
        leaderWithin: (stopped.leaderMs ?? Infinity) < 5000,
        zeroWithin: stopped.resolved && (stopped.zeroMs ?? Infinity) - (stopped.leaderMs ?? 0) <= 25_000,
        pages: stopped.pages,
        left: stopped.left,
      })),
    ).toEqual(Array.from({ length: stopRounds }, () => ({ step: 1, leaderWithin: true, zeroWithin: true, pages: 1, left: [] })));
  }, stopRounds * stopRoundP95UnderLoadMs + stopMarginMs);

  test("a renderer crash with a marked page leaves no file with the marker outside the generation, and Crashpad records no upload", async () => {
    await withData(async (data, layout) => {
      const marker = `ownmcp-crash-marker-${crypto.randomUUID()}`;
      const page = `data:text/html,<p>${marker}</p><script>globalThis.held = ${JSON.stringify(marker)}.repeat(4096)</script>`;
      const before = new Set(dumpsIn(data));
      const observed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* generation({ executable, layout, admission: Effect.void });
            const created = (yield* opened.call("Target.createTarget", { url: page, background: true })) as { readonly targetId: string };
            yield* Effect.sleep(Duration.millis(1000));
            const attached = (yield* opened.call("Target.attachToTarget", { targetId: created.targetId, flatten: true })) as { readonly sessionId: string };
            yield* Effect.ignore(opened.call("Page.crash", undefined, attached.sessionId, Duration.seconds(2)));
            const deadline = Date.now() + Duration.toMillis(dumpWait ?? Duration.seconds(5));
            while (dumpsIn(opened.crashDumps).length === 0 && Date.now() < deadline) yield* Effect.sleep(Duration.millis(100));
            yield* Effect.sleep(Duration.millis(1000));
            return {
              directory: opened.directory,
              crashDumps: opened.crashDumps,
              generation: dumpsIn(opened.crashDumps).length,
              markedInGeneration: filesIn(opened.crashDumps).filter((file) => marked(file, marker)).length,
              uploads: uploadRecord(opened.crashDumps),
              newDumps: dumpsIn(data).filter((file) => !file.startsWith(opened.crashDumps) && !before.has(file)),
            };
          }),
        ),
      );
      const markedOutside = crashFilesIn(data).filter((file) => !file.startsWith(observed.crashDumps) && marked(file, marker));
      const markedInUser = filesIn(userDumps).filter((file) => marked(file, marker));
      console.log(`crash: ${JSON.stringify({ ...observed, markedOutside, markedInUser })}`);
      expect({
        markedInUser,
        markedOutside,
        newDumps: observed.newDumps,
        uploadAttempted: observed.uploads.lastAttempt !== 0,
        generation: dumpWait === undefined ? "optional" : observed.generation > 0,
        removed: !existsSync(observed.directory),
      }).toEqual({ markedInUser: [], markedOutside: [], newDumps: [], uploadAttempted: false, generation: dumpWait === undefined ? "optional" : true, removed: true });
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

  test("a reply frame over the budget fails the generation, and no process of the profile remains", async () => {
    await withData(async (_data, layout) => {
      const exit = await run(Effect.exit(Effect.scoped(generation({ executable, layout, admission: Effect.void, budget: 64 }))));
      expect({ failure: Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "none", left: await holders(layout) }).toEqual({ failure: expect.stringContaining("FrameTooLarge"), left: [] });
    });
  }, 60_000);
});
