import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { readPreface } from "@ownmcp.dev/protocol/interface";
import { Effect, Exit, Scope } from "effect";
import { scratch } from "../test/harness.ts";
import { installation } from "../test/own-installation.ts";
import { childEnvironment, childTarget, testEngine } from "../test/platform-engine.ts";
import { controlFrame, controlFrames, controlTags } from "./control-link.ts";
import { type Duplex, endMarker } from "./session.ts";
import { forwardOutput, readAhead } from "./shim.ts";
import { Transport } from "./transport.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const json = new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} })}\n`);

const forwarded = async (chunks: readonly Uint8Array[], ends: boolean) => {
  const written: Uint8Array[] = [];
  const readable = new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (ends) controller.close();
    },
  });
  const result = await forwardOutput(
    readable,
    async (bytes) => {
      written.push(bytes.slice());
    },
    1_000,
  );
  return { result, written: Buffer.concat(written) };
};

describe("the output of the stdio shim", () => {
  test("writes the JSON of one chunk that ends with the end marker and ends the session", async () => {
    expect(await forwarded([Uint8Array.of(...json, endMarker)], false)).toEqual({ result: "ended", written: Buffer.from(json) });
  });

  test("counts a stream that ends without the end marker as a lost engine, after it wrote what arrived", async () => {
    expect(await forwarded([json], true)).toEqual({ result: "lost", written: Buffer.from(json) });
  });
});

describe("the input of the stdio shim", () => {
  test("reaches the engine complete and in order, with what the assistant sent before, during and after the connection", async () => {
    const source = new TransformStream<Uint8Array, Uint8Array>();
    const assistant = source.writable.getWriter();
    const send = (text: string) => assistant.write(new TextEncoder().encode(text));
    const input = readAhead(source.readable);
    await send("first ");
    await send("second ");
    const arrived: Uint8Array[] = [];
    const forwarded = input.forward(async (chunk) => {
      await Bun.sleep(arrived.length === 0 ? 50 : 0);
      arrived.push(chunk);
    });
    await send("third ");
    await send("fourth");
    await assistant.close();
    await forwarded;
    expect(Buffer.concat(arrived).toString()).toBe("first second third fourth");
  });

  test("tells that the assistant closed it before any connection", async () => {
    const source = new TransformStream<Uint8Array, Uint8Array>();
    const input = readAhead(source.readable);
    const assistant = source.writable.getWriter();
    await assistant.write(json);
    const before = await Promise.race([input.ended.then(() => "ended"), Bun.sleep(20).then(() => "open")]);
    await assistant.close();
    expect({ before, after: await input.ended.then(() => "ended") }).toEqual({ before: "open", after: "ended" });
  });
});

const whileReady = (move: () => number) => {
  let total = 0;
  while (true) {
    try {
      total += move();
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EAGAIN") return total;
      throw error;
    }
  }
};

const drained = (descriptor: number) => {
  const buffer = new Uint8Array(1024 * 1024);
  return whileReady(() => fs.readSync(descriptor, buffer));
};

const capacityOf = (descriptor: number) => {
  const bytes = new Uint8Array(4096);
  const capacity = whileReady(() => fs.writeSync(descriptor, bytes));
  drained(descriptor);
  return capacity;
};

