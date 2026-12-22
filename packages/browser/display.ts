import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duration, Effect, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SetupFailed } from "./errors.ts";
import { canonical, identityOf, processTable, type Row } from "./processes.ts";
import type { Layout, ProcessTable } from "./profile.ts";

const screen = "1920x1080x24";

const windowManagerConfig = '<?xml version="1.0" encoding="UTF-8"?>\n<openbox_config xmlns="http://openbox.org/3.4/rc"/>\n';

const answerWithin = Duration.seconds(10);

const endWithin = Duration.seconds(2);

const filesOf = (layout: Layout) => {
  const directory = path.join(layout.root, "display");
  return { directory, authority: path.join(directory, "xauth"), config: path.join(directory, "openbox.xml") };
};

const failed = (setup: string) => (cause: unknown) => new SetupFailed({ setup, detail: cause instanceof Error ? cause.message : String(cause) });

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

export const clearDisplay = (layout: Layout, table: ProcessTable = processTable()) =>
  Effect.gen(function* () {
    let left = helpersIn(yield* table, layout);
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      for (const { pid, created } of left) if ((yield* identityOf("linux", pid)) === created) yield* Effect.ignore(Effect.try(() => process.kill(pid, signal)));
      for (let waited = 0; left.length > 0 && waited < Duration.toMillis(endWithin); waited += 50) {
        yield* Effect.sleep(Duration.millis(50));
        left = helpersIn(yield* processTable(), layout);
      }
    }
    if (left.length > 0) return yield* new SetupFailed({ setup: "the display", detail: `the processes ${left.map(({ pid }) => pid).join(", ")} of an earlier display did not end` });
  });

const answered = (program: string, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const command = ChildProcess.make(program, [...args], { env, extendEnv: true, stdin: "ignore", stdout: "pipe", stderr: "ignore", killSignal: "SIGTERM", forceKillAfter: endWithin });
    const { stdout } = yield* Effect.mapError(spawner.spawn(command), failed(program));
    const line = yield* stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.runHead, Effect.timeoutOption(answerWithin), Effect.mapError(failed(program)));
    return yield* Option.match(Option.flatten(line), { onNone: () => Effect.fail(new SetupFailed({ setup: program, detail: "no answer" })), onSome: Effect.succeed });
  });

const authorized = (authority: string, display: string, cookie: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const entry = Stream.make(new TextEncoder().encode(`add ${display} . ${cookie}\n`));
    const code = yield* Effect.mapError(spawner.exitCode(ChildProcess.make("xauth", ["-f", authority, "source", "-"], { stdin: entry, stdout: "ignore", stderr: "ignore" })), failed("xauth"));
    if (code !== 0) return yield* new SetupFailed({ setup: "xauth", detail: `exit code ${code}` });
  });

export const privateDisplay = (layout: Layout) =>
  Effect.gen(function* () {
    yield* clearDisplay(layout);
    const { directory, authority, config } = filesOf(layout);
    yield* Effect.try({
      try: () => {
        rmSync(directory, { recursive: true, force: true });
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(config, windowManagerConfig);
      },
      catch: failed("the display directory"),
    });
    const cookie = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    yield* authorized(authority, ":0", cookie);
    const number = yield* answered("Xvfb", ["-displayfd", "1", "-screen", "0", screen, "-nolisten", "tcp", "-auth", authority]);
    const environment = { DISPLAY: `:${number.trim()}`, XAUTHORITY: authority };
    yield* authorized(authority, environment.DISPLAY, cookie);
    yield* answered("openbox", ["--sm-disable", "--config-file", config, "--startup", "echo ready"], environment);
    return environment;
  });
