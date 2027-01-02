import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Exit, Logger, Scope } from "effect";
import { scratch } from "../../test/harness.ts";
import { bridge } from "../../test/bridge/library.ts";
import { appOf, engineWith, isAlive, linesOf, opened, outcomeOf, placeOf, settled, startedIn, workerProgram } from "../../test/bridge/worker.ts";
import { startWorker } from "./supervisor.ts";

const busy = (when: string) => `
import { writeFileSync } from "node:fs";
import path from "node:path";
let folder;
const spin = () => { writeFileSync(path.join(folder, "busy.json"), "true"); for (;;); };
export default ({ directory }) => { folder = directory; ${when === "after its start" ? "setTimeout(spin, 50);" : ""} };
export const close = ${when === "after its start" ? "() => null" : "spin"};`;

const endOf = async (result: Awaited<ReturnType<typeof opened>>["result"]) => (typeof result === "string" ? result : Promise.race([Effect.runPromise(result.end), Bun.sleep(5_000).then(() => "no end")]));

const pidOf = (result: Awaited<ReturnType<typeof opened>>["result"]) => (typeof result === "string" ? result : result.pid);

describe("the end of a worker", () => {
  test("waits for the library to close, and the lease on the tree ends with the process", async () => {
    const { worker, told } = await placeOf([appOf("export default () => null; export const close = () => new Promise((resolve) => setTimeout(resolve, 300, 'saved'));")]);
    const leases = async () => (await Effect.runPromise(worker.library.generations.trees(bridge))).map((tree) => tree.leases);
    const { result, close } = await opened(worker);
    const during = await leases();
    await close();
    expect({ during, after: await leases(), closed: told("closed"), isAlive: isAlive(Number(pidOf(result))) }).toEqual({ during: [1], after: [0], closed: "saved", isAlive: false });
  }, 60_000);

  test.each(["after its start", "while it closes"])("is certain for a library that loops for ever %s", async (when) => {
    const { worker, told } = await placeOf([appOf(busy(when))], { limits: { cleanEndMillis: 500 } });
    const { result, close } = await opened(worker);
    if (when === "after its start") await settled(() => told("busy") === true);
    const closed = await Promise.race([close().then(() => true), Bun.sleep(20_000).then(() => false)]);
    expect({ busy: told("busy"), closed, end: await endOf(result), isAlive: isAlive(Number(pidOf(result))) }).toEqual({ busy: true, closed: true, end: "exited", isAlive: false });
  }, 60_000);

  test("names a library that fails while it closes", async () => {
    const { worker } = await placeOf([appOf('export default () => null; export const close = () => { throw new Error("closing"); };')]);
    const { result, close } = await opened(worker);
    await close();
    expect(await endOf(result)).toBe("library");
  }, 60_000);

  test("keeps the account locked until the process is gone, also when the library fails", async () => {
    const free = path.join(scratch("marks"), "free");
    const thread = `
import { writeFileSync } from "node:fs";
import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
import { fileFence } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dir, "../fence-file.ts")).href)};
onmessage = ({ data }) => {
  for (let tries = 0; ; tries++) {
    if (Effect.runSync(Effect.scoped(fileFence(data)))._tag === "Taken") writeFileSync(${JSON.stringify(free)}, "free");
    if (tries === 20) postMessage("held");
  }
};`;
    const body = `import path from "node:path";
export default ({ directory }) => new Promise((_, reject) => {
  const thread = new Worker(new URL("./thread.mjs", import.meta.url));
  thread.onmessage = () => reject(new Error("library"));
  thread.postMessage(path.join(directory, "writer.lock"));
});`;
    const { worker } = await placeOf([appOf(body, { "thread.mjs": thread })]);
    const outcomes = [await outcomeOf(worker), await outcomeOf(worker), await outcomeOf(worker)];
    expect({ outcomes, wasFree: existsSync(free) }).toEqual({ outcomes: ["library", "library", "library"], wasFree: false });
  }, 60_000);

  test("comes with the end of its owner while the library starts", async () => {
    const starts = path.join(scratch("marks"), "starts");
    const { worker } = await placeOf([appOf("export default () => new Promise(() => {});")], { program: { ...workerProgram, args: [...workerProgram.args, JSON.stringify({ starts })] } });
    const scope = Scope.makeUnsafe();
    await Effect.runPromise(Scope.provide(startWorker(worker), scope));
    await settled(() => linesOf(starts).length === 1);
    const [pid = 0] = startedIn(starts);
    const during = isAlive(pid);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect({ during, after: isAlive(pid) }).toEqual({ during: true, after: false });
  }, 60_000);

  test("is the last signal to its process id", async () => {
    const { worker } = await placeOf([appOf("export default () => void setTimeout(() => process.exit(3), 100);")]);
    const { result, close } = await opened(worker);
    const end = await endOf(result);
    const signals = spyOn(process, "kill");
    try {
      await close();
      expect({ end, signals: signals.mock.calls }).toEqual({ end: "exited", signals: [] });
    } finally {
      signals.mockRestore();
    }
  }, 60_000);

  test("closes the output for a process of another group that still holds it", async () => {
    const mark = path.join(scratch("marks"), "holder");
    const holder = `require("node:fs").writeFileSync(${JSON.stringify(mark)}, String(process.pid)); setTimeout(() => setInterval(() => { try { require("node:fs").writeSync(1, "x"); } catch { process.exit(); } }, 50), 3000);`;
    const { worker } = await placeOf([appOf(`import { spawn } from "node:child_process"; import { existsSync } from "node:fs";
spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { stdio: "inherit", detached: true });
export default async () => { while (!existsSync(${JSON.stringify(mark)})) await Bun.sleep(10); process.exit(3); };`)]);
    const outcome = await outcomeOf(worker);
    const pid = Number(await Bun.file(mark).text());
    try {
      expect({ outcome, isGone: await settled(() => !isAlive(pid)) }).toEqual({ outcome: "exited", isGone: true });
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 60_000);

  test("takes a process along that the library started", async () => {
    const body = `import { spawn } from "node:child_process";
export default () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: process.env }).pid;`;
    const { worker, told } = await placeOf([appOf(body)]);
    const { close } = await opened(worker);
    const child = Number(told());
    const during = isAlive(child);
    await close();
    expect({ during, isGone: await settled(() => !isAlive(child)) }).toEqual({ during: true, isGone: true });
  }, 60_000);

  test("comes with the end of the engine, also while the library loops for ever, and frees the account", async () => {
    const helped = `import { spawn } from "node:child_process"; const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: process.env });
${busy("after its start").replace("folder = directory;", 'folder = directory; writeFileSync(path.join(folder, "helper.json"), String(helper.pid));')}`;
    const { worker, told, started, stop } = await engineWith([appOf(helped)]);
    const { pid } = await started;
    const helper = Number(told("helper"));
    try {
      const isBusy = await settled(() => told("busy") === true);
      const refused = await outcomeOf({ ...worker, limits: { lockMillis: 200 } });
      await stop();
      const isGone = await settled(() => !isAlive(pid) && !isAlive(helper));
      const next = await outcomeOf({ ...worker, limits: { lockMillis: 200, cleanEndMillis: 200 } });
      expect({ isBusy, refused, isGone, next, folders: readdirSync(worker.workingFolders) }).toEqual({ isBusy: true, refused: "lock held", isGone: true, next: "ready", folders: [] });
    } finally {
      await stop();
      for (const each of [pid, helper]) if (isAlive(each)) process.kill(each, "SIGKILL");
    }
  }, 60_000);
});

describe("the working folder of a worker", () => {
  const foldersOf = ({ workingFolders }: { readonly workingFolders: string }) => readdirSync(workingFolders);

  const holding = async (folder: string) => {
    const child = Bun.spawn([process.execPath, "-e", "console.log('here'); setInterval(() => {}, 1000)"], { cwd: folder, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    await child.stdout.getReader().read();
    return async () => {
      child.kill("SIGKILL");
      await child.exited;
    };
  };

  test("is removed by the next start when it was left behind under the process id of this engine, and the one of a living worker stays", async () => {
    const { worker } = await placeOf([appOf("export default () => null;")]);
    const { close } = await opened(worker);
    const living = foldersOf(worker);
    mkdirSync(path.join(worker.workingFolders, `${process.pid}-left`));
    const second = await outcomeOf({ ...worker, limits: { lockMillis: 200 } });
    const during = foldersOf(worker);
    await close();
    expect({ count: living.length, second, during, after: foldersOf(worker) }).toEqual({ count: 1, second: "lock held", during: living, after: [] });
  }, 60_000);

  test.skipIf(process.platform !== "win32")("goes once a process that holds it ends, and a longer hold leaves it to the next start", async () => {
    const { worker } = await placeOf([appOf("export default () => null;")]);
    const logs: string[] = [];
    const logger = Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]);
    const endedWhile = async (holdMillis: number) => {
      const scope = Scope.makeUnsafe();
      const { pid } = await Effect.runPromise(Effect.provide(Scope.provide(startWorker(worker), scope), logger));
      const [name = ""] = foldersOf(worker);
      const release = await holding(path.join(worker.workingFolders, name));
      const released = settled(() => !isAlive(pid)).then(() => Bun.sleep(holdMillis)).then(release);
      await Effect.runPromise(Effect.provide(Scope.close(scope, Exit.void), logger));
      const left = foldersOf(worker).length;
      await released;
      return left;
    };
    const short = await endedWhile(300);
    const long = await endedWhile(3_000);
    const next = await outcomeOf(worker);
    expect({ short, long, next, after: foldersOf(worker), told: logs.filter((line) => line.includes("folder")) }).toEqual({ short: 0, long: 1, next: "ready", after: [], told: ["the working folder of an ended bridge worker stays: EBUSY"] });
  }, 60_000);
});

describe("two workers of one account", () => {
  const marking = `import { appendFileSync } from "node:fs"; import path from "node:path";
export default ({ directory }) => appendFileSync(path.join(directory, "runs"), "ran\\n");`;

  test("the second one gives up while the first one lives, and its library never runs", async () => {
    const { worker, file } = await placeOf([appOf(marking)]);
    const first = await opened(worker);
    const second = await outcomeOf({ ...worker, limits: { lockMillis: 300 } });
    expect({ second, isAlive: isAlive(Number(pidOf(first.result))), runs: await Bun.file(file("runs")).text() }).toEqual({ second: "lock held", isAlive: true, runs: "ran\n" });
    await first.close();
  }, 60_000);

  test("the second one starts once the first one is gone", async () => {
    const { worker, file } = await placeOf([appOf(marking)]);
    const first = await opened(worker);
    const second = opened(worker);
    await Bun.sleep(700);
    const during = await Bun.file(file("runs")).text();
    await first.close();
    const { result, close } = await second;
    expect({ during, second: typeof result, after: await Bun.file(file("runs")).text() }).toEqual({ during: "ran\n", second: "object", after: "ran\nran\n" });
    await close();
  }, 60_000);
});
