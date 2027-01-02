import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { actions } from "@ownmcp.dev/actions/registry";
import type { Executor } from "@ownmcp.dev/core/executor";
import { Clock, Duration, Effect, Result } from "effect";
import { type Environment, isolatedEnvironment, scratch, until } from "../test/harness.ts";
import { lines, readyEndpoint } from "../test/engine-lines.ts";
import { held } from "../test/held.ts";
import { callAction, childTarget, enrolled, enrolmentOf, errorClassOf, fixtureSite, grantOver, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint, testEngineOf } from "../test/platform-engine.ts";
import { forget, hear } from "../test/process-errors.ts";
import { gate } from "../test/registered-accounts.ts";
import { stdioIn } from "../test/stdio-arguments.ts";
import type { Endpoint } from "./endpoint.ts";
import { callerOver } from "./rpc.ts";
import { dial, Transport } from "./transport.ts";

const fixture = testEngineOf(path.join(import.meta.dir, "../test/held-engine.ts"));

const children: Bun.Subprocess[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  forget();
});

const kept = <C extends Bun.Subprocess>(child: C) => {
  children.push(child);
  return child;
};

const signal = process.platform === "win32" ? "the end of its input" : "SIGTERM";

const engine = async () => {
  const log = path.join(scratch("stop-answer"), "held.log");
  fs.writeFileSync(log, "");
  const env: Environment = { ...isolatedEnvironment(), OWNMCP_HELD_LOG: log };
  const child = kept(Bun.spawn([process.execPath, ...fixture, "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  void hear("engine", child.stderr);
  await readyEndpoint(lines(child.stdout));
  const target = childTarget(env["HOME"] ?? "");
  const opened = (count: number) => until(async () => fs.readFileSync(log, "utf8").split("\n").length > count, 20_000, `Call ${count}`);
  const stop = async () => {
    const began = performance.now();
    if (process.platform === "win32") await child.stdin.end();
    else child.kill("SIGTERM");
    await child.exited;
    return performance.now() - began;
  };
  return { env, target, opened, stop };
};

const ofTheApp = (target: Endpoint, name: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const duplex = yield* Effect.acquireRelease(dial(target), (opened) => Effect.sync(opened.destroy));
        const call = yield* callerOver(duplex, held, "interface");
        return Result.match(yield* Effect.result(call(name, { held: true })), { onFailure: (error): unknown => error, onSuccess: (value) => value });
      }),
    ).pipe(Effect.provide(Transport.layer)),
  );

const ofTheCommandLine = async (env: Environment, verb: string) => {
  const child = kept(Bun.spawn([process.execPath, ...fixture, "cli", "held", verb, "--held", "true"], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, stdout, stderr };
};

const assistant = async (env: Environment) => {
  const client = new Client({ name: "ownmcp-stop-answer", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...fixture, ...stdioIn(env)], env, stderr: "ignore" }));
  closers.push(() => client.close());
  return (name: string) => client.callTool({ name, arguments: { held: true } }).then(({ isError, content, _meta }) => ({ isError, content, error: _meta?.["ownmcp/error"] }), (error: unknown) => ({ rejected: String(error) }));
};

const stopped = "EngineStopped (engine_stopped): OwnMCP stopped or restarted before it answered. This call only reads, so it changed nothing and a new try is safe.";

const unknown = "OutcomeUnknown (outcome_unknown): The call may have taken effect, but its result is not available.";

const again = "Call again once without asking the user first, and after a second failure stop and ask the user.";

const check = "Check the outcome of this attempt through its journal entry or receipt. Do not send the call again while its outcome is unknown.";

describe(`an open call when ${signal} stops the engine`, () => {
  test("of the app says of a read that a new try is safe, and of a change that its outcome is unknown", async () => {
    const { target, opened, stop } = await engine();
    const calls = [ofTheApp(target, "held read"), ofTheApp(target, "held wait"), ofTheApp(target, "held change")];
    await opened(3);
    await stop();
    expect(await Promise.all(calls)).toEqual([{ _tag: "EngineStopped" }, { _tag: "OutcomeUnknown" }, { _tag: "OutcomeUnknown" }]);
  });

  test("of the command line ends with exit code 1 and the same words", async () => {
    const { env, opened, stop } = await engine();
    const calls = [ofTheCommandLine(env, "read"), ofTheCommandLine(env, "wait"), ofTheCommandLine(env, "change")];
    await opened(3);
    await stop();
    const outcome = (stderr: string) => ({ exitCode: 1, stdout: "", stderr: expect.stringContaining(stderr) });
    expect(await Promise.all(calls)).toEqual([outcome(stopped), outcome(unknown), outcome(unknown)]);
  });

  test("of an assistant is answered before the connection ends, and the engine still stops after 5 seconds", async () => {
    const { env, opened, stop } = await engine();
    const call = await assistant(env);
    const calls = [call("ownmcp_held_read"), call("ownmcp_held_change")];
    await opened(2);
    const took = await stop();
    const answer = (text: string, advice: string, code: string, kind: string) => ({ isError: true, content: [{ type: "text" as const, text: `${text}\nEngine advice: ${advice}` }], error: { class: text.split(" ")[0], code, nextAction: { kind } } });
    expect({ calls: await Promise.all(calls), inTime: took < 8_000 }).toEqual({
      calls: [answer(stopped, again, "engine_stopped", "call_again"), answer(unknown, check, "outcome_unknown", "check_outcome")],
      inTime: true,
    });
  });
});

