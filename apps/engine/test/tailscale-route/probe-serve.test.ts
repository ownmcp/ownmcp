import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Option } from "effect";
import { type Environment, isolatedEnvironment, run, scratch, within } from "../harness.ts";
import { cliChild, testEngine, testEngineOf } from "../platform-engine.ts";
import { closeRoutes, onEnd } from "./harness.ts";
import { signInOver } from "./sign-in.ts";
import { standInHost } from "./stand-in-host.ts";
import { isAlive, lastOf, mappingsLeft, nextOf, type StandInTailscale, standInTailscale } from "./tailscale.ts";

afterEach(closeRoutes);

const quoted = (words: ReadonlyArray<string>) => words.map((word) => `"${word}"`).join(" ");

const isWindows = process.platform === "win32";

const guarded = (tailscale: StandInTailscale): Environment => {
  const program = quoted(Option.getOrThrow(Effect.runSync(standInHost(tailscale.folder).command)));
  if (isWindows) writeFileSync(path.join(tailscale.folder, "tailscale.cmd"), `@${program} %*\r\n`);
  else writeFileSync(path.join(tailscale.folder, "tailscale"), `#!/bin/sh\nexec ${program} "$@"\n`, { mode: 0o755 });
  const { PATH = "", ...env } = Object.fromEntries(Object.entries(isolatedEnvironment()).map(([name, value]) => [name.toUpperCase() === "PATH" ? "PATH" : name, value]));
  return { ...env, PATH: [tailscale.folder, PATH].join(path.delimiter), OWNMCP_STAND_IN_TAILSCALE: tailscale.folder, OWNMCP_PROBE: "1" };
};

const startedAs = async (command: ReadonlyArray<string>, env: Environment) => {
  const child = Bun.spawn([...command], { env, stdin: "pipe", stdout: "pipe", stderr: "ignore", detached: true });
  onEnd(async () => {
    try {
      process.kill(isWindows ? child.pid : -child.pid, "SIGKILL");
    } catch {
      return;
    }
  });
  let text = "";
  const first = Promise.withResolvers<void>();
  const output = (async () => {
    for await (const part of child.stdout.pipeThrough(new TextDecoderStream())) if ((text += part).includes("\n")) first.resolve();
    first.reject(new Error(`The engine ended before its first line: ${text}`));
  })();
  await within(first.promise, 40_000, "The first line of the engine");
  const lines = async () => {
    await output;
    return text.trimEnd().split("\n");
  };
  return { child, lines };
};

const jsonOf = ({ stdout }: { readonly stdout: string }): unknown => JSON.parse(stdout);

const callsOver = (env: Environment, folder: string) => {
  const call = (...line: ReadonlyArray<string>) => run([process.execPath, ...testEngine, "probe", "cli", folder, ...line, "--json"], { env, timeoutMs: 60_000 });
  const show = async () => jsonOf(await call("tailscale", "show"));
  const ready = async () => {
    await call("tailscale", "route", "--on", "true");
    return lastOf(show, (shown) => JSON.stringify(shown).includes('"ready"'), 30_000);
  };
  return { call, show, ready };
};

const probing = [process.execPath, ...testEngineOf(path.join(import.meta.dir, "probing-engine.ts")), "issuer"];

const asTheAppStarts = (folder: string) => {
  const script = path.join(scratch("beside"), "ownmcp-engine");
  writeFileSync(script, `#!/bin/sh\nOWNMCP_PROBE=1 exec ${quoted([...probing, folder, "--serve", "--supervised"])}\n`, { mode: 0o755 });
  return [script, "daemon", "--supervised"];
};

