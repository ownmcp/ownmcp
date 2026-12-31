import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { actions } from "@ownmcp.dev/actions/registry";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { traceOf } from "@ownmcp.dev/core/log";
import { preface } from "@ownmcp.dev/protocol/interface";
import { Clock, Deferred, Effect, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import { lines, readyEndpoint } from "../test/engine-lines.ts";
import { secrets } from "../test/log-engine.ts";
import { servicesAt } from "../test/mirror-start.ts";
import { forget, hear } from "../test/process-errors.ts";
import { actionOver, callAction, childEnvironment, childTarget, cliChild, grantOver, installationServedAt, integration, mcpAt, seedAccounts, servesFrom, testEndpoint } from "../test/platform-engine.ts";
import { stores } from "./daemon.ts";
import type { Endpoint } from "./endpoint.ts";
import { connectionErrorBurst, engineErrorBurst, errorWindow, limitedConnection, limitedEngine, lineLength, lineOf } from "./log.ts";
import { settingsFile } from "./platform.ts";
import { callerOver } from "./rpc.ts";
import { endMarker } from "./session.ts";
import { connect } from "./transport.ts";
import { shortPathOf } from "./windows/short-path.ts";

const directories: string[] = [];
const children: Bun.Subprocess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  forget();
});

const directory = () => {
  const made = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-log-"));
  directories.push(made);
  return made;
};

const spawned = async (options: { readonly end?: string; readonly prepare?: (root: string) => Promise<void>; readonly target?: Endpoint; readonly home?: string; readonly root?: string } = {}) => {
  const root = options.root ?? directory();
  await seedAccounts(root, ["a"]);
  await options.prepare?.(root);
  const target = options.target ?? testEndpoint(directory());
  servesFrom(target, root);
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "test", "log-engine.ts"), root, JSON.stringify(target), options.end ?? ""], { env: { ...process.env, ...(options.home === undefined ? {} : { HOME: options.home, USERPROFILE: options.home }) }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  return { child, target, log: hear("engine", child.stderr) };
};

const engine = async (options: Parameters<typeof spawned>[0] = {}) => {
  const { child, target, log } = await spawned(options);
  await readyEndpoint(lines(child.stdout));
  const stop = async () => {
    await child.stdin.end();
    return (await log).split("\n").filter((line) => line !== "");
  };
  return { target, stop };
};

const encoder = new TextEncoder();

const frame = (message: object) => encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };

const listen = (id: string) => frame({ id, method: "subscriptions/listen", params: { notifications: { toolsListChanged: true }, _meta: meta } });

const opened = async (target: Endpoint, route: "mcp" | "rpc") => {
  const duplex = await Effect.runPromise(connect(target));
  if (duplex === "absent") throw new Error("The engine does not listen.");
  await duplex.write(route === "mcp" ? preface("mcp", "default", installationServedAt(target)) : preface("rpc"));
  const decoder = new TextDecoder();
  const reader = duplex.readable.getReader();
  let answers = "";
  const answered = async (text: string) => {
    while (!answers.includes(text)) {
      const { value, done } = await reader.read();
      if (done) return;
      answers += decoder.decode(value, { stream: true });
    }
  };
  const close = async () => {
    await duplex.write(Uint8Array.of(endMarker));
    for (let read = await reader.read(); !read.done && !read.value.includes(endMarker); read = await reader.read());
    duplex.destroy();
  };
  return { write: duplex.write, answered, close, destroy: duplex.destroy };
};

const grant: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [{ kind: "account", account: "a", integration, level: "readWrite", exceptions: [] }] };

const last = frame({ id: "last", method: "tools/list", params: { _meta: meta } });

