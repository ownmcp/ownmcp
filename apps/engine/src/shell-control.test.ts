import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import type { SettingAttempt, SettingOutcome } from "@ownmcp.dev/contracts/device-activity";
import { Clock, Effect, Exit, Result, Scope } from "effect";
import { heldClock } from "../test/connect-engine.ts";
import { type Environment, isolatedEnvironment, scratch } from "../test/harness.ts";
import { lines, readyEndpoint } from "../test/engine-lines.ts";
import { childTarget, testEngine } from "../test/platform-engine.ts";
import { forget, hear, within } from "../test/process-errors.ts";
import { type Endpoint, socketIn } from "./endpoint.ts";
import { connectRpc } from "./rpc.ts";
import { Transport } from "./transport.ts";
import { currentUserSid } from "./windows/pipe.ts";

type Request = { readonly method: string; readonly id?: unknown; readonly params?: unknown };

type Reply = (id: unknown) => object;

type Shell = { readonly enabled: boolean; readonly onSet: "apply" | "refuse" | "exit" | "unverified" | "reverse" | "hold" | { readonly reply: Reply }; readonly onShow?: Reply; readonly onNeed?: Reply };

type Corpus = { readonly malformed: { readonly result: readonly unknown[]; readonly cause: readonly unknown[]; readonly unmarked: readonly unknown[] } };

const corpus: Corpus = await Bun.file(path.join(import.meta.dir, "../../../packages/actions/control.cases.json")).json();

const endpointAt = (where: string): Endpoint => (process.platform === "win32" ? { kind: "pipe", path: where, owner: currentUserSid() } : socketIn(path.dirname(where)));

const refusal = (id: unknown) => {
  const cause = [{ _tag: "Fail", error: { _tag: "SettingRefused", reason: "locked" } }];
  return { jsonrpc: "2.0", id, error: { _tag: "Cause", code: 0, message: JSON.stringify(cause), data: cause } };
};

const unverified = (id: unknown) => {
  const cause = [{ _tag: "Die", defect: "unreadable" }];
  return { jsonrpc: "2.0", id, error: { _tag: "Cause", code: 0, message: JSON.stringify(cause), data: cause } };
};

const children: Bun.Subprocess[] = [];

type Listening = { readonly engine: Bun.Subprocess; readonly done: Promise<void>; readonly failedWrite: () => unknown };

const shells: Listening[] = [];

const scopes: Scope.Closeable[] = [];

const running = (child: Bun.Subprocess) => child.exitCode === null && child.signalCode === null;

const end = async (child: Bun.Subprocess) => {
  if (running(child)) child.kill("SIGKILL");
  await child.exited;
};

const close = async ({ engine, done, failedWrite }: Listening) => {
  const failed = failedWrite();
  if (failed !== undefined) await Promise.race([engine.exited, Bun.sleep(5_000)]);
  const unheard = failed !== undefined && running(engine);
  await end(engine);
  await done;
  if (unheard) throw new Error("The shell could not write to a running engine.", { cause: failed });
};

afterEach(async () => {
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
  const closed = await Promise.allSettled(shells.splice(0).map(close));
  await Promise.all(children.splice(0).map(end));
  forget();
  for (const shell of closed) if (shell.status === "rejected") throw shell.reason;
});

const pingEvery = 5_000;

const clientOf = async (endpoint: Endpoint) => {
  const scope = await Effect.runPromise(Scope.make());
  scopes.push(scope);
  return within(Effect.runPromise(connectRpc(endpoint).pipe(Scope.provide(scope), Effect.provide(Transport.layer), Effect.provideService(Clock.Clock, heldClock(pingEvery).clock))));
};

const ownData = (): Environment => ({ ...isolatedEnvironment(), LOCALAPPDATA: scratch("local-app-data") });

