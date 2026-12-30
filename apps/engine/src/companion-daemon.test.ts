import { afterEach, describe, expect, test } from "bun:test";
import { cut, decode, frame, maxFrameBytes, newGeneration, protocolVersion, type ToDesktop, type ToExtension } from "@ownmcp.dev/protocol/companion";
import { companionPreface, preface } from "@ownmcp.dev/protocol/interface";
import { Effect, Fiber, Layer, Result, Schema } from "effect";
import { layerNoMirror, layerNoPlatform } from "../test/admission-seams.ts";
import { scratch } from "../test/harness.ts";
import { installation, own } from "../test/own-installation.ts";
import { callAction, childTarget, enrolled, enrolmentOf, platformAt, runDaemon, scriptedLease, sourceWith } from "../test/platform-engine.ts";
import { layerActions } from "./actions.ts";
import { Companions, layerCompanions } from "./companion.ts";
import { daemon } from "./daemon.ts";
import type { Endpoint } from "./endpoint.ts";
import { type Duplex, endMarker, SessionTransport } from "./session.ts";
import { engineTool, makeToolbox } from "./tools.ts";
import { connect, Transport } from "./transport.ts";

const origin = `chrome-extension://${"abcdefghijklmnop".repeat(2)}/`;

const encoder = new TextEncoder();

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const within = <A>(promise: Promise<A>, ms = 6_000): Promise<A> => Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`No result within ${ms} ms.`)))]);

const askTool = (asked: () => void) =>
  engineTool({ name: "ask", description: "Asks the page.", input: Schema.Struct({}), output: Schema.Struct({ kind: Schema.String }), annotations: { readOnlyHint: true } }, () =>
    Effect.gen(function* () {
      const [port] = yield* (yield* Companions).ports;
      if (port === undefined) return { kind: "no port" };
      const answer = yield* Effect.forkChild(port.request({ origin: "https://example.org", method: "GET", url: "https://example.org/1", headers: {}, cookieHeaders: {}, ceiling: 1, timeLimit: 1, send: true }), { startImmediately: true });
      asked();
      return { kind: (yield* Effect.orDie(Fiber.join(answer))).kind };
    }),
  );

const connected = async (target: Endpoint, line: Uint8Array): Promise<Duplex> => {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; await Bun.sleep(20)) {
    const duplex = await Effect.runPromise(connect(target));
    if (duplex === "absent") continue;
    await duplex.write(line);
    return duplex;
  }
  throw new Error(`No engine answered on ${target.path}.`);
};

const running = async (named: string | undefined = origin) => {
  const target = childTarget(scratch("companion"));
  const asked = Promise.withResolvers<void>();
  const platform = Layer.mergeAll(Transport.layer, SessionTransport.native(450), layerActions.pipe(Layer.provideMerge(layerNoPlatform)), layerNoMirror, layerCompanions(named));
  const fiber = Effect.runFork(daemon(makeToolbox({ tools: [askTool(asked.resolve)] }), own, target).pipe(Effect.provide(platform)));
  cleanups.push(() => Effect.runPromise(Fiber.interrupt(fiber)));
  await connected(target, preface("rpc")).then((probe) => probe.destroy());
  const stop = async () => {
    const before = performance.now();
    process.emit("SIGTERM");
    await within(Effect.runPromise(Fiber.await(fiber)), 9_000);
    return performance.now() - before;
  };
  return { target, asked: asked.promise, stop };
};

type Unaddressed<M> = M extends ToDesktop ? Omit<M, "version" | "direction" | "generation"> : never;

const extensionOn = async (target: Endpoint) => {
  const generation = newGeneration();
  const duplex = await connected(target, companionPreface(origin));
  const reader = duplex.readable.getReader();
  let held = Buffer.alloc(0);
  return {
    generation,
    send: async (message: Unaddressed<ToDesktop>) => {
      for (const envelope of Result.getOrThrow(cut({ version: protocolVersion, direction: "toDesktop", generation, ...message }, maxFrameBytes.toDesktop, 1))) await duplex.write(frame(envelope));
    },
    next: async (): Promise<ToExtension | undefined> => {
      for (;;) {
        const size = held.length < 4 ? undefined : held.readUInt32LE(0) + 4;
        if (size !== undefined && held.length >= size) {
          const message = Result.getOrThrow(decode("extension", held.subarray(4, size)));
          held = held.subarray(size);
          return message;
        }
        const read = await within(reader.read());
        if (read.done) return undefined;
        held = Buffer.concat([held, read.value]);
      }
    },
  };
};

const joined = async (target: Endpoint) => {
  const extension = await extensionOn(target);
  await extension.send({ tag: "status", kind: "note", serves: ["status", "request"] });
  expect(await extension.next()).toMatchObject({ tag: "status", engine: "ready" });
  return extension;
};

