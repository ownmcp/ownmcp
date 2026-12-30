import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { preface } from "@ownmcp.dev/protocol/interface";
import { Clock, Effect, Exit, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { layerNoMirror, layerNoPlatform } from "../test/admission-seams.ts";
import { installation, own } from "../test/own-installation.ts";
import { layerActions } from "./actions.ts";
import { daemon } from "./daemon.ts";
import { type Endpoint, pipeOf, socketIn } from "./endpoint.ts";
import { type Duplex, SessionTransport } from "./session.ts";
import { engineTool, makeToolbox } from "./tools.ts";
import { connect, Transport } from "./transport.ts";
import { currentUserSid } from "./windows/pipe.ts";

const encoder = new TextEncoder();
const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
const frame = (message: object) => encoder.encode(`${JSON.stringify(message)}\n`);
const discover = frame({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta } });
const slowRequest = frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", arguments: {}, _meta } });
const largeRequest = frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "large", arguments: {}, _meta } });

const within = <A>(promise: Promise<A>, ms = 5_000): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No result within ${ms} ms.`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const testEndpoint = async (): Promise<Endpoint> => {
  if (process.platform === "win32") return pipeOf(`ownmcp-test-${crypto.randomUUID()}`, currentUserSid());
  const directory = await mkdtemp("/tmp/ownmcp-test-");
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return socketIn(directory);
};

const slowTool = (called: () => void, answered: Promise<void>) =>
  engineTool(
    { name: "slow", description: "Answers when the test lets it.", input: Schema.Struct({}), output: Schema.Struct({ done: Schema.Boolean }), annotations: { readOnlyHint: true } },
    () => Effect.sync(called).pipe(Effect.andThen(Effect.promise(() => answered)), Effect.as({ done: true })),
  );

const largeTool = engineTool(
  { name: "large", description: "Answers with 64 KiB of text.", input: Schema.Struct({}), output: Schema.Struct({ text: Schema.String }), annotations: { readOnlyHint: true } },
  () => Effect.succeed({ text: "x".repeat(64 * 1024) }),
);

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("a daemon that gets a stop signal", () => {
  test("refuses a connection that arrives after its listener closed, while it drains an admitted session", async () => {
    const target = await testEndpoint();
    const called = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const toolbox = makeToolbox({ tools: [slowTool(called.resolve, answer.promise)] });
    const fiber = Effect.runFork(daemon(toolbox, own, target).pipe(Effect.provide(Layer.mergeAll(Transport.layer, SessionTransport.native(60_000), layerActions.pipe(Layer.provideMerge(layerNoPlatform)), layerNoMirror))));
    cleanups.push(() => Effect.runPromise(Fiber.interrupt(fiber)));
    let admitted: Duplex | undefined;
    for (const deadline = Date.now() + 5_000; admitted === undefined && Date.now() < deadline; await turn()) {
      const attempt = await Effect.runPromise(connect(target));
      if (attempt !== "absent") admitted = attempt;
    }
    if (admitted === undefined) throw new Error(`No daemon answered on ${target.path}.`);
    for (const chunk of [preface("mcp", undefined, installation), discover, slowRequest]) await admitted.write(chunk);
    await within(called.promise);
    process.emit("SIGTERM");
    const late = await Effect.runPromiseExit(connect(target));
    answer.resolve();
    const exit = await within(Effect.runPromise(Fiber.await(fiber)));
    admitted.destroy();
    expect({ late: Exit.isSuccess(late) ? (late.value === "absent" ? "absent" : "connected") : "refused", stopped: exit._tag }).toEqual({
      late: process.platform === "win32" ? "refused" : "absent",
      stopped: "Success",
    });
  });

  test("breaks the transport of a session whose write is held 5 s after the signal, before the held write is released, and writes no byte after it", async () => {
    const accepted = Promise.withResolvers<(duplex: Duplex) => void>();
    const closed = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const transport = Layer.succeed(Transport)({
      attempt: () => Effect.die(new Error("The daemon dials nothing.")),
      listen: (_, accept) => Effect.asVoid(Effect.acquireRelease(Effect.sync(() => accepted.resolve(accept)), () => Effect.sync(closed.resolve))),
    });
    let released = false;
    let writes = 0;
    let writesAfterDestroy = 0;
    let destroyed: { readonly at: number; readonly released: boolean } | undefined;
    const outcome = await Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const duplex: Duplex = {
        readable: new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(Buffer.concat([preface("mcp", undefined, installation), discover, largeRequest])) }),
        write: () => {
          writes += 1;
          if (destroyed !== undefined) writesAfterDestroy += 1;
          if (writes !== 3) return Promise.resolve();
          writing.resolve();
          return release.promise;
        },
        destroy: () => {
          destroyed ??= { at: clock.currentTimeMillisUnsafe(), released };
        },
      };
      const fiber = yield* Effect.forkChild(
        daemon(makeToolbox({ tools: [largeTool] }), own, socketIn("/nonexistent/ownmcp-shutdown-test")).pipe(Effect.provide(Layer.mergeAll(transport, SessionTransport.native(60_000), layerActions.pipe(Layer.provideMerge(layerNoPlatform)), layerNoMirror))),
      );
      const accept = yield* Effect.promise(() => within(accepted.promise));
      accept(duplex);
      yield* Effect.promise(() => within(writing.promise));
      const signalled = clock.currentTimeMillisUnsafe();
      process.emit("SIGTERM");
      yield* Effect.promise(() => within(closed.promise));
      for (let step = 0; step < 70 && destroyed === undefined; step += 1) {
        yield* Effect.promise(turn);
        yield* TestClock.adjust("100 millis");
      }
      released = true;
      release.resolve();
      const exit = yield* Fiber.await(fiber);
      for (let settle = 0; settle < 10; settle += 1) yield* Effect.promise(turn);
      return { destroyed: destroyed === undefined ? undefined : { after: destroyed.at - signalled, released: destroyed.released }, writesAfterDestroy, stopped: exit._tag };
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(outcome).toEqual({ destroyed: { after: 5_000, released: false }, writesAfterDestroy: 0, stopped: "Success" });
  });
});