const desktopShell = async (initial: Shell, env = isolatedEnvironment()) => {
  const child = Bun.spawn([process.execPath, ...testEngine, "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  void hear("engine", child.stderr);
  const next = lines(child.stdout);
  const where = await readyEndpoint(next);
  let shell = initial;
  const received: string[] = [];
  const shown: unknown[] = [];
  const needs: unknown[] = [];
  const busy: unknown[] = [];
  const held: Request[] = [];
  let failedWrite: unknown;
  const reply = async (frame: object) => {
    try {
      await child.stdin.write(`${JSON.stringify(frame)}\n`);
      await child.stdin.flush();
    } catch (error) {
      failedWrite ??= error;
    }
  };
  let updates = true;
  const answer = async (request: Request) => {
    if (request.method === "@effect/rpc/Ping") return reply({ jsonrpc: "2.0", method: "@effect/rpc/Pong" });
    if (request.method.startsWith("registry.")) return reply({ jsonrpc: "2.0", id: request.id, result: { line: 1, running: false, failure: "offline" } });
    if (request.method === "updates.show") return reply({ jsonrpc: "2.0", id: request.id, result: { enabled: updates } });
    if (request.method === "updates.set" && shell.onSet === "apply") {
      updates = (request.params as { readonly enabled: boolean }).enabled;
      return reply({ jsonrpc: "2.0", id: request.id, result: { enabled: updates } });
    }
    if (request.method === "accounts.need") {
      needs.push(request.params);
      return reply(shell.onNeed?.(request.id) ?? { jsonrpc: "2.0", id: request.id, result: { held: 0 } });
    }
    if (request.method === "engine.busy") {
      busy.push(request.params);
      return reply({ jsonrpc: "2.0", id: request.id, result: { held: (request.params as { readonly busy: boolean }).busy } });
    }
    received.push(request.method);
    if (shell.onSet === "reverse") {
      held.push(request);
      if (held.length < 2) return;
      for (const waiting of held.splice(0).reverse()) await reply({ jsonrpc: "2.0", id: waiting.id, result: waiting.method === "autostart.set" ? waiting.params : { enabled: shell.enabled } });
      return;
    }
    if (request.method === "autostart.show") {
      shown.push(request.params);
      return reply(shell.onShow?.(request.id) ?? { jsonrpc: "2.0", id: request.id, result: { enabled: shell.enabled } });
    }
    if (shell.onSet === "hold") return;
    if (typeof shell.onSet === "object") return reply(shell.onSet.reply(request.id));
    if (shell.onSet === "refuse") return reply(refusal(request.id));
    const { enabled } = request.params as { readonly enabled: boolean };
    shell = { ...shell, enabled };
    if (shell.onSet === "exit") return void child.stdin.end();
    if (shell.onSet === "unverified") return reply(unverified(request.id));
    return reply({ jsonrpc: "2.0", id: request.id, result: { enabled } });
  };
  const listen = async () => {
    for (let line = await next(); line !== undefined && failedWrite === undefined; line = await next()) {
      if (line.startsWith("{")) await answer(JSON.parse(line) as Request);
    }
  };
  const done = listen();
  done.catch(() => undefined);
  shells.push({ engine: child, done, failedWrite: () => failedWrite });
  const client = await clientOf(endpointAt(where));
  return { client, received, shown, needs, busy, setting: () => shell.enabled, change: (next: Shell) => void (shell = next), exited: child.exited, kill: () => child.kill("SIGKILL") };
};

const unsupervised = async (env = isolatedEnvironment()) => {
  const child = Bun.spawn([process.execPath, ...testEngine, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  children.push(child);
  const next = lines(child.stderr);
  for (let line = await within(next()); line !== undefined; line = await within(next())) {
    if (!line.includes('message="listening on ')) continue;
    return clientOf(childTarget(env["HOME"] ?? ""));
  }
  throw new Error("The engine ended before it listened.");
};

test("an engine started without the desktop app answers the setting with DesktopAppNotRunning", async () => {
  const client = await unsupervised();
  const answers = await within(Effect.runPromise(Effect.all([Effect.flip(client["settings show"]({})), Effect.flip(client["settings set"]({ autostart: true }))])));
  expect(answers).toEqual([{ _tag: "DesktopAppNotRunning" }, { _tag: "DesktopAppNotRunning" }]);
});

test("a supervised engine sends the desktop app the list of accounts in need after its start", async () => {
  const shell = await desktopShell({ enabled: false, onSet: "apply" });
  for (const deadline = Date.now() + 10_000; shell.needs.length === 0 && Date.now() < deadline; ) await Bun.sleep(20);
  expect(shell.needs).toEqual([{ accounts: [], connected: false }]);
});

test("a supervised engine tells the desktop app once after its start that nothing runs", async () => {
  const shell = await desktopShell({ enabled: false, onSet: "apply" });
  for (const deadline = Date.now() + 10_000; shell.busy.length === 0 && Date.now() < deadline; ) await Bun.sleep(20);
  await Bun.sleep(1_500);
  expect(shell.busy).toEqual([{ busy: false }]);
});

describe("the Start at login setting of a supervised engine", () => {
  test("answers a write with the setting the shell reports", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "apply" });
    const written = await within(Effect.runPromise(shell.client["settings set"]({ autostart: true })));
    shell.change({ enabled: false, onSet: "apply" });
    const read = await within(Effect.runPromise(shell.client["settings show"]({})));
    expect({ written, read, received: shell.received, shown: shell.shown }).toEqual({ written: { autostart: true, updates: true }, read: { autostart: false, updates: true }, received: ["autostart.set", "autostart.show"], shown: [{}] });
  });

  test("answers a refused write with SettingRefused, and the next read finds the setting unchanged", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "refuse" });
    const refused = await within(Effect.runPromise(Effect.flip(shell.client["settings set"]({ autostart: true }))));
    const read = await within(Effect.runPromise(shell.client["settings show"]({})));
    expect({ refused, read }).toEqual({ refused: { _tag: "SettingRefused", setting: "autostart" }, read: { autostart: false, updates: true } });
  });

  test("matches replies that arrive in reverse order to their calls by id", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "reverse" });
    const answers = await within(Effect.runPromise(Effect.all([shell.client["settings show"]({}), shell.client["settings set"]({ autostart: true })], { concurrency: 2 })));
    expect({ answers, received: [...shell.received].sort() }).toEqual({ answers: [{ autostart: false, updates: true }, { autostart: true, updates: true }], received: ["autostart.set", "autostart.show"] });
  });

  test("answers a write whose reply the shell's exit lost with OutcomeUnknown", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "exit" });
    const lost = await within(Effect.runPromise(Effect.flip(shell.client["settings set"]({ autostart: true }))));
    const exit = await within(shell.exited);
    const next = await desktopShell({ enabled: shell.setting(), onSet: "apply" });
    const read = await within(Effect.runPromise(next.client["settings show"]({})));
    expect({ lost, exit, read, received: [...shell.received, ...next.received] }).toEqual({ lost: { _tag: "OutcomeUnknown" }, exit: 0, read: { autostart: true, updates: true }, received: ["autostart.set", "autostart.show"] });
  });

  test("answers a write that the system took and the shell could not read back with OutcomeUnknown, and the next read asks the system", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "unverified" });
    const unknown = await within(Effect.runPromise(Effect.flip(shell.client["settings set"]({ autostart: true }))));
    const read = await within(Effect.runPromise(shell.client["settings show"]({})));
    expect({ unknown, read, received: shell.received }).toEqual({ unknown: { _tag: "OutcomeUnknown" }, read: { autostart: true, updates: true }, received: ["autostart.set", "autostart.show"] });
  });

  test("answers a read or a write whose reply lies outside the result and cause schemas with OutcomeUnknown", async () => {
    const malformed: readonly Reply[] = [
      ...corpus.malformed.result.map((result) => (id: unknown) => ({ jsonrpc: "2.0", id, result })),
      ...corpus.malformed.cause.map((data) => (id: unknown) => ({ jsonrpc: "2.0", id, error: { _tag: "Cause", code: 0, message: "The shell refused the call.", data } })),
      ...corpus.malformed.unmarked.map((data) => (id: unknown) => ({ jsonrpc: "2.0", id, error: { code: 0, message: "The shell refused the call.", data } })),
    ];
    const shell = await desktopShell({ enabled: false, onSet: "apply" });
    const answers: unknown[] = [];
    for (const reply of malformed) {
      shell.change({ enabled: false, onSet: { reply }, onShow: reply });
      answers.push(await within(Effect.runPromise(Effect.all([Effect.flip(shell.client["settings show"]({})), Effect.flip(shell.client["settings set"]({ autostart: true }))]))));
    }
    expect(answers).toEqual(malformed.map(() => [{ _tag: "OutcomeUnknown" }, { _tag: "OutcomeUnknown" }]));
  });
});