const everythingFrom = async (duplex: Duplex, ends: number) => {
  const chunks: Uint8Array[] = [];
  const reader = duplex.readable.getReader();
  const read = (async () => {
    for (;;) {
      const next = await reader.read();
      if (next.done) return "closed";
      chunks.push(next.value);
    }
  })();
  const end = await Promise.race([read, Bun.sleep(ends).then(() => "open")]);
  duplex.destroy();
  return { end, text: Buffer.concat(chunks).toString() };
};

describe("an extension at the daemon", () => {
  test("reaches no action, while the same bytes on the action route get their answer", async () => {
    const { target } = await running();
    const asked = encoder.encode(`${JSON.stringify({ _tag: "Request", id: "1", tag: "status show", payload: {}, headers: [] })}\n`);
    const [action, extension] = await Promise.all([connected(target, preface("rpc")), connected(target, companionPreface(origin))]);
    await Promise.all([action.write(asked), extension.write(asked)]);
    const [answered, refused] = await Promise.all([everythingFrom(action, 1_000), everythingFrom(extension, 1_000)]);
    expect({ answered: answered.text.includes("\"_tag\":\"Success\""), refused }).toEqual({ answered: true, refused: { end: "closed", text: "" } });
  });

  test("hears two states and two refusals from an engine with an account and changed settings, and nothing else", async () => {
    const root = scratch("companion");
    const target = childTarget(root);
    const { lease } = scriptedLease(() => Effect.never);
    const engine = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), lease), undefined, undefined, undefined, undefined, undefined, undefined, origin);
    cleanups.push(() => engine.stop().catch(() => engine.exit));
    await within(engine.announced);
    await callAction(target, "client group", { id: "default", desktopControl: true });
    const extension = await extensionOn(target);
    await extension.send({ tag: "status", kind: "note", serves: ["status", "request"] });
    await extension.send({ tag: "grantOrigin", kind: "note", origin: "https://example.org", granted: true });
    await extension.send({ tag: "recordStart", kind: "call", id: 1, recording: "r", origin: "https://example.org" });
    await extension.send({ tag: "recordStop", kind: "call", id: 2, recording: "r" });
    const heard = [await extension.next(), await extension.next(), await extension.next()];
    const stopped = engine.stop();
    for (let last = await extension.next(); last !== undefined; last = await extension.next()) heard.push(last);
    expect(await stopped).toMatchObject({ _tag: "Success" });
    const head = { version: protocolVersion, direction: "toExtension", generation: extension.generation } as const;
    const serves = ["status", "request", "grantOrigin", "recordStart", "recordFrame", "recordStop"];
    expect(heard).toEqual([
      { ...head, tag: "status", kind: "note", serves, engine: "ready" },
      { ...head, tag: "recordStart", kind: "answer", id: 1, outcome: { kind: "refused", reason: "unavailable" } },
      { ...head, tag: "recordStop", kind: "answer", id: 2, outcome: { kind: "lost", reason: "unavailable" } },
      { ...head, tag: "status", kind: "note", serves, engine: "unavailable" },
    ]);
  }, 20_000);

  test("is closed without a byte while the build names no extension", async () => {
    const root = scratch("companion");
    const target = childTarget(root);
    const engine = runDaemon(platformAt(root).place, target);
    cleanups.push(() => engine.stop().catch(() => engine.exit));
    await within(engine.announced);
    expect(await everythingFrom(await connected(target, companionPreface(origin)), 3_000)).toEqual({ end: "closed", text: "" });
  }, 20_000);

  test("answers a call that was waiting when the engine stopped, and hears of the stop after that", async () => {
    const { target, asked, stop } = await running();
    const extension = await joined(target);
    const assistant = await connected(target, preface("mcp", undefined, installation));
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
    for (const message of [{ id: 1, method: "server/discover", params: { _meta } }, { id: 2, method: "tools/call", params: { name: "ask", arguments: {}, _meta } }]) await assistant.write(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`));
    const answers = (async () => {
      const texts: Uint8Array[] = [];
      for await (const chunk of assistant.readable) {
        texts.push(chunk);
        if (chunk.includes(endMarker)) break;
      }
      return Buffer.concat(texts).toString();
    })();
    await within(asked);
    const request = await extension.next();
    if (request?.tag !== "request") throw new Error(`The extension heard ${request?.tag} before the request.`);
    const stopped = stop();
    await Bun.sleep(400);
    await extension.send({ tag: "request", kind: "answer", id: request.id, outcome: { kind: "originDenied" } });
    expect(await extension.next()).toMatchObject({ tag: "status", engine: "unavailable" });
    expect(await extension.next()).toBeUndefined();
    expect(await within(answers)).toContain("\"structuredContent\":{\"kind\":\"originDenied\"}");
    await stopped;
  });

  test("holds no stop while it is idle", async () => {
    const without = await running();
    const alone = await without.stop();
    const idle = await running();
    await joined(idle.target);
    const beside = await idle.stop();
    expect(beside - alone).toBeLessThan(1_000);
  });
});
