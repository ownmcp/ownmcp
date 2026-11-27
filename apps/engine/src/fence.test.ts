import { describe, expect, test } from "bun:test";
import path from "node:path";
import { Schema } from "effect";
import { type Duplex, openSession, type Session } from "./session.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

const turns = async (until: () => boolean) => {
  for (let round = 0; round < 100 && !until(); round += 1) await turn();
};

const ended = () => new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });

const recorded = (write: () => Promise<void>, readable = new ReadableStream<Uint8Array>()) => {
  const calls: string[] = [];
  const duplex: Duplex = {
    readable,
    write: () => {
      calls.push("write");
      return write();
    },
    destroy: () => void calls.push("destroy"),
  };
  return { calls, duplex };
};

const outcome = (promise: Promise<void>) =>
  promise.then(
    () => "written",
    () => "failed",
  );

const stuck = () => new Promise<void>(() => undefined);

const Report = Schema.Struct({ written: Schema.Number, grown: Schema.Number });

describe("a session that stays open", () => {
  test("holds no promise per completed write", () => {
    const pieces = 4_096;
    const child = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../test/held-promises.ts"), String(pieces)], { timeout: 30_000, killSignal: "SIGKILL" });
    expect(child.exitCode).toBe(0);
    const seen = Schema.decodeUnknownSync(Report)(JSON.parse(child.stdout.toString()));
    expect(seen.written).toBe(pieces);
    expect(seen.grown).toBeLessThan(pieces / 8);
  });
});

describe("a session after its forced end", () => {
  test("fails a new write, and the transport sees no write after its destroy", async () => {
    const { calls, duplex } = recorded(() => Promise.resolve());
    const session = openSession(duplex, 60_000);
    session.forceEnd();
    session.forceEnd();
    const seen = await outcome(session.streams.writable.getWriter().write(Uint8Array.of(65)));
    expect({ seen, calls }).toEqual({ seen: "failed", calls: ["destroy"] });
  });

  test("fails a write whose transport write completes in the same turn as the forced end", async () => {
    const held = Promise.withResolvers<void>();
    const { calls, duplex } = recorded(() => held.promise);
    const session = openSession(duplex, 60_000);
    const writing = outcome(session.streams.writable.getWriter().write(Uint8Array.of(65)));
    await turns(() => calls.length > 0);
    held.resolve();
    session.forceEnd();
    expect({ seen: await writing, calls }).toEqual({ seen: "failed", calls: ["write", "destroy"] });
  });

  test("reports a write as written when its transport write completed one microtask before the forced end", async () => {
    const held = Promise.withResolvers<void>();
    const { calls, duplex } = recorded(() => held.promise);
    const session = openSession(duplex, 60_000);
    const writing = outcome(session.streams.writable.getWriter().write(Uint8Array.of(65)));
    await turns(() => calls.length > 0);
    held.resolve();
    await null;
    session.forceEnd();
    expect({ seen: await writing, calls }).toEqual({ seen: "written", calls: ["write", "destroy"] });
  });

  test("destroys the transport once, whichever end of the session follows", async () => {
    const later: readonly ((session: Session) => Promise<void>)[] = [
      (session) => session.streams.readable.cancel(),
      (session) => session.streams.writable.abort(),
      (session) => session.streams.writable.close(),
    ];
    const seen: string[][] = [];
    for (const end of later) {
      const { calls, duplex } = recorded(() => Promise.resolve());
      const session = openSession(duplex, 60_000);
      session.forceEnd();
      await end(session).catch(() => undefined);
      seen.push(calls);
    }
    expect(seen).toEqual([["destroy"], ["destroy"], ["destroy"]]);
  });
});

describe("a session whose transport is destroyed", () => {
  test("is destroyed once when the forced end follows a completed close", async () => {
    const { calls, duplex } = recorded(() => Promise.resolve(), ended());
    const session = openSession(duplex, 60_000);
    await session.streams.writable.close();
    session.forceEnd();
    expect(calls).toEqual(["write", "destroy"]);
  });

  test("fails a pending write when the reader cancels the input", async () => {
    const { calls, duplex } = recorded(stuck);
    const session = openSession(duplex, 60_000);
    let state = "pending";
    void outcome(session.streams.writable.getWriter().write(Uint8Array.of(65))).then((seen) => (state = seen));
    await turns(() => calls.length > 0);
    await session.streams.readable.cancel();
    await turns(() => state !== "pending");
    expect({ state, calls }).toEqual({ state: "failed", calls: ["write", "destroy"] });
  });
});
