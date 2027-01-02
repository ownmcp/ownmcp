import { actions } from "@ownmcp.dev/actions/registry";
import { steps } from "@ownmcp.dev/actions/steps";
import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Option, Redacted, Result } from "effect";
import { type ConnectEngine, connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { actionOver, childEnvironment, cliChild } from "../test/platform-engine.ts";
import { codeStep, pinStep, scriptedBridge, withWays } from "../test/scripted-steps.ts";
import type { Endpoint } from "./endpoint.ts";
import { callerOver } from "./rpc.ts";
import type { Duplex } from "./session.ts";
import { connect } from "./transport.ts";

const [firstKey, secondKey] = ["4a".repeat(32), "5b".repeat(32)];

const canary = "c4nary";

const link = "schoolapp://link?code=c4nary-link";

const plain = "ownmcp rpc";

const keyed = (key: string) => `${plain} key=${key}`;

const encoder = new TextEncoder();

const opening = (duplex: Duplex, line: string): Duplex => {
  let opened = false;
  return {
    ...duplex,
    write: (chunk) => {
      const given = opened ? chunk : encoder.encode(`${line}\n`);
      opened = true;
      return duplex.write(given);
    },
  };
};

const dialled = (target: Endpoint) => Effect.flatMap(connect(target), (duplex) => (duplex === "absent" ? Effect.die(new Error("The daemon does not listen.")) : Effect.succeed(duplex)));

const called = (target: Endpoint, line: string, name: string, input: unknown) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const call = yield* callerOver(opening(yield* dialled(target), line), actions.merge(steps));
        return yield* Effect.result(call(name, input));
      }),
    ),
  );

const answeredRaw = async (target: Endpoint, tag: string, payload: unknown) => {
  const duplex = await Effect.runPromise(dialled(target));
  await duplex.write(encoder.encode(`${plain}\n${JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })}\n`));
  const decoder = new TextDecoder();
  let heard = "";
  for await (const chunk of duplex.readable) {
    heard += decoder.decode(chunk, { stream: true });
    if (heard.includes('"_tag":"Exit"')) break;
  }
  duplex.destroy();
  return heard;
};

const engines: Array<ConnectEngine> = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

const engineAt = async (label: string, key?: string) => {
  const [root, home] = [scratch(`${label}-root`), scratch(`${label}-home`)];
  const bridge = scriptedBridge();
  const engine = await connectEngineAt(root, scriptedBrowser(root), { home, sources: { of: (integration) => (integration === "relay" ? Option.some(bridge.source) : Option.none()) } });
  engines.push(engine);
  if (key !== undefined) await engine.tell(`key ${key}`);
  const begins = async (step: Parameters<ReturnType<typeof bridge.last>["offers"]>[0]) => {
    const attempt = await engine.start({ integration: "relay" });
    for (const end = performance.now() + 20_000; bridge.runs.length === 0 && performance.now() < end; ) await Bun.sleep(20);
    bridge.last().offers(step);
    for (;;) {
      const reply = await engine.follow(attempt);
      if ("state" in reply && reply.state === "step") return { attempt, step: reply.step.id };
      if (!("state" in reply) || reply.state !== "opening") throw new Error(`No step came: ${JSON.stringify(reply)}.`);
      await Bun.sleep(20);
    }
  };
  return { engine, home, bridge, begins };
};

const shownTo = (target: Endpoint, line: string, input: { readonly attempt: string; readonly step: string }) =>
  Effect.runPromise(Effect.promise(() => called(target, line, "step show", input))).then(
    Result.match({ onSuccess: (code) => (Redacted.isRedacted(code) ? Redacted.value(code) : "no code"), onFailure: (error) => error }),
  );

const kept = { _tag: "GrantDenied" };

const code = { code: { qr: canary }, open: link };

