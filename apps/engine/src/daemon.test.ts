import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fencePreface, newFenceToken, preface } from "@ownmcp.dev/protocol/interface";
import { Effect, Fiber, Layer, Option, Schema } from "effect";
import { layerNoMirror, layerNoPlatform } from "../test/admission-seams.ts";
import { installation, own } from "../test/own-installation.ts";
import { scratch } from "../test/harness.ts";
import { childEnvironment, childTarget, testEngine } from "../test/platform-engine.ts";
import { layerActions } from "./actions.ts";
import { UpToDate } from "./control-link.ts";
import { daemon } from "./daemon.ts";
import { type Endpoint, pipeOf, socketIn } from "./endpoint.ts";
import { type Duplex, endMarker, SessionTransport } from "./session.ts";
import { ShellControl, SupervisorChannel, supervisorChannelOver } from "./supervised.ts";
import { engineTool, makeToolbox } from "./tools.ts";
import { connect, Transport } from "./transport.ts";
import { currentUserSid } from "./windows/pipe.ts";

const slowCall = 300;
const grace = 450;
const pause = grace / 3;
const pacedGrace = 1_200;
const largeText = 2 * 1024 * 1024;

const slowTool = (started: () => void) =>
  engineTool(
    { name: "slow", description: "Answers after a pause.", input: Schema.Struct({}), output: Schema.Struct({ done: Schema.Boolean }), annotations: { readOnlyHint: true } },
    () => Effect.sync(started).pipe(Effect.andThen(Effect.sleep(slowCall)), Effect.as({ done: true })),
  );

const largeTool = engineTool(
  { name: "large", description: "Answers with the number of characters it is asked for.", input: Schema.Struct({ bytes: Schema.Number }), output: Schema.Struct({ text: Schema.String }), annotations: { readOnlyHint: true } },
  ({ bytes }) => Effect.succeed({ text: "x".repeat(bytes) }),
);

const storedTool = engineTool(
  { name: "stored", description: "Answers only a current connection.", input: Schema.Struct({}), output: Schema.Struct({ stored: Schema.Boolean }), annotations: { readOnlyHint: true } },
  () => Effect.as(Effect.flatten(UpToDate), { stored: true }),
);

const encoder = new TextEncoder();
const frame = (message: object) => encoder.encode(`${JSON.stringify(message)}\n`);
const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
const opening = [frame({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta } })];
const slowRequest = frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", arguments: {}, _meta } });
const largeRequest = (bytes = largeText) => frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "large", arguments: { bytes }, _meta } });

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

const connected = async (target: Endpoint, first = preface("mcp", undefined, installation)): Promise<Duplex> => {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; await Bun.sleep(20)) {
    const duplex = await Effect.runPromise(connect(target));
    if (duplex === "absent") continue;
    await duplex.write(first);
    return duplex;
  }
  throw new Error(`No engine answered on ${target.path}.`);
};

const running = async (sessionGrace = grace, at?: Endpoint) => {
  const target = at ?? (await testEndpoint());
  const called = Promise.withResolvers<void>();
  const fiber = Effect.runFork(daemon(makeToolbox({ tools: [slowTool(called.resolve), largeTool, storedTool] }), own, target).pipe(Effect.provide(Layer.mergeAll(Transport.layer, SessionTransport.native(sessionGrace), layerActions.pipe(Layer.provideMerge(layerNoPlatform)), layerNoMirror))));
  cleanups.push(() => Effect.runPromise(Fiber.interrupt(fiber)));
  return { target, fiber, called: called.promise };
};

const supervised = async () => {
  const target = await testEndpoint();
  const called = Promise.withResolvers<void>();
  const stdin = new TransformStream<Uint8Array, Uint8Array>();
  const toolbox = makeToolbox({ tools: [slowTool(called.resolve)] });
  const engine = Effect.scoped(
    Effect.gen(function* () {
      const { channel, shell } = yield* supervisorChannelOver({ input: () => stdin.readable, output: async () => undefined });
      yield* daemon(toolbox, own, target).pipe(Effect.provideService(SupervisorChannel, channel), Effect.provideService(ShellControl, shell));
    }),
  );
  const fiber = Effect.runFork(engine.pipe(Effect.provide(Layer.mergeAll(Transport.layer, SessionTransport.native(grace), layerActions.pipe(Layer.provideMerge(layerNoPlatform)), layerNoMirror))));
  cleanups.push(() => Effect.runPromise(Fiber.interrupt(fiber)));
  return { target, fiber, called: called.promise, endInput: () => stdin.writable.close() };
};

