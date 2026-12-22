import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { clearDisplay, privateDisplay } from "./display.ts";
import { processTable, type Row } from "./processes.ts";
import { accountLayout } from "./profile.ts";
import { alive, run, withData } from "./test/support.ts";

const childEntry = path.join(import.meta.dir, "test", "display-child.ts");

const quiet = { stdin: "ignore", stderr: "ignore" } as const;

const lineOf = async (stdout: ReadableStream<Uint8Array>) => new TextDecoder().decode((await stdout.getReader().read()).value).trim();

const helpersOf = async (data: string, account: string) => {
  const { root } = accountLayout(data, account);
  const rows = (await run(processTable())).filter(({ name, args }) => (name === "Xvfb" || name === "openbox") && args?.some((arg) => arg.startsWith(root)));
  return rows.map(({ pid }) => pid).toSorted((left, right) => left - right);
};

const abandoned = async (data: string, account: string) => {
  const child = Bun.spawn([process.execPath, childEntry, data, account], { ...quiet, stdout: "pipe" });
  await lineOf(child.stdout);
  child.kill("SIGKILL");
  await child.exited;
  return helpersOf(data, account);
};

const ended = (pids: ReadonlyArray<number>) => {
  for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
};

describe.skipIf(process.platform !== "linux")("the private display of an account", () => {
  test("L2: a client without the cookie of the account cannot open its display, and a client with the cookie can", async () => {
    await withData(async (data) => {
      const opened = await run(
        Effect.scoped(
          Effect.map(privateDisplay(accountLayout(data, "a")), (display) => {
            const opens = (authority: string) => Bun.spawnSync(["xprop", "-root"], { env: { ...process.env, ...display, XAUTHORITY: authority }, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
            return { with: opens(display.XAUTHORITY), without: opens("/dev/null") };
          }),
        ),
      );
      expect(opened).toEqual({ with: true, without: false });
    });
  }, 30_000);

  test("clearing the display that a killed engine left for a ends its two processes and leaves the display of b, the user's own Xvfb and openbox and a tail on the openbox.xml of a running", async () => {
    await withData(async (data) => {
      const own = path.join(data, "own");
      mkdirSync(own);
      writeFileSync(path.join(own, "xauth"), "");
      writeFileSync(path.join(own, "openbox.xml"), '<openbox_config xmlns="http://openbox.org/3.4/rc"/>');
      const a = await abandoned(data, "a");
      const b = await abandoned(data, "b");
      const server = Bun.spawn(["Xvfb", "-displayfd", "1", "-nolisten", "tcp", "-auth", path.join(own, "xauth")], { ...quiet, stdout: "pipe" });
      const manager = Bun.spawn(["openbox", "--config-file", path.join(own, "openbox.xml"), "--startup", "echo ready"], { ...quiet, env: { ...process.env, DISPLAY: `:${await lineOf(server.stdout)}` }, stdout: "pipe" });
      const tail = Bun.spawn(["tail", "-f", path.join(accountLayout(data, "a").root, "display", "openbox.xml")], { ...quiet, stdout: "ignore" });
      const others = [...b, server.pid, manager.pid, tail.pid];
      try {
        await lineOf(manager.stdout);
        const before = [a, others].map((pids) => pids.map(alive));
        await run(clearDisplay(accountLayout(data, "a")));
        await Bun.sleep(300);
        expect({ before, after: [a, others].map((pids) => pids.map(alive)) }).toEqual({
          before: [
            [true, true],
            [true, true, true, true, true],
          ],
          after: [
            [false, false],
            [true, true, true, true, true],
          ],
        });
      } finally {
        ended([...a, ...others]);
        await Promise.all([server.exited, manager.exited, tail.exited]);
      }
    });
  }, 60_000);

  test("clearing the display of a leaves its two processes running where they belong to another user", async () => {
    await withData(async (data) => {
      const pids = await abandoned(data, "a");
      try {
        const foreign = Effect.map(processTable(), (rows) => rows.map((row): Row => ({ ...row, owner: (row.owner ?? 0) + 1 })));
        await run(clearDisplay(accountLayout(data, "a"), foreign));
        await Bun.sleep(300);
        expect(pids.map(alive)).toEqual([true, true]);
      } finally {
        ended(pids);
      }
    });
  }, 30_000);
});