describe("the stdio command and its two links", () => {
  const linked = async <Output extends "pipe" | number>(stdout: Output, preload: readonly string[] = [], onControl: (duplex: Duplex) => void = () => undefined) => {
    const home = scratch("two-links");
    const scope = Scope.makeUnsafe();
    const [data, control] = [Promise.withResolvers<{ readonly fence: string | undefined; readonly duplex: Duplex }>(), Promise.withResolvers<{ readonly fence: string | undefined; readonly duplex: Duplex }>()];
    const accept = (duplex: Duplex) =>
      void Effect.runPromise(readPreface(duplex.readable)).then((routed) => {
        if (routed.route === "companion") throw new Error("The command opened the link of a browser extension.");
        const { route, fence, readable } = routed;
        if (route === "fence") onControl(duplex);
        (route === "fence" ? control : data).resolve({ fence, duplex: { ...duplex, readable } });
      }, data.reject);
    await Effect.runPromise(Transport.use((transport) => transport.listen(childTarget(home), accept, data.reject)).pipe(Effect.provide(Transport.layer), Scope.provide(scope)));
    cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
    const shim = Bun.spawn([process.execPath, ...preload, ...testEngine, "stdio", "--installation", installation], { env: childEnvironment(home), stdin: "pipe", stdout, stderr: "pipe" });
    cleanups.push(async () => {
      shim.kill("SIGKILL");
      await shim.exited;
    });
    return { shim, data: await data.promise, control: await control.promise };
  };

  test("names one token on both links, writes what arrives and ends as before at the end marker", async () => {
    const { shim, data, control } = await linked("pipe");
    await data.duplex.write(Uint8Array.of(...json, endMarker));
    const [stdout, exitCode] = await Promise.all([new Response(shim.stdout).text(), shim.exited]);
    expect({ token: data.fence, stdout, exitCode }).toEqual({ token: expect.stringMatching(/^[0-9a-f]{32}$/u), stdout: new TextDecoder().decode(json), exitCode: 0 });
    expect(control.fence).toBe(data.fence);
  }, 60_000);

  test.each([
    [
      "a stop",
      async (control: Duplex, data: Duplex) => {
        await control.write(controlFrame(controlTags.stop)).catch(() => undefined);
        await Array.fromAsync(controlFrames(control.readable)).catch(() => undefined);
        await data.write(Uint8Array.of(endMarker)).catch(() => undefined);
      },
      "OutputUnread",
    ],
    [
      "the end of its paired control link",
      async (control: Duplex) => {
        await control.write(controlFrame(controlTags.paired));
        control.destroy();
      },
      "EndpointUnavailable",
    ],
  ] as const)("ends with an error on %s while its data link and its input are open", async (_, cut, error) => {
    const { shim, control, data } = await linked("pipe");
    await cut(control.duplex, data.duplex);
    const [stderr, exitCode] = await Promise.all([new Response(shim.stderr).text(), shim.exited]);
    expect({ error: stderr.includes(error), failed: exitCode !== 0, stderr }).toEqual({ error: true, failed: true, stderr });
  }, 60_000);

  test("serves its session to the end with an engine that refuses the control link", async () => {
    const { shim, data } = await linked("pipe", [], (control) => control.destroy());
    const requests = data.duplex.readable.getReader();
    const answers = shim.stdout.getReader();
    const rounds = 50;
    let answered = 0;
    for (; answered < rounds; answered += 1) {
      shim.stdin.write(json);
      await shim.stdin.flush();
      const request = await requests.read();
      if (request.done) break;
      await data.duplex.write(request.value);
      if ((await answers.read()).done) break;
    }
    await data.duplex.write(Uint8Array.of(endMarker)).catch(() => undefined);
    expect({ answered, exitCode: await shim.exited }).toEqual({ answered: rounds, exitCode: 0 });
  }, 60_000);

  test.skipIf(process.platform === "win32")("hands nothing over after its control link has closed on a stop, although its end takes a while", async () => {
    const output = path.join(scratch("stopped-output"), "output");
    expect(Bun.spawnSync(["mkfifo", output]).exitCode).toBe(0);
    const unread = fs.openSync(output, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    cleanups.push(async () => fs.closeSync(unread));
    const capacity = capacityOf(unread);
    const { shim, data, control } = await linked(unread, ["--preload", path.join(import.meta.dir, "..", "test", "slow-exit.ts")]);
    void data.duplex.write(new Uint8Array(200 * 1024).fill(0x6e)).catch(() => undefined);
    let handed = 0;
    let stopped = false;
    for await (const { tag, byte } of controlFrames(control.duplex.readable)) {
      if (tag === controlTags.handed) handed = byte;
      if (handed < capacity || stopped) continue;
      stopped = true;
      await control.duplex.write(controlFrame(controlTags.stop));
    }
    const before = drained(unread);
    await shim.exited;
    expect({ handed, before, after: drained(unread) }).toEqual({ handed: capacity, before: capacity, after: 0 });
  }, 60_000);
});
