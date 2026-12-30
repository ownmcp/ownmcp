import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { bridge } from "../../test/bridge/library.ts";
import { appOf, engineWith, isAlive, opened, outcomeOf, placeOf, settled } from "../../test/bridge/worker.ts";

const busy = (when: string) => `
import { writeFileSync } from "node:fs";
import path from "node:path";
let folder;
const spin = () => { writeFileSync(path.join(folder, "busy.json"), "true"); for (;;); };
export default ({ directory }) => { folder = directory; ${when === "after its start" ? "setTimeout(spin, 50);" : ""} };
export const close = ${when === "after its start" ? "() => null" : "spin"};`;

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
    expect({ busy: told("busy"), closed, isAlive: isAlive(Number(pidOf(result))) }).toEqual({ busy: true, closed: true, isAlive: false });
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
    const { worker, told, started, stop } = await engineWith([appOf(busy("after its start"))]);
    const { pid } = await started;
    try {
      const isBusy = await settled(() => told("busy") === true);
      const refused = await outcomeOf({ ...worker, limits: { lockMillis: 200 } });
      await stop();
      const isGone = await settled(() => !isAlive(pid));
      expect({ isBusy, refused, isGone, next: await outcomeOf({ ...worker, limits: { lockMillis: 200, cleanEndMillis: 200 } }) }).toEqual({ isBusy: true, refused: "lock held", isGone: true, next: "ready" });
    } finally {
      await stop();
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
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