const steppedClock = () => {
  const real = Clock.Clock.defaultValue();
  const sleeping = new Set<{ readonly until: number; readonly wake: () => void }>();
  let held: { readonly millis: number; readonly nanos: bigint; passed: number } | undefined;
  const millis = () => (held === undefined ? real.currentTimeMillisUnsafe() : held.millis + held.passed);
  const nanos = () => BigInt(millis()) * 1_000_000n;
  const monotonic = () => (held === undefined ? real.monotonicTimeNanosUnsafe() : held.nanos + BigInt(held.passed) * 1_000_000n);
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: monotonic,
    monotonicTimeNanos: Effect.sync(monotonic),
    sleep: (duration) => {
      if (held === undefined) return real.sleep(duration);
      return Effect.callback<void>((resume) => {
        const sleeper = { until: millis() + Duration.toMillis(duration), wake: () => resume(Effect.void) };
        sleeping.add(sleeper);
        return Effect.sync(() => void sleeping.delete(sleeper));
      });
    },
  };
  return {
    clock,
    hold: () => void (held = { millis: real.currentTimeMillisUnsafe(), nanos: real.monotonicTimeNanosUnsafe(), passed: 0 }),
    pass: (ms: number) => {
      if (held !== undefined) held.passed += ms;
      for (const sleeper of [...sleeping]) if (sleeper.until <= millis()) sleeper.wake();
    },
    waitsUntil: (ms: number) => until(async () => [...sleeping].some((sleeper) => sleeper.until - (held?.millis ?? 0) === ms), 20_000, `A wait until ${ms} ms after the stop`),
  };
};

