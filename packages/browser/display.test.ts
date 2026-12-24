import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Exit, Scope } from "effect";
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

const lockOf = (number: number) => `/tmp/.X${number}-lock`;

const socketOf = (number: number) => `/tmp/.X11-unix/X${number}`;

const abstract = (number: number) => readFileSync("/proc/net/unix", "utf8").includes(` @${socketOf(number)}\n`);

const firstFree = () => {
  let number = 99;
  while (existsSync(lockOf(number)) || existsSync(socketOf(number)) || abstract(number)) number += 1;
  return number;
};

const filesAt = (number: number) => ({ lock: existsSync(lockOf(number)) ? readFileSync(lockOf(number), "utf8") : "none", socket: lstatSync(socketOf(number), { throwIfNoEntry: false })?.ino ?? 0 });

const wrapped = (data: string, script: string) => {
  const directory = path.join(data, "programs");
  const real = Bun.which("Xvfb") ?? "";
  mkdirSync(directory);
  writeFileSync(path.join(directory, "Xvfb"), `#!/bin/sh\n${script}\nexec ${real} "$@"\n`);
  chmodSync(path.join(directory, "Xvfb"), 0o755);
  return { ...process.env, PATH: `${directory}:${process.env["PATH"] ?? ""}` };
};

const displayed = (data: string, account: string, env: Readonly<Record<string, string | undefined>> = process.env) => {
  const child = Bun.spawn([process.execPath, childEntry, data, account], { ...quiet, env, stdout: "pipe", stderr: "pipe" });
  const started = async () => {
    const line = await lineOf(child.stdout);
    return line === "" ? (await new Response(child.stderr).text()) : Number(JSON.parse(line).DISPLAY.slice(1));
  };
  const engineCrashes = async () => {
    child.kill("SIGKILL");
    await child.exited;
  };
  const crashes = async () => {
    const helpers = await helpersOf(data, account);
    ended(helpers);
    await engineCrashes();
    while (helpers.some(alive)) await Bun.sleep(20);
  };
  return { started, crashes, engineCrashes };
};

const desktops = {
  "a socket file alone": { args: ["-nolisten", "local"], keepsLock: false },
  "an abstract name alone": { args: ["-nolisten", "unix"], keepsLock: false },
  "a socket file and a lock file": { args: ["-nolisten", "local"], keepsLock: true },
} as const;

