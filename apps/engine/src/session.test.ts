import { afterEach, describe, expect, test } from "bun:test";
import { type Front, serveConnection } from "@ownmcp.dev/front/server";
import { Effect, Fiber } from "effect";
import { actingAs, Principal } from "./profiles.ts";
import { ahead, type Duplex, endMarker, openSession } from "./session.ts";
import { statusTool } from "./actions.ts";
import { makeToolbox } from "./tools.ts";

const encoder = new TextEncoder();
const frame = (message: object) => encoder.encode(`${JSON.stringify(message)}\n`);
const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
const opening = [frame({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta } })];
const grace = 600;
const status = (id: number) => frame({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "ownmcp_status_show", arguments: {}, _meta } });

const within = <A>(promise: Promise<A>, ms: number): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No result within ${ms} ms.`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const running: Fiber.Fiber<void>[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((fiber) => Effect.runPromise(Fiber.interrupt(fiber))));
});

const serve = async (duplex: Duplex) => {
  const { catalog, dispatcher } = await Effect.runPromise(makeToolbox({ tools: [statusTool] }));
  const front: Front = { identity: { name: "test", version: "1.0.0" }, catalog, dispatcher: { dispatch: (call) => Effect.provideService(dispatcher.dispatch(call), Principal, actingAs("default")) } };
  const fiber = Effect.runFork(serveConnection(front, openSession(duplex, grace).streams));
  running.push(fiber);
  return fiber;
};

const ids = (bytes: Uint8Array) =>
  new TextDecoder()
    .decode(bytes)
    .split("\n")
    .filter((line) => line !== "" && line !== String.fromCharCode(endMarker))
    .map((line): unknown => JSON.parse(line))
    .map((message) => (typeof message === "object" && message !== null && "id" in message ? message.id : undefined));

const peer = (input: readonly Uint8Array[], writeMs: number) => {
  const received: Uint8Array[] = [];
  const destroyed = Promise.withResolvers<void>();
  let closeInput: (() => void) | undefined;
  let gone = false;
  const duplex: Duplex = {
    readable: new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const chunk of input) controller.enqueue(chunk);
        closeInput = () => controller.close();
      },
    }),
    write: async (chunk) => {
      const copy = chunk.slice();
      if (copy.includes(endMarker)) closeInput?.();
      await Bun.sleep(writeMs);
      if (!gone) received.push(copy);
    },
    destroy: () => {
      gone = true;
      destroyed.resolve();
    },
  };
  return { duplex, destroyed: destroyed.promise, received: () => Buffer.concat(received) };
};

describe("an engine session", () => {
  test("holds a bounded number of bytes for a client that sends requests and never reads, and cuts it after the grace", async () => {
    const requests = [...opening, ...Array.from({ length: 9_000 }, (_, index) => status(index + 2))];
    let pulled = 0;
    let held = 0;
    let handed = 0;
    const destroyed = Promise.withResolvers<number>();
    let firstWrite = Infinity;
    await serve({
      readable: new ReadableStream<Uint8Array>({
        pull: (controller) => {
          const next = requests[pulled];
          pulled += 1;
          held += next?.length ?? 0;
          if (next === undefined) controller.close();
          else controller.enqueue(next);
        },
      }),
      write: (chunk) => {
        firstWrite = Math.min(firstWrite, performance.now());
        handed += chunk.length;
        return new Promise(() => undefined);
      },
      destroy: () => destroyed.resolve(performance.now() - firstWrite),
    });
    const cutAfter = await within(destroyed.promise, 5_000);
    expect({ cutAfterGrace: cutAfter >= grace - 50, pulledFew: held < ahead + 64 * 1024, handedFew: handed < 64 * 1024, hasMore: pulled < requests.length }).toEqual({ cutAfterGrace: true, hasMore: true, pulledFew: true, handedFew: true });
  });

  test.each([
    ["sees the end of its input", 200, false],
    ["sees the end only after it took some input", 200 + ahead / 1024, true],
  ])("%s behind input that nobody takes", async (_, kilobytes, asks) => {
    const input = Array.from({ length: kilobytes }, () => new Uint8Array(1024).fill(0x20));
    const session = openSession({ readable: new ReadableStream<Uint8Array>({ pull: (controller) => (input.length === 0 ? controller.close() : controller.enqueue(input.shift() ?? new Uint8Array())) }), write: async () => undefined, destroy: () => undefined }, grace);
    await Bun.sleep(50);
    const before = session.asks();
    let bytes = 0;
    for await (const chunk of session.streams.readable) bytes += chunk.length;
    expect({ before, after: session.asks(), bytes }).toEqual({ before: asks, after: false, bytes: kilobytes * 1024 });
  });

  test("delivers every response whose write completes late before it ends the session", async () => {
    const client = peer([...opening, status(2), status(3), Uint8Array.of(endMarker)], grace / 3);
    await serve(client.duplex);
    await within(client.destroyed, 5_000);
    expect({ ids: ids(client.received()), last: client.received().at(-1) }).toEqual({ ids: [1, 2, 3], last: endMarker });
  });

  test("ignores the bytes a client sends after its end marker", async () => {
    const client = peer([...opening, status(2), Uint8Array.of(endMarker, ...status(3))], 0);
    await serve(client.duplex);
    await within(client.destroyed, 5_000);
    expect(ids(client.received())).toEqual([1, 2]);
  });

  test("destroys the transport once when a write fails while the input stays open", async () => {
    let destroyed = 0;
    const session = openSession(
      {
        readable: new ReadableStream<Uint8Array>(),
        write: () => Promise.reject(new Error("The socket failed.")),
        destroy: () => {
          destroyed += 1;
        },
      },
      grace,
    );
    const outcome = await session.streams.writable.getWriter().write(Uint8Array.of(65)).then(
      () => "written",
      (error: unknown) => (error instanceof Error ? error.message : "failed"),
    );
    expect({ outcome, destroyed }).toEqual({ outcome: "The socket failed.", destroyed: 1 });
  });
});