test("the log of the engine names the class and the place of each error, and holds no content of the site and no input of a caller", async () => {
  const { target, stop } = await engine();
  await grantOver(target, grant);
  const client = await mcpAt(target, "default");
  await client.called("labelled", {});
  await client.called("searched", { query: secrets.search });
  await client.called("get_conversation", { account: "a", id: "c-1" });
  await client.called("send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "i-1" });
  client.close();
  const raw = await opened(target, "mcp");
  for (const chunk of [listen(secrets.request), frame({ id: secrets.request, method: secrets.method }), encoder.encode(`{"id": ${secrets.mcpLine}\n`), last]) await raw.write(chunk);
  await raw.answered('"last"');
  await raw.close();
  const desktop = await opened(target, "rpc");
  await desktop.write(encoder.encode(`{"id": ${secrets.rpcLine}\n`));
  await desktop.answered("\n");
  desktop.destroy();
  const lines = await stop();
  const log = lines.join("\n");
  expect(Object.values(secrets).filter((secret) => log.includes(secret))).toEqual([]);
  const count = (pattern: RegExp) => lines.filter((line) => pattern.test(line)).length;
  expect({
    reply: count(/The tool labelled returned a value outside its output schema: Expected boolean at \[\\"messages\\"\]\[0\]\[\\"labels\\"\]\[unnamed key\]/),
    search: count(/RangeError at .*log-engine\.ts:\d+:\d+/),
    readAndWrite: count(/SyntaxError at .*log-engine\.ts:\d+:\d+/),
    liveId: count(/Dropped a request with a live id\./),
  }).toEqual({ reply: 1, search: 1, readAndWrite: 2, liveId: 1 });
});

test("100 connections with one error each write the lines of one limit and one line with the number left out", async () => {
  const { target, stop } = await engine();
  const subscribed = async () => {
    const connection = await opened(target, "mcp");
    await connection.write(listen("live"));
    await connection.answered("notifications/subscriptions/acknowledged");
    return connection;
  };
  const connections: Array<Awaited<ReturnType<typeof subscribed>>> = [];
  while (connections.length < 100) connections.push(...(await Promise.all(Array.from({ length: 10 }, subscribed))));
  await Promise.all(
    connections.map(async (connection) => {
      await connection.write(listen("live"));
      await connection.write(last);
      await connection.answered('"last"');
      await connection.close();
    }),
  );
  const lines = await stop();
  const limited = lines.filter((line) => /level=(?:WARN|ERROR)/.test(line));
  const leftOut = limited.flatMap((line) => /Left out (\d+) more warnings and errors of the engine\./.exec(line)?.[1] ?? []).map(Number);
  const dropped = limited.filter((line) => line.includes("Dropped a request with a live id.")).length;
  const others = limited.length - leftOut.length - dropped;
  expect({ reports: leftOut.length, counted: dropped + (leftOut[0] ?? 0) >= 100, oneLimit: dropped <= engineErrorBurst && dropped + others >= engineErrorBurst }).toEqual({ reports: 1, counted: true, oneLimit: true });
});

const leftOutIn = (lines: readonly string[]) => lines.flatMap((line) => /Left out (\d+) more warnings and errors of this connection\./.exec(line)?.[1] ?? []).map(Number);

test("a client that calls a failing read tool 40 times writes the lines of one connection, and the defect of another client is in the log", async () => {
  const { target, stop } = await engine();
  const loud = await mcpAt(target, "default");
  for (let sent = 0; sent < 40; sent += 1) await loud.called("labelled", {});
  const quiet = await mcpAt(target, "default");
  await quiet.called("searched", { query: secrets.search });
  quiet.close();
  loud.close();
  const lines = await stop();
  expect({ loud: lines.filter((line) => line.includes("The tool labelled")).length, leftOut: leftOutIn(lines), quiet: lines.filter((line) => failure.test(line)).length }).toEqual({ loud: connectionErrorBurst, leftOut: [80 - connectionErrorBurst], quiet: 1 });
});

test("the errors the front reports, a defect Effect logs and a warning of the dispatcher share the lines of their connection", async () => {
  const { target, stop } = await engine();
  await grantOver(target, grant);
  const connection = await opened(target, "mcp");
  const called = async (id: string, name: string, input: object) => {
    await connection.write(frame({ id, method: "tools/call", params: { name, arguments: input, _meta: meta } }));
    await connection.answered(`"${id}"`);
  };
  await called("unreadable", "send_message", { account: "a", conversation: "c-1", text: "unreadable", intentId: "i-1" });
  for (let sent = 0; sent < 6; sent += 1) await called(`search-${sent}`, "searched", { query: secrets.search });
  for (let sent = 0; sent < 8; sent += 1) await connection.write(listen("live"));
  await connection.write(last);
  await connection.answered('"last"');
  await connection.close();
  const lines = await stop();
  const count = (pattern: RegExp) => lines.filter((line) => pattern.test(line)).length;
  expect({ warnings: count(/cannot read the reply/), defects: count(failure), reported: count(/Dropped a request/), leftOut: leftOutIn(lines) }).toEqual({ warnings: 1, defects: 6, reported: 3, leftOut: [4] });
});

test("two connections of one profile, one after the other, each have their own lines for the warnings of the dispatcher", async () => {
  const { target, stop } = await engine();
  await grantOver(target, grant);
  const extra = [1, 2];
  for (const [round, more] of extra.entries()) {
    const connection = await opened(target, "mcp");
    const ids = Array.from({ length: connectionErrorBurst + more }, (_, index) => `write-${round}-${index}`);
    for (const id of ids) await connection.write(frame({ id, method: "tools/call", params: { name: "send_message", arguments: { account: "a", conversation: "c-1", text: `unreadable ${id}`, intentId: id }, _meta: meta } }));
    for (const id of ids) await connection.answered(`"${id}"`);
    await connection.close();
  }
  const lines = await stop();
  expect({ warnings: lines.filter((line) => line.includes("cannot read the reply")).length, leftOut: leftOutIn(lines) }).toEqual({ warnings: extra.length * connectionErrorBurst, leftOut: extra });
});

const loudAt = async (target: Endpoint, calls: number) => {
  const client = await mcpAt(target, "default");
  for (let sent = 0; sent < calls; sent += 1) await client.called("labelled", {});
  client.close();
};

const accountedIn = (lines: readonly string[]) => lines.map((line) => Number(/Left out (\d+) more/.exec(line)?.[1] ?? 1)).reduce((sum, count) => sum + count, 0);

test.each([
  ["four assistants at the same time", 160, (target: Endpoint) => Promise.all(Array.from({ length: 4 }, () => loudAt(target, 40)))],
  [
    "one assistant that connects four times",
    80,
    async (target: Endpoint) => {
      for (let round = 0; round < 4; round += 1) await loudAt(target, 20);
    },
  ],
])("the lines in the log and the numbers left out are together all lines of the calls of %s", async (_, calls, run) => {
  const { target, stop } = await engine();
  await run(target);
  const lines = await stop();
  expect(accountedIn(lines.filter((line) => /The tool labelled|Left out/.test(line)))).toBe(calls * 2);
});

test("the limit of the engine holds for the lines with a number too, and the engine adds their numbers to its own", async () => {
  const logs: string[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      const connection = limitedConnection(Effect.replicateEffect(Effect.logError("line"), connectionErrorBurst + 2));
      yield* limitedEngine(Effect.replicateEffect(connection, 40)).pipe(Effect.provideService(Clock.Clock, clock));
    }).pipe(Effect.scoped, Effect.provide(Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]))),
  );
  expect({ written: logs.length, accounted: accountedIn(logs) }).toEqual({ written: engineErrorBurst + 1, accounted: 40 * (connectionErrorBurst + 2) });
});