const read = async (duplex: Duplex) => {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of duplex.readable) {
    const marker = chunk.indexOf(endMarker);
    text += decoder.decode(marker === -1 ? chunk : chunk.subarray(0, marker), { stream: true });
    if (marker !== -1) return { ended: true, text };
  }
  return { ended: false, text };
};

const parsed = (text: string) =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));

const received = async (duplex: Duplex) => parsed((await read(duplex)).text);

const LargeAnswer = Schema.Struct({ id: Schema.Literal(2), result: Schema.Struct({ structuredContent: Schema.Struct({ text: Schema.String }) }) });

const largeAnswerLength = (text: string) => text.split("\n").flatMap((line) => Option.toArray(Schema.decodeUnknownOption(Schema.fromJsonString(LargeAnswer))(line)))[0]?.result.structuredContent.text.length;

const reader = `
import sys, time
path, first, step, pause, rounds, stall = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4]), int(sys.argv[5]), float(sys.argv[6])
request = sys.stdin.buffer.read()
if sys.platform == "win32":
    import ctypes, errno
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    still_busy = 121
    deadline = time.monotonic() + 5
    while True:
        try:
            pipe = open(path, "r+b", buffering=0)
            break
        except OSError as refused:
            if refused.errno != errno.EINVAL or (not kernel.WaitNamedPipeW(path, 100) and ctypes.get_last_error() != still_busy):
                raise
            if time.monotonic() > deadline:
                raise TimeoutError("every instance of the pipe stayed busy for 5 s") from refused
    send, receive = pipe.write, pipe.read
else:
    import socket
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    connection.connect(path)
    send, receive = connection.sendall, connection.recv
send(request)
received = bytearray()
done = False
round = 0
while not done:
    taken = 0
    wanted = first if round == 0 else step
    while taken < wanted:
        try:
            chunk = receive(wanted - taken)
        except OSError:
            chunk = b""
        if not chunk or 0 in chunk:
            received += chunk
            done = True
            break
        taken += len(chunk)
        received += chunk
    round += 1
    time.sleep(stall if round == rounds else pause)
sys.stdout.buffer.write(bytes(received))
`;

const python = process.platform === "win32" ? "python" : "python3";

beforeAll(async () => {
  expect(await Bun.spawn([python, "-c", ""]).exited).toBe(0);
}, 120_000);

const system = process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux";

const quantum = { darwin: 4 * 1024, linux: 160 * 1024, win32: 8 * 1024 }[system];

const buffered = { darwin: 8 * 1024, linux: 192 * 1024, win32: 64 * 1024 }[system];

const pacedText = buffered + Math.ceil(pacedGrace / pause) * quantum;

const readPaced = async (target: Endpoint, request: Uint8Array, stopAfter = 0) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-reader-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, "reader.py");
  await writeFile(script, reader);
  const child = Bun.spawn([python, script, target.path, String(buffered), String(quantum), String(pause / 1000), String(stopAfter), String((3 * grace) / 1000)], {
    stdin: new Blob([request]),
    stdout: "pipe",
    stderr: "inherit",
  });
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  const bytes = await new Response(child.stdout).bytes();
  const marker = bytes.indexOf(endMarker);
  return { ended: marker !== -1, text: new TextDecoder().decode(marker === -1 ? bytes : bytes.subarray(0, marker)) };
};

const endOfInput = Uint8Array.of(endMarker);

const storedRequest = frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "stored", arguments: {}, _meta } });

const given = expect.objectContaining({ id: 2, result: expect.objectContaining({ structuredContent: { stored: true } }) });

