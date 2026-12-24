import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { Effect } from "effect";
import { socketIn } from "./endpoint.ts";
import { type Duplex, openSession, writeGrace } from "./session.ts";
import { type Listener, listenSocket } from "./socket.ts";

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

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe.skipIf(process.platform === "win32")("a session on the engine socket", () => {
  test("ends a pending write at once when the peer closes", async () => {
    const root = await mkdtemp("/tmp/ownmcp-peer-");
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const directory = path.join(root, "data");
    fs.mkdirSync(directory, { mode: 0o700 });
    const endpoint = socketIn(directory);
    const admitted = Promise.withResolvers<Duplex>();
    const listener: Listener = await Effect.runPromise(listenSocket(endpoint, admitted.resolve, () => undefined));
    cleanups.push(() => listener.close());
    const client = net.connect(endpoint.path);
    cleanups.push(() => void client.destroy());
    client.pause();
    const transport = await within(admitted.promise);
    let pending = 0;
    let destroyed = 0;
    const counted: Duplex = {
      readable: transport.readable,
      write: (chunk) => {
        pending += 1;
        return transport.write(chunk).finally(() => {
          pending -= 1;
        });
      },
      destroy: () => {
        destroyed += 1;
        transport.destroy();
      },
    };
    const session = openSession(counted, writeGrace);
    const writer = session.streams.writable.getWriter();
    const writing = writer.write(new Uint8Array(64 * 1024 * 1024)).then(
      () => "written",
      () => "failed",
    );
    let still = 0;
    for (let round = 0; still < 200 && round < 200_000; round += 1, await turn()) still = pending === 1 ? still + 1 : 0;
    const held = still === 200;
    client.destroy();
    const outcome = await within(writing).catch(() => "pending");
    expect({ held, outcome, destroyed: destroyed > 0 }).toEqual({ held: true, outcome: "failed", destroyed: true });
  }, 30_000);
});