describe.skipIf(isWindows)("the probe over the installed Tailscale", () => {
  type Started = Awaited<ReturnType<typeof startedAs>>["child"];

  const inTerminal = (folder: string) => [...probing, folder, "--serve"];
  const endpointLine = /^\{"name":"issuer","endpoint":".+"\}$/;
  const closing = ({ stdin }: Started) => void stdin.end();

  const ends: ReadonlyArray<readonly [string, (folder: string) => ReadonlyArray<string>, (child: Started) => void, ReadonlyArray<RegExp>]> = [
    ["Ctrl+C in its terminal", inTerminal, ({ pid }) => void process.kill(-pid, "SIGINT"), [endpointLine]],
    ["SIGTERM", inTerminal, ({ pid }) => void process.kill(pid, "SIGTERM"), [endpointLine]],
    ["the end of its stdin", inTerminal, closing, [endpointLine]],
    ["the end of the app that started it", asTheAppStarts, closing, [/^ready .+engine\.sock$/, /^pong$/]],
  ];

  test.each(ends)("starts switched off, gets ready once switched on, and %s leaves no tailscale serve", async (_, commandOf, end, expected) => {
    const tailscale = standInTailscale();
    const env = guarded(tailscale);
    const folder = path.join(scratch("probe-serve"), "data");
    const { child, lines } = await startedAs(commandOf(folder), env);
    const { show, ready } = callsOver(env, folder);
    const before = [await show(), tailscale.calls().length];
    const shown = await ready();
    if (expected.length > 1) {
      void child.stdin.write("ping\n");
      await child.stdin.flush();
    }
    const serve = tailscale.calls("serve").map(({ pid }) => [pid, isAlive(pid)] as const);
    end(child);
    const exit = await within(child.exited, 30_000, "The end of the probe");
    const left = await lastOf(async () => serve.filter(([pid]) => isAlive(pid)).length, (count) => count === 0);
    expect({ before, shown, served: serve.map(([, alive]) => alive), exit, left, mappings: await mappingsLeft(tailscale), lines: (await lines()).filter((line) => !line.startsWith('{"jsonrpc":')) }).toEqual({
      before: [{ on: false, state: "off", captive: "unchecked" }, 0],
      shown: expect.objectContaining({ on: true, state: "ready", address: expect.stringMatching(/^https:\/\/.+\/mcp$/) }),
      served: [true],
      exit: 0,
      left: 0,
      mappings: {},
      lines: expected.map((line) => expect.stringMatching(line)),
    });
  });

  test("lists and removes an assistant that signed in, for the owner whom Tailscale names", async () => {
    const tailscale = standInTailscale();
    const env = guarded(tailscale);
    const folder = path.join(scratch("probe-serve"), "data");
    await startedAs(inTerminal(folder), env);
    const { call, ready } = callsOver(env, folder);
    await ready();
    const port = (await tailscale.session())?.port ?? 0;
    const { id, access } = await signInOver(() => port).signedIn();
    const { list } = signInOver(() => port);
    const listed = async () => (await call("client", "list")).stdout.includes(id);
    const before = [await listed(), await list(access)];
    const removed = await call("client", "remove", "--registration", id);
    expect({ before, removed: removed.exitCode, after: [await listed(), await list(access)] }).toEqual({ before: [true, 200], removed: 0, after: [false, 401] });
  });
});

test.skipIf(isWindows)("the command line reaches the probe through its folder and OWNMCP_PROBE=1 alone", async () => {
  const env = guarded(standInTailscale());
  const folder = path.join(scratch("probe-cli"), "data");
  await startedAs([process.execPath, ...testEngine, "probe", "issuer", folder, "--serve"], env);
  const engine = (args: ReadonlyArray<string>, probe = "1") => run([process.execPath, ...testEngine, ...args, "tailscale", "show", "--json"], { env: { ...env, OWNMCP_PROBE: probe }, timeoutMs: 60_000 });
  const [over, product, elsewhere, closed] = await Promise.all([engine(["probe", "cli", folder]), engine(["cli"]), engine(["probe", "cli", scratch("probe-none")]), engine(["probe", "cli", folder], "")]);
  expect({ over: jsonOf(over), product: product.exitCode, elsewhere: [elsewhere.exitCode, elsewhere.stderr.includes("This folder holds no run of this probe.")], closed: [closed.exitCode, closed.stderr.includes('Unknown subcommand "probe"')] }).toEqual({
    over: { on: false, state: "off", captive: "unchecked" },
    product: 3,
    elsewhere: [1, true],
    closed: [2, true],
  });
});

test.each([
  ["without OWNMCP_PROBE", ""],
  ["with OWNMCP_PROBE=1", "1"],
])("the engine of the desktop app keeps the private network address shut %s", async (_, probe) => {
  const tailscale = standInTailscale();
  const env = { ...guarded(tailscale), OWNMCP_PROBE: probe };
  await startedAs([process.execPath, ...testEngine, "daemon", "--supervised"], env);
  const shown = { on: false, state: "unmeasured", next: String(nextOf("unmeasured")), captive: "unchecked" };
  const before = await cliChild(env, ["tailscale", "show"]);
  const refused = await cliChild(env, ["tailscale", "route", "--on", "true"]);
  const after = await cliChild(env, ["tailscale", "show"]);
  expect({ before, refused, after, calls: tailscale.calls() }).toEqual({
    before: { exitCode: 0, output: shown },
    refused: { exitCode: 1, output: { error: expect.objectContaining({ _tag: "InputInvalid", paths: ["/on"] }) } },
    after: { exitCode: 0, output: shown },
    calls: [],
  });
});
