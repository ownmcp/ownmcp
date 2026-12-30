import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { Effect, Exit } from "effect";
import { grantOver, integration, mcpAt, seedAccounts, servesFrom, testEndpoint } from "../test/platform-engine.ts";
import { invalidParameter } from "../test/pipe-failure.ts";
import type { Break, Setup } from "../test/uncaught-engine.ts";
import type { Endpoint } from "./endpoint.ts";
import { stopWithin } from "./engine.ts";
import { connect } from "./transport.ts";

const directories: string[] = [];
const children: Bun.Subprocess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const directory = () => {
  const made = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-uncaught-"));
  directories.push(made);
  return made;
};

const installed = async () => {
  const place = { root: directory(), target: testEndpoint(directory()) };
  await seedAccounts(place.root, ["a"]);
  servesFrom(place.target, place.root);
  return place;
};

const started = ({ root, target }: { readonly root: string; readonly target: Endpoint }, setup: Setup = {}) => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "test", "uncaught-engine.ts"), root, JSON.stringify(target), JSON.stringify(setup)], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  const log = new Response(child.stderr).text();
  const ended = async () => {
    const code = await child.exited;
    return { code, at: performance.now(), lines: (await log).split("\n") };
  };
  return { child, ended };
};

const ready = async (child: Bun.Subprocess<"pipe", "pipe", "pipe">) => {
  const { value } = await child.stdout.getReader().read();
  return new TextDecoder().decode(value).startsWith("ready ");
};

const grant: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [{ kind: "account", account: "a", integration, level: "readWrite", exceptions: [] }] };

