import * as BunServices from "@effect/platform-bun/BunServices";
import { actionCommands, type Call } from "@ownmcp.dev/actions/cli";
import { actions } from "@ownmcp.dev/actions/registry";
import type { AccountConnectState } from "@ownmcp.dev/contracts/connect";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { afterEach, describe, expect, test } from "bun:test";
import { Cause, Console, DateTime, Effect, Exit, Runtime } from "effect";
import { Command } from "effect/cli";
import { type ConnectEngine, connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { childEnvironment, cliChild, integration } from "../test/platform-engine.ts";
import { pastOpening } from "./cli.ts";

const engines: Array<ConnectEngine> = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

const attempt = "019b6f3e-7c00-7000-8000-000000000001";

const opening: AccountConnectState = { state: "opening", attempt };
const waiting: AccountConnectState = { state: "waiting", attempt, finish: "automatic" };

const place = { device: "other_device", destination: "Linked devices", action: "Scan the code", outcome: "This window closes by itself" } as const;
const cutoff = { at: DateTime.makeUnsafe("2026-12-05T10:00:00.000Z"), seconds: 60, source: "provider" } as const;

type Reply = AccountConnectState | { readonly fails: CatalogError };

const start = ["account", "connect", "--integration", "linkedin"];
const follow = ["account", "connect", "--form", "follow", "--attempt", attempt];

const ran = async (args: ReadonlyArray<string>, ...replies: ReadonlyArray<Reply>) => {
  const [asked, out, err] = [new Array<unknown>(), new Array<unknown>(), new Array<unknown>()];
  const call: Call<never, never> = (_, input) =>
    Effect.suspend(() => {
      const reply = replies[asked.push(input) - 1];
      if (reply === undefined) return Effect.die(new Error("One call too many."));
      return "fails" in reply ? Effect.fail(reply.fails) : Effect.succeed(reply);
    });
  const console: Console.Console = { ...globalThis.console, log: (text) => void out.push(text), error: (text) => void err.push(text) };
  const program = Command.runWith(Command.make("ownmcp").pipe(Command.withSubcommands(actionCommands(actions, pastOpening(call)))), { version: "0.0.0" })(args);
  const exit = await Effect.runPromiseExit(program.pipe(Effect.provideService(Console.Console, console), Effect.provide(BunServices.layer)));
  const failure = Exit.isSuccess(exit) ? undefined : Cause.squash(exit.cause);
  return { code: failure === undefined ? 0 : Runtime.getErrorExitCode(failure), silent: failure === undefined || !Runtime.getErrorReported(failure), asked, out, err };
};

describe("ownmcp account connect", () => {
  test.each([
    [{ state: "connected", attempt, account: "a1" }, 0],
    [{ state: "cancelled", attempt, by: "window" }, 5],
    [waiting, 6],
    [{ ...waiting, finish: "close_window", cooldown: { until: DateTime.makeUnsafe("2026-12-05T10:00:00.000Z"), untilOrigin: "provider" } }, 6],
    [opening, 7],
    [{ state: "checking", attempt }, 7],
    [{ state: "expired", attempt, source: "provider" }, 3],
    [{ state: "refused", attempt }, 4],
    [{ state: "step", attempt, step: { kind: "browser", id: "s-1", place, host: "learn.norvale.example", app: "site" }, cutoff }, 6],
    [{ state: "step", attempt, step: { kind: "display", id: "s-1", place }, cutoff }, 7],
    [{ state: "step", attempt, step: { kind: "unlock", id: "s-1", place, fields: [{ name: "pin", label: "PIN", secret: true }] }, cutoff }, 7],
  ] satisfies ReadonlyArray<readonly [AccountConnectState, number]>)("prints the state %j once and exits with %i", async (reply, code) => {
    const seen = await ran([...follow, "--json"], reply);
    expect({ ...seen, out: seen.out.map((line) => (JSON.parse(String(line)) as AccountConnectState).state) }).toEqual({ code, silent: true, asked: [{ form: "follow", attempt }], out: [reply.state], err: [] });
  });

  test("exits with 1 for every error, also while the desktop app is closed, and another command keeps 3", async () => {
    const absent = { fails: { _tag: "DesktopAppNotRunning" } } as const;
    const [structured, plain, other] = await Promise.all([ran([...start, "--json"], absent), ran(start, absent), ran(["status", "show", "--json"], absent)]);
    const line = '{"error":{"_tag":"DesktopAppNotRunning","code":"desktop_app_not_running"}}';
    expect([structured, plain, other].map(({ code, out, err }) => [code, out, err])).toEqual([
      [1, [line], []],
      [1, [], [expect.stringMatching(/^DesktopAppNotRunning /)]],
      [3, [line], []],
    ]);
  });

  test("waits once for the window after a start and prints that state alone", async () => {
    const outcomes = await Promise.all([ran([...start, "--json"], opening, waiting), ran([...start, "--json"], opening, opening), ran([...start, "--json"], waiting)]);
    const first = { integration: "linkedin" };
    const second = { form: "follow", attempt, state: "opening" };
    expect(outcomes.map(({ code, asked, out }) => ({ code, asked, out: out.map((line) => JSON.parse(String(line))) }))).toEqual([
      { code: 6, asked: [first, second], out: [waiting] },
      { code: 7, asked: [first, second], out: [opening] },
      { code: 6, asked: [first], out: [waiting] },
    ]);
  });

  test("ends its process with the code: 6 while the window waits, 5 after a cancel, 1 without the desktop app", async () => {
    const [root, home] = [scratch("exits-root"), scratch("exits-home")];
    const engine = await connectEngineAt(root, scriptedBrowser(root), { home });
    engines.push(engine);
    const command = (...args: ReadonlyArray<string>) => cliChild(childEnvironment(home), ["account", "connect", ...args]);
    const started = await command("--integration", integration);
    const running = (started.output as AccountConnectState).attempt;
    const cancelled = await command("--form", "cancel", "--attempt", running);
    await engine.stop();
    const closed = await command("--integration", integration);
    expect({ started, cancelled, closed }).toEqual({
      started: { exitCode: 6, output: { state: "waiting", attempt: running, finish: "automatic" } },
      cancelled: { exitCode: 5, output: { state: "cancelled", attempt: running, by: "caller" } },
      closed: { exitCode: 1, output: { error: { _tag: "DesktopAppNotRunning", code: "desktop_app_not_running" } } },
    });
  });

  test("ends the same start again with the code of the sign-in, and a second attempt beside it with 1", async () => {
    const [root, home] = [scratch("exits-again-root"), scratch("exits-again-home")];
    const engine = await connectEngineAt(root, scriptedBrowser(root), { home });
    engines.push(engine);
    const [mine, other] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
    const command = (...args: ReadonlyArray<string>) => cliChild(childEnvironment(home), ["account", "connect", ...args]);
    const starts = (named: string) => command("--integration", integration, "--attempt", named);
    const seen = [await starts(mine), await starts(mine), await starts(other), await command("--form", "cancel", "--attempt", mine), await starts(mine), await starts(other)];
    const waits = () => ({ exitCode: 6, output: { state: "waiting", attempt: mine } });
    const cancelled = () => ({ exitCode: 5, output: { state: "cancelled", attempt: mine, by: "caller" } });
    const refused = () => ({ exitCode: 1, output: { error: { _tag: "AttemptActive", code: "attempt_active" } } });
    expect(seen).toMatchObject([waits(), waits(), refused(), cancelled(), cancelled(), refused()]);
  });
});