describe.skipIf(process.platform !== "linux")("the private display beside a desktop", () => {
  test.each(["a socket file alone", "an abstract name alone", "a socket file and a lock file"] as const)("leaves the number and the files of a desktop with %s as they are, and a program still opens on that desktop", async (kind) => {
    const { args, keepsLock } = desktops[kind];
    await withData(async (data) => {
      const number = firstFree();
      const desktop = Bun.spawn(["Xvfb", `:${number}`, "-displayfd", "1", "-nolisten", "tcp", ...args], { ...quiet, stdout: "pipe" });
      try {
        await lineOf(desktop.stdout);
        if (keepsLock) writeFileSync(lockOf(number), `${String(desktop.pid).padStart(10)}\n`);
        const opens = () => Bun.spawnSync(["xprop", "-root"], { env: { ...process.env, DISPLAY: `:${number}` }, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
        const before = filesAt(number);
        const beside = await run(Effect.scoped(Effect.map(privateDisplay(accountLayout(data, "a")), ({ DISPLAY }) => ({ own: DISPLAY === `:${number}`, files: filesAt(number), opens: opens() }))));
        expect({ beside, after: filesAt(number), opens: opens() }).toEqual({ beside: { own: false, files: before, opens: true }, after: before, opens: true });
      } finally {
        desktop.kill();
        await desktop.exited;
        rmSync(lockOf(number), { force: true });
      }
    });
  }, 30_000);

  test("leaves the lock file of a running desktop alone that has no socket", async () => {
    await withData(async (data) => {
      const number = firstFree();
      const text = `${String(process.pid).padStart(10)}\n`;
      writeFileSync(lockOf(number), text);
      try {
        const display = await run(Effect.scoped(Effect.map(privateDisplay(accountLayout(data, "a")), ({ DISPLAY }) => DISPLAY)));
        expect({ own: display === `:${number}`, files: filesAt(number) }).toEqual({ own: false, files: { lock: text, socket: 0 } });
      } finally {
        rmSync(lockOf(number), { force: true });
      }
    });
  }, 30_000);

  test("takes the next number when a desktop takes the chosen one right before the start, and leaves that desktop as it is", async () => {
    await withData(async (data) => {
      const number = firstFree();
      const real = Bun.which("Xvfb") ?? "";
      const desktop = path.join(data, "desktop");
      const env = wrapped(data, `if [ "$1" = ":${number}" ]; then setsid ${real} :${number} -displayfd 3 -nolisten tcp 3> ${desktop}.ready > /dev/null 2>&1 & echo $! > ${desktop}.pid; while [ ! -s ${desktop}.ready ]; do sleep 0.05; done; fi`);
      const display = displayed(data, "a", env);
      try {
        const started = await display.started();
        const opens = () => Bun.spawnSync(["xprop", "-root"], { env: { ...process.env, DISPLAY: `:${number}` }, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
        expect({ next: typeof started === "number" && started > number, files: filesAt(number), opens: opens() }).toEqual({ next: true, files: { lock: "none", socket: expect.any(Number) }, opens: true });
      } finally {
        await display.crashes();
        process.kill(Number(readFileSync(`${desktop}.pid`, "utf8")));
      }
    });
  }, 30_000);

  test.each(["nothing", "the files of a crash"] as const)("gives each of four engines that start at once a display of its own, over %s", async (before) => {
    await withData(async (data) => {
      if (before === "the files of a crash") {
        const crashed = displayed(data, "crashed");
        await crashed.started();
        await crashed.crashes();
      }
      const env = wrapped(data, "sleep 0.5");
      const engines = ["a", "b", "c", "d"].map((account) => displayed(data, account, env));
      try {
        const started = await Promise.all(engines.map((engine) => engine.started()));
        expect({ numbers: started.map((one) => typeof one), different: new Set(started).size }).toEqual({ numbers: ["number", "number", "number", "number"], different: 4 });
      } finally {
        for (const engine of engines) await engine.crashes();
      }
    });
  }, 60_000);

  test.each(["ends", "is cleared after a crash of its engine"] as const)("leaves the files of another display that has its number by the time it %s", async (way) => {
    await withData(async (data) => {
      const layout = accountLayout(data, "a");
      const scope = Scope.makeUnsafe();
      const crashing = way === "ends" ? undefined : displayed(data, "a");
      const number = crashing === undefined ? Number((await run(Scope.provide(privateDisplay(layout), scope))).DISPLAY.slice(1)) : Number(await crashing.started());
      const helpers = await helpersOf(data, "a");
      const text = `${String(process.pid).padStart(10)}\n`;
      rmSync(lockOf(number), { force: true });
      rmSync(socketOf(number), { force: true });
      writeFileSync(lockOf(number), text);
      const other = Bun.listen({ unix: socketOf(number), socket: { data: () => {} } });
      try {
        const before = filesAt(number);
        if (crashing === undefined) await run(Scope.close(scope, Exit.void));
        else {
          await crashing.engineCrashes();
          await run(clearDisplay(layout));
        }
        expect({ before: { lock: before.lock, served: before.socket > 0 }, after: filesAt(number), left: helpers.filter(alive) }).toEqual({ before: { lock: text, served: true }, after: before, left: [] });
      } finally {
        ended(helpers);
        other.stop(true);
        rmSync(lockOf(number), { force: true });
        rmSync(socketOf(number), { force: true });
      }
    });
  }, 30_000);

  test("takes its own number again after each crash, so no files pile up", async () => {
    await withData(async (data) => {
      const numbers: Array<number | string> = [];
      for (let crash = 0; crash < 3; crash += 1) {
        const display = displayed(data, "a");
        numbers.push(await display.started());
        await display.crashes();
      }
      const [first] = numbers;
      const left = typeof first === "number" ? { lock: existsSync(lockOf(first)), socket: existsSync(socketOf(first)) } : undefined;
      const last = await run(Effect.scoped(Effect.map(privateDisplay(accountLayout(data, "a")), ({ DISPLAY }) => DISPLAY)));
      expect({ same: new Set(numbers).size, left, last, after: typeof first === "number" ? filesAt(first) : undefined }).toEqual({ same: 1, left: { lock: true, socket: true }, last: `:${first}`, after: { lock: "none", socket: 0 } });
    });
  }, 60_000);

  test("names the last words of an Xvfb that ends, without the folder of the account", async () => {
    await withData(async (data) => {
      const { root } = accountLayout(data, "a");
      const env = wrapped(data, `printf 'Fatal server error:\\n(EE) Cannot read ${root}/display/xauth(EE) \\n\\n' >&2; exit 1`);
      const started = String(await displayed(data, "a", env).started());
      expect({ named: started.includes("no answer: Cannot read [folder]/display/xauth"), folder: started.includes(root) }).toEqual({ named: true, folder: false });
    });
  }, 30_000);

  test("names the last words of an Xvfb that listens and then finds no keymap", async () => {
    await withData(async (data) => {
      const keymap = `/tmp/server-${firstFree()}.xkm`;
      mkdirSync(path.join(keymap, "kept"), { recursive: true });
      try {
        expect(String(await displayed(data, "a").started())).toContain("no answer: Failed to activate virtual core keyboard: 2");
      } finally {
        rmSync(keymap, { recursive: true });
      }
    });
  }, 30_000);
});
