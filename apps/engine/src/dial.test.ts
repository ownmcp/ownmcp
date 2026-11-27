import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { Clock, Effect, Exit, Fiber } from "effect";
import { patient } from "./dial.ts";
import { socketIn } from "./endpoint.ts";
import { PipeBusy } from "./errors.ts";
import { connectSocket } from "./socket.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const within = <A>(promise: Promise<A>, ms = 5_000): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No result within ${ms} ms.`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

describe.skipIf(process.platform === "win32")("a dial of the engine socket", () => {
  test("closes its client socket when its fiber is interrupted before the connection completes", async () => {
    const root = await mkdtemp("/tmp/ownmcp-dial-");
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const directory = path.join(root, "data");
    fs.mkdirSync(directory, { mode: 0o700 });
    const endpoint = socketIn(directory);
    const earlier: Promise<string>[] = [];
    const marked = Promise.withResolvers<void>();
    const accepted: net.Socket[] = [];
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      accepted.push(socket);
      const ended = new Promise<string>((resolve) => socket.once("end", () => resolve("ended")));
      socket.once("data", () => marked.resolve());
      earlier.push(ended);
    });
    await new Promise<void>((resolve) => server.listen(endpoint.path, resolve));
    fs.chmodSync(endpoint.path, 0o600);
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => {
      for (const socket of accepted) socket.destroy();
    });

    const fiber = Effect.runFork(connectSocket(endpoint));
    const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
    const marker = net.connect(endpoint.path, () => marker.write("m"));
    cleanups.push(() => void marker.destroy());
    await within(marked.promise);
    const interrupted = earlier.slice(0, -1);
    expect({ interrupted: Exit.hasInterrupts(exit), ends: await within(Promise.all(interrupted)) }).toEqual({ interrupted: true, ends: interrupted.map(() => "ended") });
  });
});

const pausing = (pause: number, wallJump = 0) => {
  let monotonic = 0;
  let wall = 0;
  const millis = () => wall;
  const nanos = () => BigInt(wall) * 1_000_000n;
  const monotonicNanos = () => BigInt(monotonic) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: monotonicNanos,
    monotonicTimeNanos: Effect.sync(monotonicNanos),
    sleep: () =>
      Effect.sync(() => {
        wall += pause + (monotonic === 0 ? wallJump : 0);
        monotonic += pause;
      }),
  };
  return { clock, elapsed: () => monotonic };
};

const busyUnder = async ({ clock, elapsed }: ReturnType<typeof pausing>) => {
  const attempts: number[] = [];
  const busy = Effect.suspend(() => {
    attempts.push(elapsed());
    return Effect.fail(new PipeBusy({ endpoint: "pipe", reason: "CreateFileW failed with error 231" }));
  });
  const outcome = await patient(busy).pipe(
    Effect.flip,
    Effect.map((error) => error._tag),
    Effect.provideService(Clock.Clock, clock),
    Effect.runPromise,
  );
  return { outcome, count: attempts.length, last: attempts.at(-1) };
};

describe("a dial at a busy pipe", () => {
  test("starts no attempt after its 2 s when a pause of 20 ms ends 2.5 s late", async () => {
    expect(await busyUnder(pausing(2_500))).toEqual({ outcome: "EndpointUnavailable", count: 1, last: 0 });
  });

  test.each([-1_000, 5_000])("starts its last attempt 2 s after the first when the wall clock jumps by %d ms", async (wallJump) => {
    expect(await busyUnder(pausing(20, wallJump))).toEqual({ outcome: "EndpointUnavailable", count: 101, last: 2_000 });
  });
});