test("the calls of one desktop connection share the lines of that connection", async () => {
  const { target, stop } = await engine();
  await Effect.runPromise(
    Effect.gen(function* () {
      const duplex = yield* connect(target);
      if (duplex === "absent") return yield* Effect.die(new Error("The engine does not listen."));
      const call = yield* callerOver(duplex, actions);
      const write = (intentId: string) => call("tool call", { tool: "send_message", account: "a", input: { conversation: "c-1", text: `unreadable ${intentId}` }, intentId });
      yield* Effect.forEach(Array.from({ length: connectionErrorBurst + 3 }, (_, index) => `write-${index}`), (id) => Effect.exit(write(id)));
    }).pipe(Effect.scoped),
  );
  const lines = await stop();
  expect({ warnings: lines.filter((line) => line.includes("cannot read the reply")).length, leftOut: leftOutIn(lines) }).toEqual({ warnings: connectionErrorBurst, leftOut: [3] });
});

const unreadable = { tool: "get_conversation", account: "a", input: { id: secrets.search } };

const overBothRoutes = async () => {
  const home = directory();
  const { target, stop } = await engine({ target: childTarget(home) });
  await actionOver(target, "tool call", unreadable).catch(() => undefined);
  await cliChild(childEnvironment(home), ["tool", "call", "--tool", unreadable.tool, "--account", unreadable.account, "--input", "-"], JSON.stringify(unreadable.input));
  return (await stop()).filter((line) => line.includes("level=ERROR"));
};

test("a defect of a call of the app and of a call of the command line leaves one line each, with the class and the place of the error", async () => {
  const lines = await overBothRoutes();
  expect(lines).toEqual([expect.stringMatching(/ message="SyntaxError at .*\(log-engine\.ts:\d+:\d+\)/), expect.stringMatching(/ message="SyntaxError at .*\(log-engine\.ts:\d+:\d+\)/)]);
});

test("a defect of a call of the app or of the command line keeps the input of the caller and the text of the error out of the log", async () => {
  const log = (await overBothRoutes()).join("\n");
  expect({ logged: log.includes("SyntaxError"), leaked: Object.values(secrets).filter((secret) => log.includes(secret)) }).toEqual({ logged: true, leaked: [] });
});