describe("the setting for updates", () => {
  test("changes alone, names itself in a refusal and in the record, and a change that names no setting is refused", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "apply" }, ownData());
    const change = (settings: { readonly updates?: boolean }) => within(Effect.runPromise(Effect.result(shell.client["settings set"](settings))));
    const off = await change({ updates: false });
    shell.change({ enabled: false, onSet: "refuse" });
    const refused = await change({ updates: true });
    const unnamed = await change({});
    const read = await within(Effect.runPromise(shell.client["settings show"]({})));
    expect({ off, refused, unnamed: Result.isFailure(unnamed) && unnamed.failure._tag, read, attempts: (await attemptsOf(shell.client)).map((attempt) => [attempt.action, "target" in attempt && attempt.target, "outcome" in attempt && attempt.outcome.kind]) }).toEqual({
      off: Result.succeed({ autostart: false, updates: false }),
      refused: Result.fail({ _tag: "SettingRefused", setting: "updates" }),
      unnamed: "InputInvalid",
      read: { autostart: false, updates: false },
      attempts: [
        ["settings set", "updates", "refused"],
        ["settings set", "updates", "observed"],
      ],
    });
  });
});

type Client = Effect.Success<ReturnType<typeof connectRpc>>;

const attemptsOf = async (client: Client) => (await within(Effect.runPromise(client["activity device"]({})))).attempts.map(({ id: _id, at: _at, ...attempt }) => attempt);