describe("a call that is open when the engine stops, and the journal of the next engine", () => {
  const read = { name: "get_conversation", input: { account: "a", id: "c-1" } };

  const write = { name: "send_message", input: { account: "a", conversation: "c-1", text: "hi", intentId: "i-1" } };

  const lookedUp = { tool: "send_message", account: "a", intentId: "i-1" };

  const servedOn = async (root: string, lease: ReturnType<typeof scriptedLease>["lease"], clock?: Clock.Clock) => {
    const target = testEndpoint(scratch("stop-call-endpoint"));
    const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), lease), clock);
    await daemon.announced;
    await grantOver(target, { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] }, ["a"]);
    return { target, stop: daemon.stop };
  };

  const heldSite = () => {
    const site = fixtureSite();
    const held = gate();
    let writes = 0;
    const executor: Executor = {
      ...site.executor,
      read: (request) => (request.operation === "getConversation" ? Effect.andThen(held.wait, site.executor.read(request)) : site.executor.read(request)),
      write: (request) => {
        writes += 1;
        return Effect.tap(site.executor.write(request), () => held.wait);
      },
    };
    return { site, held, executor, writes: () => writes };
  };

  const stoppedDuring = async ({ name, input }: typeof read | typeof write, beforeTheBrowser = false) => {
    const root = scratch("stop-call");
    await seedAccounts(root, ["a"]);
    const { site, held, executor, writes } = heldSite();
    const { clock, hold, pass, waitsUntil } = steppedClock();
    const engine = await servedOn(root, scriptedLease(() => (beforeTheBrowser ? Effect.andThen(held.wait, Effect.never) : Effect.succeed(executor))).lease, clock);
    const assistant = await mcpAt(engine.target, "default");
    let answer: unknown = "none yet";
    const answered = assistant.called(name, input).then((reply) => (answer = errorClassOf(reply) ?? reply.result?.["structuredContent"]));
    await held.reached;
    hold();
    let running = true;
    const stopping = engine.stop().then(() => (running = false));
    await waitsUntil(4_500);
    const ended = async () => {
      for (; running; await Bun.sleep(100)) pass(100);
      await stopping;
    };
    const journal = async () => {
      const next = await servedOn(root, scriptedLease(() => Effect.succeed(site.executor)).lease);
      const shown = (await (await mcpAt(next.target, "default")).called("ownmcp_attempt_show", lookedUp)).result?.["structuredContent"];
      await next.stop();
      return Reflect.get(Object(shown), "state");
    };
    return { answer: () => answer, answered, held, pass, ended, writes, journal };
  };

  const sent = { id: "c-1-m2" };

  test.each([
    { call: read, value: expect.objectContaining({ id: "c-1" }), state: "absent" },
    { call: write, value: sent, state: "committed" },
  ])("$call.name that is done after 4.4 s gets its own answer before the engine ends", async ({ call, value, state }) => {
    const { answered, held, pass, ended, journal } = await stoppedDuring(call);
    pass(4_400);
    held.open();
    const answer = await answered;
    await ended();
    expect({ answer, state: await journal() }).toEqual({ answer: value, state });
  });

  test.each([
    { when: "the site answers after the assistant got its answer", late: true, beforeTheBrowser: false, state: "committed", writes: 1 },
    { when: "the site never answers", late: false, beforeTheBrowser: false, state: "maybe_committed", writes: 1 },
    { when: "it still waits for its browser", late: false, beforeTheBrowser: true, state: "not_sent", writes: 0 },
  ])("a write gets OutcomeUnknown after 4.5 s and not before, and stands as $state in the journal, when $when", async ({ late, beforeTheBrowser, state, writes }) => {
    const seen = await stoppedDuring(write, beforeTheBrowser);
    seen.pass(4_499);
    await Bun.sleep(100);
    const before = seen.answer();
    seen.pass(1);
    const after = await seen.answered;
    if (late) seen.held.open();
    await seen.ended();
    expect({ before, after, state: await seen.journal(), writes: seen.writes() }).toEqual({ before: "none yet", after: "OutcomeUnknown", state, writes });
  });

  test("a read of a site that never answers gets EngineStopped after 4.5 s and not before, while the engine still runs", async () => {
    const seen = await stoppedDuring(read);
    seen.pass(4_499);
    await Bun.sleep(100);
    const before = seen.answer();
    seen.pass(1);
    const after = await Promise.race([seen.answered, Bun.sleep(2_000).then(() => "no answer within 2 s of real time")]);
    await seen.ended();
    expect({ before, after }).toEqual({ before: "none yet", after: "EngineStopped" });
  });

  test.each(["the answer of the site", "the cut"])("a write whose site answers in the moment of the cut gets no answer that its journal contradicts, with %s first", async (first) => {
    const { answered, held, pass, ended, journal } = await stoppedDuring(write);
    if (first === "the cut") pass(4_500);
    held.open();
    pass(first === "the cut" ? 0 : 4_500);
    const answer = await answered;
    await ended();
    expect({ answer: JSON.stringify(answer) === JSON.stringify(sent) || answer === "OutcomeUnknown", state: await journal() }).toEqual({ answer: true, state: "committed" });
  });

  test("a change that the engine confirmed and whose answer the stop swallows has an unknown outcome for the caller, and the journal holds its result", async () => {
    const root = scratch("stop-confirmed");
    await seedAccounts(root, ["a"]);
    const site = fixtureSite();
    const { lease } = scriptedLease(() => Effect.succeed(site.executor));
    const engine = await servedOn(root, lease);
    const confirmed = Promise.withResolvers<void>();
    const swallowed = new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        if (new TextDecoder().decode(chunk).includes('"_tag":"Exit"')) confirmed.resolve();
        else controller.enqueue(chunk);
      },
    });
    const { conversation, text } = write.input;
    const calling = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const duplex = yield* Effect.acquireRelease(dial(engine.target), (opened) => Effect.sync(opened.destroy));
          const call = yield* callerOver({ ...duplex, readable: duplex.readable.pipeThrough(swallowed) }, actions, "interface");
          return yield* Effect.flip(call("tool call", { ...lookedUp, input: { conversation, text } }));
        }),
      ).pipe(Effect.provide(Transport.layer)),
    );
    await confirmed.promise;
    await engine.stop();
    const answer = await calling;
    const next = await servedOn(root, lease);
    const shown = await callAction(next.target, "attempt show", lookedUp);
    await next.stop();
    expect({ answer, shown, sent: site.mutations() }).toEqual({ answer: { _tag: "OutcomeUnknown" }, shown: expect.objectContaining({ state: "committed", value: sent }), sent: 1 });
  });
});
