import { describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { signIn, startSite } from "./harness.ts";
import { openEvents, openFrames } from "./live-client.ts";
import { botTokens, type FixtureSite, make } from "./site.ts";

type Live = FixtureSite["Service"]["live"];

const stopped = (stop: Promise<void>) => Promise.race([stop.then(() => "stopped"), Bun.sleep(20_000).then(() => "still waiting")]);

const openAll = async (origin: string, account: "a" | "b" = "a") => {
  const { cookie } = await signIn(origin, account);
  const stream = await openEvents(origin, "/api/events", { cookie });
  const socket = await openFrames(origin, "/api/socket", { cookie });
  const gateway = await openFrames(origin, "/gateway");
  gateway.send(1, JSON.stringify({ op: 2, d: { token: botTokens[account], intents: 0, properties: {} } }));
  await gateway.count(2);
  return { stream, socket, gateway };
};

describe("fixture site live connections", () => {
  test("ends an open stream, socket and gateway when the site stops, and serves new ones after its start", async () => {
    const { site, run, close } = await startSite();
    const { stream, socket, gateway } = await openAll(site.transportOrigin);
    try {
      expect((await run(site.live.connections)).map((connection) => connection.open)).toEqual([true, true, true]);
      expect(await stopped(run(site.stop))).toBe("stopped");
      expect((await stream.ended).finished).toBe(false);
      expect(await socket.ended).toEqual([]);
      expect(await gateway.ended).toHaveLength(2);
      expect((await run(site.live.connections)).map((connection) => connection.open)).toEqual([false, false, false]);

      await run(site.start);
      const again = await openAll(site.transportOrigin);
      await run(site.live.append("a"));
      await again.stream.holds("id: 1\n");
      expect(await again.socket.count(1)).toHaveLength(1);
    } finally {
      for (const client of [stream, socket, gateway]) client.close();
      await close();
    }
  });

  test("stops while a client keeps its own side of a cut connection open", async () => {
    const { site, run, close } = await startSite();
    const { cookie } = await signIn(site.transportOrigin, "a");
    await run(site.live.append("a"));
    await run(site.live.drop("a", [{ event: 1 }, { event: 1 }]));
    const upgrade = "connection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
    const halves = await Promise.all(
      [["/api/events", ""], ["/api/socket", upgrade]].map(([path, headers]) => {
        const half = connect({ port: Number(new URL(site.transportOrigin).port), host: "127.0.0.1", allowHalfOpen: true });
        half.on("error", () => {});
        half.write(`GET ${path}?after=0 HTTP/1.1\r\nhost: site\r\ncookie: ${cookie}\r\n${headers}\r\n`);
        half.resume();
        return new Promise<typeof half>((resolve) => half.once("end", () => resolve(half)));
      }),
    );
    expect(await stopped(run(site.stop))).toBe("stopped");
    for (const half of halves) half.destroy();
    await close();
  });

  test("stops at once while a client holds a connection open that asked for nothing", async () => {
    const { site, run, close } = await startSite();
    const spares = await Promise.all(
      [site.origin, site.secondOrigin, site.transportOrigin].map((origin) => {
        const spare = connect({ port: Number(new URL(origin).port), host: "127.0.0.1" });
        spare.on("error", () => {});
        return new Promise<typeof spare>((resolve) => spare.once("connect", () => resolve(spare)));
      }),
    );
    await Bun.sleep(2_500);
    const begun = performance.now();
    await run(site.stop);
    await close();
    expect(performance.now() - begun).toBeLessThan(4_000);
    for (const spare of spares) spare.destroy();
  });

  test.each<[string, (live: Live) => Effect.Effect<void>, Readonly<Record<"a" | "b", readonly number[]>>]>([
    ["a heartbeat", (live) => live.heartbeat("a"), { a: [1, 1, 4], b: [0, 0, 3] }],
    ["raw bytes", (live) => live.sendRaw("a", Buffer.from(": raw\n\n")), { a: [1, 0, 3], b: [0, 0, 3] }],
    ["a withheld acknowledgement", (live) => live.withholdAcknowledgements("a", 1), { a: [0, 0, 2], b: [0, 0, 3] }],
  ])("keeps %s to the account that the test names", async (_, direct, expected) => {
    const { site, run, close } = await startSite();
    const { a, b } = { a: await openAll(site.transportOrigin), b: await openAll(site.transportOrigin, "b") };
    try {
      await run(direct(site.live));
      for (const [before, { gateway }] of [b, a].entries()) {
        gateway.send(1, JSON.stringify({ op: 1, d: 1 }));
        await run(site.live.until((connections) => connections.filter(({ received }) => received.length === 2).length === before + 1));
      }
      const seen = await run(site.live.connections);
      const sent = (account: "a" | "b") => seen.flatMap((connection) => (connection.account === account ? [connection.sent.length] : []));
      expect({ a: sent("a"), b: sent("b") }).toEqual({ a: [...expected.a], b: [...expected.b] });
    } finally {
      for (const client of [...Object.values(a), ...Object.values(b)]) client.close();
      await close();
    }
  });

  test("cuts at a place of the account that the test names", async () => {
    const { site, run, close } = await startSite();
    try {
      await run(site.live.drop("a", [{ event: 1 }]));
      for (const account of ["b", "a"] as const) {
        const { cookie } = await signIn(site.transportOrigin, account);
        await openEvents(site.transportOrigin, "/api/events", { cookie });
        await run(site.live.append(account));
      }
      expect((await run(site.live.connections)).map(({ account, open }) => ({ account, open }))).toEqual([{ account: "b", open: true }, { account: "a", open: false }]);
    } finally {
      await close();
    }
  });

  test("changes the sessions, the replay and the numbers of the account that the test names alone", async () => {
    const { site, run, close } = await startSite();
    try {
      for (let made = 0; made < 3; made += 1) await run(site.live.append("b"));
      await run(site.live.nameResumeAddress("a", "wss://gateway.invalid"));
      const { gateway } = await openAll(site.transportOrigin, "b");
      for (const direct of [site.live.askToReconnect("a"), site.live.endSession("a", false), site.live.keepLatest("a", 1, "answered"), site.live.redirectNext("a"), site.live.skipNumber("a")]) await run(direct);
      expect((await run(site.live.append("b"))).number).toBe(4);
      const payloads = (await gateway.count(3)).map(({ payload }) => JSON.parse(payload.toString("utf8")));
      expect(payloads.map(({ op, s }) => ({ op, s }))).toEqual([{ op: 10, s: null }, { op: 0, s: 1 }, { op: 0, s: 2 }]);
      expect(payloads[1].d.resume_gateway_url).toBe(`${site.transportOrigin.replace("http", "ws")}/gateway`);

      const { cookie } = await signIn(site.transportOrigin, "b");
      const replay = await openEvents(site.transportOrigin, "/api/events?after=0", { cookie });
      expect(replay.status).toBe(200);
      await replay.holds("id: 4\n");
      expect([...replay.text().matchAll(/^id: (\d+)$/gmu)].map(([, number]) => Number(number))).toEqual([1, 2, 3, 4]);
    } finally {
      await close();
    }
  });

  test("forgets a connection that the client closes, and sends nothing more to it", async () => {
    const { site, run, close } = await startSite();
    try {
      const clients = await openAll(site.transportOrigin);
      for (const client of Object.values(clients)) client.close();
      const before = await run(site.live.until((connections) => connections.length === 3 && connections.every((connection) => !connection.open)));
      await run(site.live.append("a"));
      await run(site.live.heartbeat("a"));
      expect((await run(site.live.connections)).map(({ sent }) => sent.length)).toEqual(before.map(({ sent }) => sent.length));
    } finally {
      await close();
    }
  });

  test("sends a heartbeat when its interval passes on the clock, until the test ends the interval", async () => {
    const heartbeats = await Effect.runPromise(
      Effect.gen(function* () {
        const site = yield* make();
        const { stream, socket, gateway } = yield* Effect.promise(() => openAll(site.transportOrigin));
        yield* Effect.promise(() => openAll(site.transportOrigin, "b"));
        const sent = Effect.map(site.live.connections, (connections) => connections.map((connection) => connection.sent.length));
        yield* site.live.heartbeatEvery("a", 10_000);
        yield* TestClock.adjust(9_999);
        const early = yield* sent;
        yield* TestClock.adjust(1);
        const due = yield* sent;
        yield* TestClock.adjust(20_000);
        const later = yield* sent;
        yield* site.live.heartbeatEvery("a", undefined);
        yield* TestClock.adjust(60_000);
        const ended = yield* sent;
        const [, message] = yield* Effect.promise(() => Promise.all([stream.holds(": heartbeat\n\n"), socket.count(1), gateway.count(3)]));
        return { early, due, later, ended, message: message[0]?.payload.toString("utf8") };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
    expect(heartbeats).toEqual({ early: [0, 0, 2, 0, 0, 2], due: [1, 1, 3, 0, 0, 2], later: [3, 3, 5, 0, 0, 2], ended: [3, 3, 5, 0, 0, 2], message: '{"heartbeat":true}' });
  });
});
