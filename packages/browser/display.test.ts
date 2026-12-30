import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

const running = async (pids: ReadonlyArray<number>) => {
  const rows = await run(processTable());
  return pids.map((pid) => rows.some((row) => row.pid === pid && !row.zombie && row.args !== undefined));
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
    await withData((data) =>
      withNumber(async (number) => {
        const own = path.join(data, "own");
        mkdirSync(own);
        writeFileSync(path.join(own, "xauth"), "");
        writeFileSync(path.join(own, "openbox.xml"), '<openbox_config xmlns="http://openbox.org/3.4/rc"/>');
        const a = await abandoned(data, "a");
        const b = await abandoned(data, "b");
        const server = Bun.spawn(["Xvfb", `:${number}`, "-displayfd", "1", "-nolisten", "tcp", "-auth", path.join(own, "xauth")], { ...quiet, stdout: "pipe" });
        const manager = Bun.spawn(["openbox", "--config-file", path.join(own, "openbox.xml"), "--startup", "echo ready"], { ...quiet, env: { ...process.env, DISPLAY: `:${await lineOf(server.stdout)}` }, stdout: "pipe" });
        const tail = Bun.spawn(["tail", "-f", path.join(accountLayout(data, "a").root, "display", "openbox.xml")], { ...quiet, stdout: "ignore" });
        const others = [...b, server.pid, manager.pid, tail.pid];
        try {
          await lineOf(manager.stdout);
          const before = await Promise.all([a, others].map(running));
          await run(clearDisplay(accountLayout(data, "a")));
          await Bun.sleep(300);
          expect({ before, after: await Promise.all([a, others].map(running)) }).toEqual({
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
          server.kill();
          await server.exited;
          ended([...a, ...others]);
          await Promise.all([manager.exited, tail.exited]);
        }
      }),
    );
  }, 60_000);

  test("clearing the display of a leaves its two processes running where they belong to another user", async () => {
    await withData(async (data) => {
      const pids = await abandoned(data, "a");
      try {
        const foreign = Effect.map(processTable(), (rows) => rows.map((row): Row => ({ ...row, owner: (row.owner ?? 0) + 1 })));
        await run(clearDisplay(accountLayout(data, "a"), foreign));
        await Bun.sleep(300);
        expect(await running(pids)).toEqual([true, true]);
      } finally {
        ended(pids);
      }
    });
  }, 30_000);
});

const lockOf = (number: number) => `/tmp/.X${number}-lock`;

const draftOf = (number: number) => `/tmp/.tX${number}-lock`;

const socketOf = (number: number) => `/tmp/.X11-unix/X${number}`;

const abstract = (number: number) => readFileSync("/proc/net/unix", "utf8").includes(` @${socketOf(number)}\n`);

const isUnused = (number: number) => ![lockOf(number), draftOf(number), socketOf(number)].some((file) => lstatSync(file, { throwIfNoEntry: false }) !== undefined) && !abstract(number);

const ownLock = `${String(process.pid).padStart(10)}\n`;

const lock = (number: number) => {
  const text = `/tmp/.ownmcp-display-test-${process.pid}`;
  writeFileSync(text, ownLock);
  try {
    linkSync(text, lockOf(number));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(text);
  }
};

const unlock = (number: number) => {
  if (lstatSync(lockOf(number), { throwIfNoEntry: false })?.isFile() && readFileSync(lockOf(number), "utf8") === ownLock) rmSync(lockOf(number));
};

const beyondOtherStarts = 24;

const withNumber = async <A>(use: (number: number) => Promise<A>) => {
  const unused: Array<number> = [];
  for (let number = 99; unused.length < beyondOtherStarts; number += 1) if (isUnused(number)) unused.push(number);
  const locked = unused.toReversed().filter(lock);
  const [number] = locked;
  if (number === undefined) throw new Error("another run took each unused display number");
  try {
    return await use(number);
  } finally {
    locked.forEach(unlock);
  }
};

