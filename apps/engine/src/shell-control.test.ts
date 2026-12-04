import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { Effect, Exit, Scope } from "effect";
import { isolatedEnvironment } from "../test/harness.ts";
import { type Endpoint, socketIn } from "./endpoint.ts";
import { connectRpc } from "./rpc.ts";
import { Transport } from "./transport.ts";
import { currentUserSid } from "./windows/pipe.ts";

const entry = path.join(import.meta.dir, "main.ts");

type Request = { readonly method: string; readonly id?: unknown; readonly params?: unknown };

type Reply = (id: unknown) => object;

type Shell = { readonly enabled: boolean; readonly onSet: "apply" | "refuse" | "exit" | "unverified" | "reverse" | { readonly reply: Reply }; readonly onShow?: Reply };

type Corpus = { readonly malformed: { readonly result: readonly unknown[]; readonly cause: readonly unknown[]; readonly unmarked: readonly unknown[] } };

const corpus: Corpus = await Bun.file(path.join(import.meta.dir, "../../../packages/actions/control.cases.json")).json();

const lines = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return async () => {
    for (;;) {
      const end = buffered.indexOf("\n");
      if (end !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return undefined;
      buffered += decoder.decode(value, { stream: true });
    }
  };
};

const within = <A>(promise: Promise<A>, ms = 30_000) => Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`No answer within ${ms} ms.`)))]);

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

const scopes: Scope.Closeable[] = [];

afterEach(async () => {
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});

const desktopShell = async (initial: Shell) => {
  const child = Bun.spawn([process.execPath, entry, "daemon", "--supervised"], { env: isolatedEnvironment(), stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  children.push(child);
  const next = lines(child.stdout);
  const ready = await within(next());
  if (ready === undefined || !ready.startsWith("ready ")) throw new Error(`The engine announced ${ready}.`);
  let shell = initial;
  const received: string[] = [];
  const shown: unknown[] = [];
  const held: Request[] = [];
  const reply = async (frame: object) => {
    void child.stdin.write(`${JSON.stringify(frame)}\n`);
    await child.stdin.flush();
  };
  const answer = async (request: Request) => {
    if (request.method === "@effect/rpc/Ping") return reply({ jsonrpc: "2.0", method: "@effect/rpc/Pong" });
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
    if (typeof shell.onSet === "object") return reply(shell.onSet.reply(request.id));
    if (shell.onSet === "refuse") return reply(refusal(request.id));
    const { enabled } = request.params as { readonly enabled: boolean };
    shell = { ...shell, enabled };
    if (shell.onSet === "exit") return void child.stdin.end();
    if (shell.onSet === "unverified") return reply(unverified(request.id));
    return reply({ jsonrpc: "2.0", id: request.id, result: { enabled } });
  };
  void (async () => {
    for (let line = await next(); line !== undefined; line = await next()) {
      if (line.startsWith("{")) await answer(JSON.parse(line) as Request);
    }
  })();
  const scope = await Effect.runPromise(Scope.make());
  scopes.push(scope);
  const client = await within(Effect.runPromise(connectRpc(endpointAt(ready.slice("ready ".length))).pipe(Scope.provide(scope), Effect.provide(Transport.layer))));
  return { client, received, shown, setting: () => shell.enabled, change: (next: Shell) => void (shell = next), exited: child.exited };
};

const unsupervised = async () => {
  const child = Bun.spawn([process.execPath, entry, "daemon"], { env: isolatedEnvironment(), stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  children.push(child);
  const next = lines(child.stderr);
  for (let line = await within(next()); line !== undefined; line = await within(next())) {
    const where = /message="listening on (.+)"$/.exec(line)?.[1];
    if (where === undefined) continue;
    const scope = await Effect.runPromise(Scope.make());
    scopes.push(scope);
    return within(Effect.runPromise(connectRpc(endpointAt(where)).pipe(Scope.provide(scope), Effect.provide(Transport.layer))));
  }
  throw new Error("The engine ended before it listened.");
};

test("an engine started without the desktop app answers the setting with DesktopAppNotRunning", async () => {
  const client = await unsupervised();
  const answers = await within(Effect.runPromise(Effect.all([Effect.flip(client["settings show"]({})), Effect.flip(client["settings set"]({ autostart: true }))])));
  expect(answers).toEqual([{ _tag: "DesktopAppNotRunning" }, { _tag: "DesktopAppNotRunning" }]);
});

describe("the Start at login setting of a supervised engine", () => {
  test("answers a write with the setting the shell reports", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "apply" });
    const written = await within(Effect.runPromise(shell.client["settings set"]({ autostart: true })));
    shell.change({ enabled: false, onSet: "apply" });
    const read = await within(Effect.runPromise(shell.client["settings show"]({})));
    expect({ written, read, received: shell.received, shown: shell.shown }).toEqual({ written: { autostart: true }, read: { autostart: false }, received: ["autostart.set", "autostart.show"], shown: [{}] });
  });

  test("answers a refused write with SettingRefused, and the next read finds the setting unchanged", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "refuse" });
    const refused = await within(Effect.runPromise(Effect.flip(shell.client["settings set"]({ autostart: true }))));
    const read = await within(Effect.runPromise(shell.client["settings show"]({})));
    expect({ refused, read }).toEqual({ refused: { _tag: "SettingRefused", setting: "autostart" }, read: { autostart: false } });
  });

  test("matches replies that arrive in reverse order to their calls by id", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "reverse" });
    const answers = await within(Effect.runPromise(Effect.all([shell.client["settings show"]({}), shell.client["settings set"]({ autostart: true })], { concurrency: 2 })));
    expect({ answers, received: [...shell.received].sort() }).toEqual({ answers: [{ autostart: false }, { autostart: true }], received: ["autostart.set", "autostart.show"] });
  });

  test("answers a write whose reply the shell's exit lost with OutcomeUnknown", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "exit" });
    const lost = await within(Effect.runPromise(Effect.flip(shell.client["settings set"]({ autostart: true }))));
    const exit = await within(shell.exited);
    const next = await desktopShell({ enabled: shell.setting(), onSet: "apply" });
    const read = await within(Effect.runPromise(next.client["settings show"]({})));
    expect({ lost, exit, read, received: [...shell.received, ...next.received] }).toEqual({ lost: { _tag: "OutcomeUnknown" }, exit: 0, read: { autostart: true }, received: ["autostart.set", "autostart.show"] });
  });

  test("answers a write that the system took and the shell could not read back with OutcomeUnknown, and the next read asks the system", async () => {
    const shell = await desktopShell({ enabled: false, onSet: "unverified" });
    const unknown = await within(Effect.runPromise(Effect.flip(shell.client["settings set"]({ autostart: true }))));
    const read = await within(Effect.runPromise(shell.client["settings show"]({})));
    expect({ unknown, read, received: shell.received }).toEqual({ unknown: { _tag: "OutcomeUnknown" }, read: { autostart: true }, received: ["autostart.set", "autostart.show"] });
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