describe("the code of a step", () => {
  test("goes to the connection of the app alone, and every other caller reads the same refusal", async () => {
    const { engine, home, begins } = await engineAt("show", firstKey);
    const shown = await begins(codeStep(canary, undefined, link));
    const callers = [plain, keyed(secondKey), keyed(firstKey.slice(0, -1)), keyed(`${firstKey}0`), `${plain} later=${firstKey}`, keyed(firstKey)];
    const seen = [];
    for (const line of callers) seen.push(await shownTo(engine.target, line, shown));
    const unknown = { attempt: "019b6f3e-7c00-7000-8000-000000000001", step: shown.step };
    const command = await cliChild(childEnvironment(home), ["step", "show", "--attempt", shown.attempt, "--step", shown.step]);
    const warned = engine.logs.filter((line) => line.includes("kept the code"));
    expect({ seen, unknown: await shownTo(engine.target, plain, unknown), command: command.exitCode, warned: [warned.length, new Set(warned).size] }).toEqual({ seen: [kept, kept, kept, kept, kept, code], unknown: kept, command: 2, warned: [5, 1] });
    expect([...engine.logs, ...engine.replies].filter((line) => [canary, firstKey.slice(0, 8), secondKey.slice(0, 8)].some((secret) => line.includes(secret)))).toEqual([]);
  });

  test("stays closed to the key of an earlier start", async () => {
    const first = await engineAt("show-first", firstKey);
    const second = await engineAt("show-second", secondKey);
    const shown = await second.begins(codeStep(canary));
    await second.engine.tell(`key ${firstKey}`);
    expect([await shownTo(second.engine.target, keyed(firstKey), shown), await shownTo(second.engine.target, keyed(secondKey), shown), first.engine.target.path === second.engine.target.path]).toEqual([kept, { code: { qr: canary } }, false]);
  });

  test("stays closed in an engine that got no key, which answers every other call of the app", async () => {
    const { engine, begins } = await engineAt("show-none");
    const shown = await begins(codeStep(canary));
    const status = await called(engine.target, keyed(firstKey), "status show", {});
    const followed = await called(engine.target, keyed(firstKey), "account connect", { form: "follow", attempt: shown.attempt });
    expect({ seen: await shownTo(engine.target, keyed(firstKey), shown), status: Result.isSuccess(status), followed: Result.isSuccess(followed) }).toEqual({ seen: kept, status: true, followed: true });
  });
});

describe("the two private calls", () => {
  test("leave no value in a refusal, a log line or a reply", async () => {
    const { engine, bridge, begins } = await engineAt("value");
    const { attempt, step } = await begins(pinStep());
    const payloads = [{ attempt, step, values: canary }, { attempt, step, values: { pin: [canary] } }, { attempt, step, values: { pin: 1, [canary]: canary } }, { attempt, step, values: { other: canary } }, { attempt, step, values: { pin: canary }, way: canary }, { attempt, step, way: canary }, { attempt, step, values: { pin: canary }, code: canary }, { attempt: canary, step, values: { pin: canary } }, canary];
    const answers = [];
    for (const payload of payloads) answers.push(await answeredRaw(engine.target, "step value", payload));
    expect({ refused: answers.map((answer) => answer.includes('"InputInvalid"')), leaked: answers.filter((answer) => answer.includes(canary)), given: bridge.last().answers }).toEqual({ refused: payloads.map(() => true), leaked: [], given: [] });
    expect(engine.logs.filter((line) => line.includes(canary))).toEqual([]);
  });

  test("hand the way that the person picks to the bridge", async () => {
    const { engine, bridge, begins } = await engineAt("way");
    const { attempt, step } = await begins(withWays(codeStep(canary), "number"));
    const choosing = answeredRaw(engine.target, "step value", { attempt, step, way: "number" });
    for (const end = performance.now() + 20_000; bridge.last().answers.length === 0 && performance.now() < end; ) await Bun.sleep(20);
    bridge.last().offers(pinStep());
    expect({ next: (await choosing).includes('"kind":"input"'), given: bridge.last().answers }).toEqual({ next: true, given: [[0, "way number"]] });
  });

  test("are in no list of actions, no command and no schema", async () => {
    const { engine, home } = await engineAt("absent");
    const listed = Result.getOrThrow(await actionOver(engine.target, "schema", {})) as { readonly names: ReadonlyArray<string> };
    const named = await actionOver(engine.target, "schema", { action: "step value" });
    const connects = JSON.stringify(Result.getOrThrow(await actionOver(engine.target, "schema", { action: "account connect" })));
    const command = await cliChild(childEnvironment(home), ["step", "value"]);
    expect({ listed: listed.names.filter((name) => name.startsWith("step")), named: Result.isFailure(named), flag: connects.includes("stdin"), command: command.exitCode }).toEqual({ listed: [], named: true, flag: false, command: 2 });
  });
});