const untilPassed = async (use: (number: number) => Promise<string>) => {
  while (await withNumber(async (number) => Number((await use(number)).slice(1)) < number));
};

const filesAt = (number: number) => ({ lock: existsSync(lockOf(number)) ? readFileSync(lockOf(number), "utf8") : "none", socket: lstatSync(socketOf(number), { throwIfNoEntry: false })?.ino ?? 0 });

const wrapped = (data: string, script: string, program = "Xvfb") => {
  const directory = path.join(data, "programs");
  const real = Bun.which(program) ?? "";
  mkdirSync(directory);
  writeFileSync(path.join(directory, program), `#!/bin/sh\n${script}\nexec ${real} "$@"\n`);
  chmodSync(path.join(directory, program), 0o755);
  return { ...process.env, PATH: `${directory}:${process.env["PATH"] ?? ""}` };
};

const overtaken = (data: string, then: string) => {
  const file = path.join(data, "desktop");
  const lines = [
    `if [ ! -e ${file} ]; then`,
    `real=${Bun.which("Xvfb")}; number=\${1#:}; lock=/tmp/.X$number-lock`,
    `setsid $real $1 -displayfd 3 -nolisten tcp 3> ${file}.ready > /dev/null 2>&1 & desktop=$!`,
    `while [ ! -s ${file}.ready ] && kill -0 $desktop 2> /dev/null; do sleep 0.05; done`,
    `if [ ! -s ${file}.ready ]; then echo "(EE) Server is already active for display $number" >&2; exit 1; fi`,
    `echo "{ \\"pid\\": $desktop, \\"number\\": $number }" > ${file}`,
    then,
    "fi",
  ];
  const taken = () => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { readonly pid: number; readonly number: number }) : undefined);
  const ends = async () => {
    const pid = taken()?.pid;
    if (pid === undefined || !alive(pid)) return;
    process.kill(pid);
    while (alive(pid)) await Bun.sleep(20);
  };
  return { env: wrapped(data, lines.join("\n")), taken, ends };
};

const isBeingTried = (number: number) => {
  const holder = Number(filesAt(number).lock);
  return holder > 0 && alive(holder);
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
  const cleared = async () => {
    await engineCrashes();
    await run(clearDisplay(accountLayout(data, account)));
  };
  return { started, crashes, engineCrashes, cleared };
};

const failureOf = async (data: string, env: Readonly<Record<string, string | undefined>>) => {
  const display = displayed(data, "a", env);
  try {
    return String(await Promise.race([display.started(), Bun.sleep(10_000)]));
  } finally {
    await display.cleared();
  }
};

const desktops = {
  "a socket file alone": { args: ["-nolisten", "local"], keepsLock: false },
  "an abstract name alone": { args: ["-nolisten", "unix"], keepsLock: false },
  "a socket file and a lock file": { args: ["-nolisten", "local"], keepsLock: true },
} as const;