test("the defects of one connection of the app share the lines of that connection", async () => {
  const { target, stop } = await engine();
  await Effect.runPromise(
    Effect.gen(function* () {
      const duplex = yield* connect(target);
      if (duplex === "absent") return yield* Effect.die(new Error("The engine does not listen."));
      const call = yield* callerOver(duplex, actions);
      yield* Effect.replicateEffect(Effect.exit(call("tool call", unreadable)), connectionErrorBurst + 3);
    }).pipe(Effect.scoped),
  );
  const lines = await stop();
  expect({ defects: lines.filter((line) => line.includes("SyntaxError")).length, leftOut: leftOutIn(lines) }).toEqual({ defects: connectionErrorBurst, leftOut: [3] });
});

test("work that outlives its connection reaches the log up to the limit of the engine", async () => {
  const logs: string[] = [];
  await Effect.runPromise(
    limitedEngine(
      Effect.gen(function* () {
        const ended = yield* Deferred.make<void>();
        const work = Effect.andThen(Deferred.await(ended), Effect.replicateEffect(Effect.logError("line"), engineErrorBurst + 7));
        const running = yield* limitedConnection(Effect.forkDetach(work));
        yield* Deferred.succeed(ended, undefined);
        yield* Fiber.join(running);
      }),
    ).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]))),
  );
  expect(logs).toEqual([...Array.from({ length: engineErrorBurst }, () => "line"), "Left out 7 more warnings and errors of the engine."]);
});

test("a connection says 5 s after its first line how many it left out, and writes again from then on", async () => {
  const logs: string[] = [];
  const line = Effect.logError("line");
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      const connection = Effect.gen(function* () {
        yield* Effect.replicateEffect(line, connectionErrorBurst + 2);
        yield* clock.adjust(errorWindow - 1);
        const before = [...logs];
        yield* clock.adjust(1);
        const atItsEnd = [...logs];
        yield* line;
        return { before, atItsEnd, after: [...logs] };
      });
      return yield* limitedEngine(limitedConnection(connection)).pipe(Effect.provideService(Clock.Clock, clock));
    }).pipe(Effect.scoped, Effect.provide(Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]))),
  );
  const burst = Array.from({ length: connectionErrorBurst }, () => "line");
  const leftOut = "Left out 2 more warnings and errors of this connection.";
  expect(seen).toEqual({ before: burst, atItsEnd: [...burst, leftOut], after: [...burst, leftOut, "line"] });
});

const planted = async (root: string) => {
  const file = settingsFile(root);
  const value = JSON.stringify({ [secrets.field]: secrets.message });
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* stores.settings(file, "retained");
      yield* sql`INSERT INTO schedule_rule (account, id, position, value, revision) VALUES ('a', 'r-1', 0, ${value}, 1)`;
    }).pipe(Effect.scoped, Effect.provide(servicesAt(root))),
  );
};

test("a stored value outside its schema leaves the expectation and the path in the log, and neither its keys nor its values", async () => {
  const { target, stop } = await engine({ prepare: planted });
  await grantOver(target, grant);
  await callAction(target, "client group", { id: "default", desktopControl: true });
  const client = await mcpAt(target, "default");
  await client.called("ownmcp_schedule_show", { account: "a" });
  client.close();
  const lines = await stop();
  expect({ named: lines.filter((line) => line.includes('SchemaError: Missing key at [\\"weekdays\\"]')).length, leaked: lines.filter((line) => line.includes("SECRET")) }).toEqual({ named: 1, leaked: [] });
});

test.skipIf(process.platform !== "win32")("a failed write to a pipe keeps the number of its error", async () => {
  const { target, stop } = await engine();
  const duplex = await Effect.runPromise(connect(target));
  if (duplex === "absent") throw new Error("The engine does not listen.");
  duplex.destroy();
  const refused = await duplex.write(last).catch((error: unknown) => traceOf(error));
  await stop();
  expect(refused).toBe("WriteFile failed with error 995.");
});

const homeIn = (name: string) => {
  const home = path.join(directory(), name);
  mkdirSync(path.join(home, "data"), { recursive: true });
  return home;
};

const accountsLine = async (options: { readonly home: string; readonly root: string }) => {
  const { stop } = await engine(options);
  const lines = await stop();
  return { line: lines.find((line) => line.includes("cannot be read, so no account is active")), leaked: lines.filter((line) => line.includes("SECRET")) };
};

const accountsIn = (folder: string) => expect.stringContaining(`The accounts in ${path.join(folder, "accounts.sqlite")} cannot be read`);

test("a path in the home folder starts with ~ in the log", async () => {
  const home = homeIn("SECRET o'Brien (1)+");
  expect(await accountsLine({ home, root: path.join(home, "data") })).toEqual({ line: accountsIn(path.join("~", "data")), leaked: [] });
});

