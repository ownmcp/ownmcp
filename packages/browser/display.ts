import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Deferred, Duration, Effect, Exit, Fiber, Option, Result, Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SetupFailed } from "./errors.ts";
import { canonical, identitiesOf, processTable, type Row } from "./processes.ts";
import type { Layout, ProcessTable } from "./profile.ts";

const screen = "1920x1080x24";

const windowManagerConfig = '<?xml version="1.0" encoding="UTF-8"?>\n<openbox_config xmlns="http://openbox.org/3.4/rc"/>\n';

const programStarters = ["xdg-email", "xdg-open"];

const answerWithin = Duration.seconds(10);

const endWithin = Duration.seconds(2);

const lastWordsWithin = Duration.seconds(1);

const lostStarts = 3;

const numbers = Array.from({ length: 1000 }, (_, index) => 99 + index);

const filesOf = (layout: Layout) => {
  const directory = path.join(layout.root, "display");
  return { directory, authority: path.join(directory, "xauth"), config: path.join(directory, "openbox.xml"), programs: path.join(directory, "programs") };
};

const failed = (setup: string) => (cause: unknown) => new SetupFailed({ setup, detail: cause instanceof Error ? cause.message : String(cause) });

const lockOf = (number: number) => `/tmp/.X${number}-lock`;

const draftOf = (number: number) => `/tmp/.tX${number}-lock`;

const socketOf = (number: number) => `/tmp/.X11-unix/X${number}`;

const textOf = (file: string) => Result.getOrElse(Result.try(() => readFileSync(file, "utf8")), () => "");

const holderOf = (number: number) => Number(textOf(lockOf(number)));

const socketsAt = (number: number) =>
  textOf("/proc/net/unix")
    .split("\n")
    .filter((line) => line.endsWith(socketOf(number)));

const openedBy = (pid: number) => {
  const directory = `/proc/${pid}/fd`;
  const descriptors = Result.getOrElse(Result.try(() => readdirSync(directory)), (): ReadonlyArray<string> => []);
  return descriptors.map((descriptor) => Result.getOrElse(Result.try(() => readlinkSync(path.join(directory, descriptor))), () => ""));
};

const isListening = (number: number, pid: number) => {
  const listening = socketsAt(number).filter((line) => line.includes(" 00010000 ") && line.endsWith(` ${socketOf(number)}`));
  const opened = openedBy(pid);
  return listening.some((line) => opened.includes(`socket:[${line.trim().split(/\s+/)[6]}]`));
};

const isRunning = (pid: number) => Result.match(Result.try(() => process.kill(pid, 0)), { onFailure: (cause) => !(cause instanceof Error && "code" in cause && cause.code === "ESRCH"), onSuccess: () => true });

const isHeld = (number: number) => {
  const lock = statSync(lockOf(number), { throwIfNoEntry: false });
  const held = lock === undefined ? existsSync(socketOf(number)) : lock.uid !== process.getuid?.() || isRunning(holderOf(number));
  return held || socketsAt(number).length > 0;
};

const isFree = (number: number) => !isHeld(number) && !existsSync(draftOf(number));

const helpersIn = (rows: ReadonlyArray<Row>, layout: Layout) => {
  const { authority, config } = filesOf(layout);
  const user = process.getuid?.();
  const holds = (args: ReadonlyArray<string>, option: string, file: string) =>
    args.some((value, index) => index > 0 && args[index - 1] === option && canonical("linux", value) === canonical("linux", file));
  return rows.filter(({ owner, created, zombie, args }) => {
    if (user === undefined || owner !== user || created === undefined || zombie || args === undefined) return false;
    const program = path.basename(args[0] ?? "");
    return (program === "Xvfb" && holds(args, "-auth", authority)) || (program === "openbox" && holds(args, "--config-file", config));
  });
};

const hasLostItsNumber = ({ pid, args = [] }: Row) => {
  const [, number] = /^:(\d+)$/.exec(args[1] ?? "") ?? [];
  return number !== undefined && holderOf(Number(number)) !== pid;
};

export const clearDisplay = (layout: Layout, table: ProcessTable = processTable()) =>
  Effect.gen(function* () {
    let left = helpersIn(yield* table, layout);
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      for (const row of left) if ((yield* identitiesOf("linux", [row.pid])).get(row.pid) === row.created) yield* Effect.ignore(Effect.try(() => process.kill(row.pid, hasLostItsNumber(row) ? "SIGKILL" : signal)));
      for (let waited = 0; left.length > 0 && waited < Duration.toMillis(endWithin); waited += 50) {
        yield* Effect.sleep(Duration.millis(50));
        left = helpersIn(yield* processTable(), layout);
      }
    }
    if (left.length > 0) return yield* new SetupFailed({ setup: "the display", detail: `the processes ${left.map(({ pid }) => pid).join(", ")} of an earlier display did not end` });
  });