describe.skipIf(process.platform !== "linux")("the private display beside a desktop", () => {
  test.each(["a socket file alone", "an abstract name alone", "a socket file and a lock file"] as const)("leaves the number and the files of a desktop with %s as they are, and a program still opens on that desktop", async (kind) => {
    const { args, keepsLock } = desktops[kind];
    await withData((data) =>
      untilPassed(async (number) => {
        const desktop = Bun.spawn(["Xvfb", `:${number}`, "-displayfd", "1", "-nolisten", "tcp", ...args], { ...quiet, stdout: "pipe" });
        try {
          await lineOf(desktop.stdout);
          if (!keepsLock) unlock(number);
          const opens = () => Bun.spawnSync(["xprop", "-root"], { env: { ...process.env, DISPLAY: `:${number}` }, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
          const before = filesAt(number);
          const { display, ...beside } = await run(Effect.scoped(Effect.map(privateDisplay(accountLayout(data, "a")), ({ DISPLAY }) => ({ display: DISPLAY, own: DISPLAY === `:${number}`, files: filesAt(number), opens: opens() }))));
          expect({ beside, after: filesAt(number), opens: opens() }).toEqual({ beside: { own: false, files: before, opens: true }, after: before, opens: true });
          return display;
        } finally {
          desktop.kill();
          await desktop.exited;
        }
      }),
    );
  }, 30_000);

  test("leaves the lock file of a running desktop alone that has no socket", async () => {
    await withData((data) =>
      untilPassed(async (number) => {
        const display = await run(Effect.scoped(Effect.map(privateDisplay(accountLayout(data, "a")), ({ DISPLAY }) => DISPLAY)));
        expect({ own: display === `:${number}`, files: filesAt(number) }).toEqual({ own: false, files: { lock: ownLock, socket: 0 } });
        return display;
      }),
    );
  }, 30_000);

  test.skipIf(process.getuid?.() === 0)("leaves the lock file of another user alone whose process has ended", async () => {
    await withData((data) =>
      untilPassed(async (number) => {
        unlock(number);
        symlinkSync("/proc/sys/kernel/pid_max", lockOf(number));
        try {
          const display = await run(Effect.scoped(Effect.map(privateDisplay(accountLayout(data, "a")), ({ DISPLAY }) => DISPLAY)));
          expect({ own: display === `:${number}`, files: filesAt(number) }).toEqual({ own: false, files: { lock: readFileSync("/proc/sys/kernel/pid_max", "utf8"), socket: 0 } });
          return display;
        } finally {
          rmSync(lockOf(number), { force: true });
        }
      }),
    );
  }, 30_000);

  test("passes over a number whose lock file another Xvfb began to write", async () => {
    await withData((data) =>
      untilPassed(async (number) => {
        const draft = draftOf(number);
        writeFileSync(draft, "");
        unlock(number);
        try {
          const display = await run(Effect.scoped(Effect.map(privateDisplay(accountLayout(data, "a")), ({ DISPLAY }) => DISPLAY)));
          expect({ own: display === `:${number}`, draft: existsSync(draft) }).toEqual({ own: false, draft: true });
          return display;
        } finally {
          rmSync(draft, { force: true });
        }
      }),
    );
  }, 30_000);

  test.each([
    ["ends at once", ""],
    ["has the lock file of that number for a while", "until (set -C; printf '%10d\\n' $$ > $lock) 2> /dev/null; do kill -0 $(cat $lock) 2> /dev/null || rm -f $lock; sleep 0.02; done; sleep 0.5; rm $lock; exit 1"],
  ] as const)("takes the next number when a desktop takes the chosen one right before the start and the own Xvfb %s, and leaves that desktop without a window manager", async (_, stall) => {
    await withData(async (data) => {
      const desktop = overtaken(data, stall);
      const display = displayed(data, "a", desktop.env);
      try {
        const started = await display.started();
        const taken = desktop.taken();
        const number = taken?.number ?? Number.NaN;
        while (isBeingTried(number)) await Bun.sleep(20);
        const root = Bun.spawnSync(["xprop", "-root", "_NET_SUPPORTING_WM_CHECK"], { env: { ...process.env, DISPLAY: `:${number}` }, stderr: "ignore" });
        expect({ started: typeof started === "number" && started > number ? "next" : { started, taken }, files: filesAt(number), opens: root.exitCode === 0, managed: root.stdout.includes("window id") }).toEqual({ started: "next", files: { lock: "none", socket: expect.any(Number) }, opens: true, managed: false });
      } finally {
        await display.cleared();
        await desktop.ends();
      }
    });
  }, 30_000);

  test("takes the next number when a desktop had the chosen one at the start and ends before the own Xvfb does", async () => {
    await withData(async (data) => {
      const desktop = overtaken(data, `$real "$@"; kill $desktop; while kill -0 $desktop 2> /dev/null; do sleep 0.02; done; exit 1`);
      const display = displayed(data, "a", desktop.env);
      try {
        const started = await display.started();
        const taken = desktop.taken();
        expect({ started: typeof started === "number" && started > (taken?.number ?? Number.NaN) ? "next" : { started, taken } }).toEqual({ started: "next" });
      } finally {
        await display.cleared();
      }
    });
  }, 30_000);

  test("ends with the last words of an Xvfb that finds each number taken while no server holds one", async () => {
    await withData(async (data) => {
      const starts = path.join(data, "starts");
      const failure = await failureOf(data, wrapped(data, `echo start >> ${starts}; echo "(EE) Cannot establish any listening sockets - Make sure an X server isn't already running(EE)" >&2; exit 1`));
      expect({ named: failure.includes("no answer: Cannot establish any listening sockets"), starts: readFileSync(starts, "utf8").trim().split("\n").length }).toEqual({ named: true, starts: 4 });
    });
  }, 30_000);

  test.each([
    [12, "nothing"],
    [4, "the files of a crash"],
  ] as const)("gives each of %i engines that start at once a display of its own, over %s", async (count, before) => {
    await withData(async (data) => {
      if (before === "the files of a crash") {
        const crashed = displayed(data, "crashed");
        await crashed.started();
        await crashed.crashes();
      }
      const env = wrapped(data, "sleep 0.5");
      const engines = Array.from({ length: count }, (_, index) => displayed(data, `a${index}`, env));
      try {
        const started = await Promise.all(engines.map((engine) => engine.started()));
        expect({ failures: started.filter((one) => typeof one !== "number"), different: new Set(started).size }).toEqual({ failures: [], different: count });
      } finally {
        await Promise.all(engines.map((engine) => engine.cleared()));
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
        expect({ before: { lock: before.lock, served: before.socket > 0 }, after: filesAt(number), left: await helpersOf(data, "a") }).toEqual({ before: { lock: text, served: true }, after: before, left: [] });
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
      const started = await failureOf(data, env);
      expect({ named: started.includes("no answer: Cannot read [folder]/display/xauth"), folder: started.includes(root) }).toEqual({ named: true, folder: false });
    });
  }, 30_000);

  test("ends the first start at a full disk with its reason, and leaves no begun lock file", async () => {
    await withData(async (data) => {
      const numbers = path.join(data, "numbers");
      const env = wrapped(data, `echo "\${1#:}" >> ${numbers}; [ "$(wc -l < ${numbers})" -gt 2 ] && exec sleep 30; : > "/tmp/.tX\${1#:}-lock"; echo "(EE) Could not write pid to lock file" >&2; exit 1`);
      const failure = await failureOf(data, env);
      const drafts = readFileSync(numbers, "utf8").trim().split("\n").map((number) => draftOf(Number(number)));
      const left = drafts.filter((draft) => existsSync(draft));
      for (const draft of left) rmSync(draft);
      expect({ named: failure.includes("no answer: Could not write pid to lock file"), starts: drafts.length, left }).toEqual({ named: true, starts: 1, left: [] });
    });
  }, 30_000);

  test("names the last words of an Xvfb that listens and then finds no keymap", async () => {
    await withData(async (data) => {
      const blocked = path.join(data, "blocked");
      const env = wrapped(data, `keymap="/tmp/server-\${1#:}.xkm"; mkdir -p "$keymap/kept"; echo "$keymap" >> ${blocked}`);
      const failure = await failureOf(data, env);
      for (const keymap of readFileSync(blocked, "utf8").trim().split("\n")) rmSync(keymap, { recursive: true });
      expect(failure).toContain("no answer: Failed to activate virtual core keyboard: 2");
    });
  }, 30_000);

  test("refuses a data folder with a colon and names the variable that moves it", async () => {
    await withData(async (data) => {
      const started = run(Effect.scoped(privateDisplay(accountLayout(path.join(data, "a:b"), "a"))));
      await expect(started).rejects.toMatchObject({ detail: expect.stringMatching(/colon.*XDG_DATA_HOME/) });
    });
  }, 30_000);

  test("names the last words of an openbox that finds no display", async () => {
    await withData(async (data) => {
      expect(await failureOf(data, wrapped(data, "export DISPLAY=:9999", "openbox"))).toContain("no answer: Openbox-Message: Failed to open the display");
    });
  }, 30_000);
});