const set = (client: Client, autostart: boolean) => within(Effect.runPromise(Effect.result(client["settings set"]({ autostart }))));

const autostartTo = (wanted: boolean, outcome: SettingOutcome): Omit<SettingAttempt, "id" | "at"> => ({ by: { kind: "owner", face: null }, action: "settings set", target: "autostart", wanted, outcome });

describe("the attempts to change Start at login, on an installation without an account", () => {
  test("each hold the wanted value and the outcome: the value read back, refused, or unknown", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "apply" }, ownData());
    await set(shell.client, true);
    for (const onSet of ["refuse", "unverified", { reply: (id: unknown) => ({ jsonrpc: "2.0", id, result: { enabled: false } }) }] as const) {
      shell.change({ enabled: false, onSet });
      await set(shell.client, true);
    }
    expect(await attemptsOf(shell.client)).toEqual([
      autostartTo(true, { kind: "observed", value: false }),
      autostartTo(true, { kind: "unknown" }),
      autostartTo(true, { kind: "refused" }),
      autostartTo(true, { kind: "observed", value: true }),
    ]);
  });

  test("hold one that the engine's end cut off after the shell had the call, as unknown after the restart", async () => {
    const env = ownData();
    const shell = await desktopShell({ enabled: false, onSet: "hold" }, env);
    const cut = set(shell.client, true).catch(() => undefined);
    for (const deadline = Date.now() + 30_000; shell.received.length === 0 && Date.now() < deadline; ) await Bun.sleep(10);
    const running = await attemptsOf(shell.client);
    shell.kill();
    await Promise.all([shell.exited, cut]);
    const next = await desktopShell({ enabled: true, onSet: "apply" }, env);
    expect({ received: shell.received, running, after: await attemptsOf(next.client) }).toEqual({ received: ["autostart.set"], running: [autostartTo(true, { kind: "unknown" })], after: [autostartTo(true, { kind: "unknown" })] });
  });

  test("hold none for an engine without the desktop app, which sends nothing", async () => {
    const client = await unsupervised(ownData());
    const answer = await set(client, true);
    expect({ answer: Result.isFailure(answer) ? answer.failure : "set", attempts: await attemptsOf(client) }).toEqual({ answer: { _tag: "DesktopAppNotRunning" }, attempts: [] });
  });
});