const launched = (program: string, args: ReadonlyArray<string>, layout: Layout, env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const command = ChildProcess.make(program, [...args], { env, extendEnv: true, stdin: "ignore", stdout: "pipe", stderr: "pipe", killSignal: "SIGTERM", forceKillAfter: endWithin });
    const handle = yield* Effect.mapError(spawner.spawn(command), failed(program));
    let said = "";
    let taken = false;
    const ready = yield* Deferred.make<void>();
    const listening = yield* Effect.forkScoped(
      Stream.runForEach(Stream.splitLines(Stream.decodeText(handle.all)), (line) => {
        said = line.replaceAll("(EE)", "").trim() || said;
        taken ||= /already (active|running)/.test(line);
        return line === "ready" ? Deferred.succeed(ready, undefined) : Effect.void;
      }),
    );
    const failure = Effect.map(Effect.timeoutOption(Fiber.await(listening), lastWordsWithin), () => new SetupFailed({ setup: program, detail: `no answer${said === "" ? "" : `: ${said.replaceAll(layout.root, "[folder]")}`}` }));
    const ended = Effect.as(Effect.exit(handle.exitCode), "ended" as const);
    const stateOnce = (answers: Effect.Effect<void>) => Effect.map(Effect.timeoutOption(Effect.raceFirst(Effect.as(answers, "ready" as const), ended), answerWithin), Option.getOrElse(() => "silent" as const));
    return { handle, ready: Deferred.await(ready), stateOnce, failure, ended, saysTaken: () => taken };
  });

const authorized = (authority: string, display: string, cookie: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const entry = Stream.make(new TextEncoder().encode(`add ${display} . ${cookie}\n`));
    const code = yield* Effect.mapError(spawner.exitCode(ChildProcess.make("xauth", ["-f", authority, "source", "-"], { stdin: entry, stdout: "ignore", stderr: "ignore" })), failed("xauth"));
    if (code !== 0) return yield* new SetupFailed({ setup: "xauth", detail: `exit code ${code}` });
  });

const serverOn = (number: number, layout: Layout) =>
  Effect.gen(function* () {
    const server = yield* launched("Xvfb", [`:${number}`, "-screen", "0", screen, "-nolisten", "tcp", "-auth", filesOf(layout).authority], layout);
    const holds = Effect.sync(() => holderOf(number) === server.handle.pid);
    yield* Effect.addFinalizer(() => Effect.flatMap(holds, (held) => (held ? Effect.void : Effect.ignore(server.handle.kill({ killSignal: "SIGKILL" })))));
    const listens = Effect.gen(function* () {
      while (!((yield* holds) && isListening(number, server.handle.pid))) yield* Effect.sleep(Duration.millis(10));
    });
    return { ...server, state: yield* server.stateOnce(listens) };
  });

const serverFor = (layout: Layout, cookie: string) =>
  Effect.gen(function* () {
    const attempts = yield* Effect.scope;
    let left = numbers;
    let lost = 0;
    for (;;) {
      const number = left.find(isFree);
      if (number === undefined) return yield* new SetupFailed({ setup: "Xvfb", detail: "no free display number" });
      yield* authorized(filesOf(layout).authority, `:${number}`, cookie);
      const attempt = yield* Scope.fork(attempts);
      const server = yield* Scope.provide(serverOn(number, layout), attempt);
      if (server.state === "ready") return { ...server, display: `:${number}` };
      if (server.state === "silent" || !isHeld(number)) {
        const failure = yield* server.failure;
        if (server.state === "silent" || !server.saysTaken() || lost === lostStarts) {
          yield* Effect.ignore(Effect.try(() => rmSync(draftOf(number), { force: true })));
          return yield* failure;
        }
        lost += 1;
      }
      yield* Scope.close(attempt, Exit.void);
      left = left.filter((other) => other > number);
    }
  });

export const privateDisplay = (layout: Layout) =>
  Effect.gen(function* () {
    yield* clearDisplay(layout);
    const { directory, authority, config, programs } = filesOf(layout);
    if (programs.includes(":")) return yield* new SetupFailed({ setup: "the display directory", detail: "the data folder has a colon in its path, which PATH cannot hold. Set XDG_DATA_HOME to a folder without a colon" });
    yield* Effect.try({
      try: () => {
        rmSync(directory, { recursive: true, force: true });
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(config, windowManagerConfig);
        mkdirSync(programs);
        for (const starter of programStarters) symlinkSync("/bin/true", path.join(programs, starter));
      },
      catch: failed("the display directory"),
    });
    const cookie = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    const server = yield* serverFor(layout, cookie);
    const environment = { DISPLAY: server.display, XAUTHORITY: authority, PATH: `${programs}:${process.env["PATH"] ?? "/usr/bin:/bin"}` };
    const manager = yield* launched("openbox", ["--sm-disable", "--config-file", config, "--startup", "echo ready"], layout, environment);
    if ((yield* manager.stateOnce(manager.ready)) === "ready") return environment;
    const failure = yield* manager.failure;
    const ended = yield* Effect.timeoutOption(server.ended, lastWordsWithin);
    return yield* Option.isSome(ended) ? yield* server.failure : failure;
  });