test.skipIf(process.platform === "win32")("a path in the target of a home folder that is a link starts with ~ in the log", async () => {
  const target = homeIn("SECRET-TARGET");
  const home = path.join(directory(), "SECRET-LINK");
  symlinkSync(target, home);
  expect(await accountsLine({ home, root: path.join(realpathSync(target), "data") })).toEqual({ line: accountsIn(path.join("~", "data")), leaked: [] });
});

test.skipIf(process.platform !== "win32")("a path with the short form of the home folder starts with ~ in the log", async () => {
  const home = homeIn("SECRET long folder name");
  expect(await accountsLine({ home, root: path.join(shortPathOf(home), "data") })).toEqual({ line: accountsIn(path.join("~", "data")), leaked: [] });
});

test("the engine starts when its home folder cannot be read", async () => {
  const root = directory();
  const file = path.join(root, "file");
  writeFileSync(file, "");
  expect((await accountsLine({ home: path.join(file, "home"), root })).line).toEqual(accountsIn(root));
});

test("an error that nothing caught has ~ in place of the home folder", async () => {
  const home = homeIn("SECRET");
  const { log } = await spawned({ end: "path", home, root: path.join(home, "data") });
  const written = await log;
  expect({ line: written.split("\n").find((line) => line.startsWith("An error that nothing caught")), leaked: written.includes("SECRET") }).toEqual({ line: expect.stringContaining(`EndpointUnsafe: ${path.join("~", "data")} is not private`), leaked: false });
});

describe("a line of the log", () => {
  const line = lineOf("linux", ["/home/dan"]);

  test("has ~ in place of a home folder that lies across its end", () => {
    const text = `${"x".repeat(lineLength - 9)} `;
    expect(line(`${text}/home/dan/data`)).toBe(`${text}~/data`);
    expect(line(`${text}/home/dan/data/accounts.sqlite`)).toBe(`${text}~/data/a...`);
  });

  test("stays as it is when it is written a second time", () => {
    const written = line("first\nsecond\u2028third");
    expect([written, line(written)]).toEqual(["first\\u000asecond\\u2028third", written]);
  });

  test("has room for twice the longest trace, six errors with five places each", () => {
    const failsWithFiveNamedPlaces = (cause: unknown) => {
      const inTheStoreOfTheAccount = () => {
        throw Object.assign(new Error("", { cause }), { name: "SqliteTransactionError", code: "SQLITE_CONSTRAINT_FOREIGNKEY", errno: 787, osErrno: 112, operation: "transaction" });
      };
      const inTheJournalOfTheDevice = () => {
        inTheStoreOfTheAccount();
      };
      const inTheSessionOfTheCaller = () => {
        inTheJournalOfTheDevice();
      };
      const inTheTurnOfTheAccount = () => {
        inTheSessionOfTheCaller();
      };
      inTheTurnOfTheAccount();
    };
    const chained = Array.from({ length: 6 }).reduce<unknown>((cause) => {
      try {
        failsWithFiveNamedPlaces(cause);
      } catch (error) {
        return error;
      }
    }, undefined);
    const trace = traceOf(chained);
    expect({ errors: trace.split(", caused by ").length, places: trace.split(" at ").length - 1, fits: trace.length * 2 <= lineLength }).toEqual({ errors: 6, places: 30, fits: true });
  });

  test.each([
    ["a warning", "long"],
    ["an error that nothing caught", "long path"],
  ])("is the whole of %s with a line break and 10,000 characters, and ends at the limit", async (_, end) => {
    const { child, log } = await spawned({ end });
    await child.stdin.end();
    const lines = (await log).split("\n").filter((written) => written.includes("xxx"));
    expect(lines.map((written) => [written.includes("first\\u000axxx"), written.length])).toEqual([[true, lineLength + "...".length]]);
  });
});

const failure = /RangeError at .*log-engine\.ts:\d+:\d+/;

test("a defect of the program ends the engine with exit code 1 and the class and place of the error in the log", async () => {
  const { child, log } = await spawned({ end: "defect" });
  const written = await log;
  expect({ exitCode: await child.exited, leaked: written.includes(secrets.end), named: failure.test(written) }).toEqual({ exitCode: 1, leaked: false, named: true });
});

test.each([
  ["an exception", "exception"],
  ["a rejection", "rejection"],
])("%s that nothing caught leaves the class and place of the error in the log", async (_, end) => {
  const { log } = await spawned({ end });
  const written = await log;
  expect({ leaked: written.includes(secrets.end), named: failure.test(written) }).toEqual({ leaked: false, named: true });
});