describe("a connection to the daemon", () => {
  test(`gives a whole response and the end marker to a client that takes ${quantum / 1024} KiB every ${pause} ms after the buffered bytes`, async () => {
    const { target } = await running(pacedGrace);
    await connected(target).then((probe) => probe.destroy());
    const { ended, text } = await within(readPaced(target, Buffer.concat([preface("mcp", undefined, installation), ...opening, largeRequest(pacedText), endOfInput])), 20_000);
    expect({ ended, length: largeAnswerLength(text) }).toEqual({ ended: true, length: pacedText });
   }, 20_000);

  test("cuts a client that stops taking the output in the middle of a response", async () => {
    const { target } = await running();
    await connected(target).then((probe) => probe.destroy());
    const { ended, text } = await within(readPaced(target, Buffer.concat([preface("mcp", undefined, installation), ...opening, largeRequest(pacedText), endOfInput]), 2), 20_000);
    expect({ ended, whole: largeAnswerLength(text) === pacedText }).toEqual({ ended: false, whole: false });
   }, 20_000);

  test("returns the result of a call that the client sent before it ended its input", async () => {
    const { target } = await running();
    const duplex = await connected(target);
    for (const chunk of [...opening, slowRequest, endOfInput]) await duplex.write(chunk);
    expect(await within(received(duplex))).toContainEqual(expect.objectContaining({ id: 2, result: expect.objectContaining({ structuredContent: { done: true } }) }));
  });

  test("returns the result of a call in flight when the daemon stops", async () => {
    const { target, fiber, called } = await running();
    const duplex = await connected(target);
    for (const chunk of [...opening, slowRequest]) await duplex.write(chunk);
    const messages = within(received(duplex));
    await within(called);
    process.emit("SIGTERM");
    expect(await messages).toContainEqual(expect.objectContaining({ id: 2, result: expect.objectContaining({ structuredContent: { done: true } }) }));
    expect(await within(Effect.runPromise(Fiber.await(fiber)))).toMatchObject({ _tag: "Success" });
  });

  test("returns the result of a call in flight when the supervisor input ends, before the daemon stops", async () => {
    const { target, fiber, called, endInput } = await supervised();
    const duplex = await connected(target);
    for (const chunk of [...opening, slowRequest]) await duplex.write(chunk);
    const seen: string[] = [];
    const messages = within(received(duplex)).then((answer) => {
      seen.push("reply");
      return answer;
    });
    const stopped = within(Effect.runPromise(Fiber.await(fiber))).then((exit) => {
      seen.push("stop");
      return exit;
    });
    await within(called);
    await endInput();
    expect(await messages).toContainEqual(expect.objectContaining({ id: 2, result: expect.objectContaining({ structuredContent: { done: true } }) }));
    expect(await stopped).toMatchObject({ _tag: "Success" });
    expect(seen).toEqual(["reply", "stop"]);
  });

  test(`gives every byte of a 2 MiB last response to a client that waits ${grace / 3} ms before it reads`, async () => {
    const { target } = await running();
    const duplex = await connected(target);
    for (const chunk of [...opening, largeRequest(), endOfInput]) await duplex.write(chunk);
    await Bun.sleep(grace / 3);
    const { ended, text } = await within(read(duplex));
    expect({ ended, length: largeAnswerLength(text) }).toEqual({ ended: true, length: largeText });
  });

  test.each([
    ["at the end of its session", [endOfInput]],
    ["while its session is open", []],
  ])("cuts a client that reads none of a 2 MiB response for three times the grace %s, and serves the next client", async (_, end) => {
    const { target } = await running();
    const duplex = await connected(target);
    for (const chunk of [...opening, largeRequest(), ...end]) await duplex.write(chunk);
    await Bun.sleep(3 * grace);
    const cut = await within(read(duplex));
    const next = await connected(target);
    for (const chunk of [...opening, endOfInput]) await next.write(chunk);
    expect({ ended: cut.ended, complete: cut.text.length > largeText, next: (await within(read(next))).ended }).toEqual({ ended: false, complete: false, next: true });
  });

  test("tells an assistant without a control link that its connection is out of date", async () => {
    const { target } = await running();
    const duplex = await connected(target);
    for (const chunk of [...opening, storedRequest, endOfInput]) await duplex.write(chunk);
    expect(JSON.stringify(await within(received(duplex)))).toContain("AssistantOutdated (assistant_outdated): This assistant's connection to OwnMCP is not up to date, so it gets no stored data.");
  });

  test("answers a call that arrives before the control link of its connection", async () => {
    const { target } = await running();
    const token = newFenceToken();
    const duplex = await connected(target, preface("mcp", undefined, installation, token));
    for (const chunk of [...opening, storedRequest]) await duplex.write(chunk);
    const reader = duplex.readable.getReader();
    const discovered = await within(reader.read());
    reader.releaseLock();
    const control = await connected(target, fencePreface(token));
    cleanups.push(async () => control.destroy());
    await duplex.write(endOfInput);
    expect({ discovered: discovered.done, messages: await within(received(duplex)) }).toEqual({ discovered: false, messages: expect.arrayContaining([given]) });
  });

  test("answers such a call through the stdio command of the same version", async () => {
    const home = scratch("paired-shim");
    const target = childTarget(home);
    await running(grace, target);
    await connected(target).then((probe) => probe.destroy());
    const shim = Bun.spawn([process.execPath, ...testEngine, "stdio", "--installation", installation], { env: childEnvironment(home), stdin: new Blob([...opening, storedRequest]), stdout: "pipe", stderr: "pipe" });
    cleanups.push(async () => {
      shim.kill("SIGKILL");
      await shim.exited;
    });
    const [text, error, exitCode] = await within(Promise.all([new Response(shim.stdout).text(), new Response(shim.stderr).text(), shim.exited]), 60_000);
    expect({ messages: parsed(text), error, exitCode }).toEqual({ messages: expect.arrayContaining([given]), error: "", exitCode: 0 });
  }, 60_000);
});