const serving = async (setup: Setup) => {
  const place = await installed();
  const engine = started(place, setup);
  if (!(await ready(engine.child))) throw new Error("The engine is not ready.");
  await grantOver(place.target, grant);
  const client = await mcpAt(place.target, "default");
  const broken = async (how: typeof Break.Type.how, after: readonly number[]) => {
    await client.called("break", { how, after });
    return performance.now();
  };
  const sent = (from = client) => from.called("send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "i-1" });
  return { place, engine, broken, sent };
};

const reached = async (target: Endpoint) => {
  const exit = await Effect.runPromiseExit(connect(target));
  if (Exit.isFailure(exit) || exit.value === "absent") return false;
  exit.value.destroy();
  return true;
};

const answered = async (target: Endpoint) => {
  const client = await mcpAt(target, "default");
  const answer = (await client.called("break", { how: "exception", after: [] })).result?.["structuredContent"];
  client.close();
  return answer;
};

const attemptAfter = async (place: { readonly root: string; readonly target: Endpoint }) => {
  const next = started(place);
  const again = await ready(next.child);
  const client = await mcpAt(place.target, "default");
  const attempt = (await client.called("ownmcp_attempt_show", { tool: "send_message", account: "a", intentId: "i-1" })).result?.["structuredContent"];
  client.close();
  await next.child.stdin.end();
  return { again, attempt, code: (await next.ended()).code };
};

const linesWith = (lines: readonly string[], text: string) => lines.filter((line) => line.includes(text)).length;

test.each([
  ["an exception", "exception"],
  ["a rejection", "rejection"],
] as const)("%s that nothing caught lets a running write end, takes no new connection, and ends the engine with exit code 1", async (_, how) => {
  const { place, engine, broken, sent } = await serving({ writeMs: 2_000 });
  const write = sent();
  await broken(how, [100]);
  await Bun.sleep(600);
  const during = { running: engine.child.exitCode === null, reached: await reached(place.target) };
  const answer = (await write).result?.["structuredContent"];
  const { code, lines } = await engine.ended();
  expect({ during, answer, code, logged: linesWith(lines, "An error that nothing caught: RangeError at "), stopped: linesWith(lines, "stopping on an error that nothing caught") }).toEqual({
    during: { running: true, reached: false },
    answer: { id: "c-1-m2" },
    code: 1,
    logged: 1,
    stopped: 1,
  });
  expect(await attemptAfter(place)).toEqual({ again: true, attempt: expect.objectContaining({ state: "committed" }), code: 0 });
});

test.each([
  ["the stop cuts off", 10_000, 5_000],
  ["the end of the process cuts off", 2_000, 2_000],
])("a write that %s after an error that nothing caught has an unknown outcome for the next engine", async (_, within, cutAfter) => {
  const { place, engine, broken, sent } = await serving({ writeMs: 60_000, within });
  void sent();
  const at = await broken("exception", [100]);
  const { code, at: end } = await engine.ended();
  expect({ code, waited: end - at >= cutAfter, inTime: end - at < cutAfter + 2_500 }).toEqual({ code: 1, waited: true, inTime: true });
  expect(await attemptAfter(place)).toEqual({ again: true, attempt: expect.objectContaining({ state: "maybe_committed" }), code: 0 });
});

test("a stop that hangs ends at its limit after the first error, and a second error neither extends it nor starts it again", async () => {
  const { engine, broken } = await serving({ stopHangs: true, within: 2_000 });
  const at = await broken("exception", [0, 1_000]);
  const { code, at: end, lines } = await engine.ended();
  expect({ code, waited: end - at > 1_900, inTime: end - at < 2_900, errors: linesWith(lines, "An error that nothing caught"), stops: linesWith(lines, "stopping on"), limit: linesWith(lines, "did not stop within 2000 ms") }).toEqual({
    code: 1,
    waited: true,
    inTime: true,
    errors: 2,
    stops: 1,
    limit: 1,
  });
});

test("an error that nothing caught during the start ends the engine with exit code 1 before it is ready, and the next one starts", async () => {
  const place = await installed();
  const { child, ended } = started(place, { breaksAtStart: true });
  const announced = await ready(child);
  const { code, lines } = await ended();
  expect({ announced, code, limit: linesWith(lines, "did not stop within"), reached: await reached(place.target) }).toEqual({ announced: false, code: 1, limit: 0, reached: false });
  const next = started(place);
  expect(await ready(next.child)).toBe(true);
});

test.skipIf(process.platform === "win32")("an error of the listening socket after the start is logged, and the engine takes the next connection and stops normally", async () => {
  const { place, engine, broken } = await serving({});
  await broken("socket", [0]);
  await Bun.sleep(500);
  const next = (await reached(place.target)) ? await answered(place.target) : "refused";
  await engine.child.stdin.end();
  const { code, lines } = await engine.ended();
  expect({ next, code, logged: linesWith(lines, "RangeError"), uncaught: linesWith(lines, "An error that nothing caught") }).toEqual({ next: {}, code: 0, logged: 1, uncaught: 0 });
});

describe.skipIf(process.platform !== "win32")("a failure to make the pipe for the next connection", () => {
  const writingOnTheLast = async () => {
    const served = await serving({ writeMs: 2_000 });
    await served.broken("pipe", [0]);
    await Bun.sleep(100);
    const last = await mcpAt(served.place.target, "default");
    await Bun.sleep(100);
    return { ...served, write: served.sent(last) };
  };

  test("ends the engine with exit code 1 after a write that starts 100 ms after the last connection, logs the code of the failure, and the next engine starts", async () => {
    const { place, engine, write } = await writingOnTheLast();
    const answer = await Promise.race([write.then(({ result }) => result?.["structuredContent"]), engine.ended().then(() => "ended")]);
    const { code, lines } = await engine.ended();
    expect({ answer, code, logged: linesWith(lines, `An error that nothing caught: CreateNamedPipeW failed with error ${invalidParameter}`), stopped: linesWith(lines, "stopping on an error that nothing caught") }).toEqual({
      answer: { id: "c-1-m2" },
      code: 1,
      logged: 1,
      stopped: 1,
    });
    expect(await attemptAfter(place)).toEqual({ again: true, attempt: expect.objectContaining({ state: "committed" }), code: 0 });
  });

  test("leaves a normal stop that comes right after it at exit code 0, without an error that nothing caught", async () => {
    const { engine } = await writingOnTheLast();
    await engine.child.stdin.end();
    const { code, lines } = await engine.ended();
    expect({ code, uncaught: linesWith(lines, "An error that nothing caught"), stopped: linesWith(lines, "stopping on the end of stdin") }).toEqual({ code: 0, uncaught: 0, stopped: 1 });
  });
});

test("the engine ends by itself as late as the app waits for a normal stop", () => {
  const supervisor = readFileSync(path.join(import.meta.dir, "../../desktop/crates/supervisor/src/engine_supervisor.rs"), "utf8");
  const product = supervisor.slice(supervisor.indexOf("pub const PRODUCT: Timing"));
  expect(Number(/stop_within: Duration::from_secs\((\d+)\)/.exec(product)?.[1]) * 1_000).toBe(stopWithin);
});
