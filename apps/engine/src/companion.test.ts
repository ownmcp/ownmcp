import { describe, expect, test } from "bun:test";
import { type Body, cut, decode, type Envelope, frame, isPart, maxBodyBytes, maxFrameBytes, maxMessageBytes, newGeneration, openReceiver, protocolVersion, type RequestOutcome, type ToDesktop, type ToExtension } from "@ownmcp.dev/protocol/companion";
import { Context, Duration, Effect, Exit, Fiber, Layer, Result, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { type CompanionPort, Companions, layerCompanions, RecordingSink, type RequestCall } from "./companion.ts";
import type { Duplex } from "./session.ts";

const origin = `chrome-extension://${"abcdefghijklmnop".repeat(2)}/`;

const servedTags = ["status", "request", "grantOrigin", "recordStart", "recordFrame", "recordStop"];

const encoder = new TextEncoder();

type Unaddressed<M> = M extends ToDesktop ? Omit<M, "version" | "direction" | "generation"> : never;

type Extension = {
  readonly generation: string;
  readonly duplex: Duplex;
  readonly send: (message: Unaddressed<ToDesktop>, generation?: string) => void;
  readonly raw: (bytes: Uint8Array) => void;
  readonly end: () => void;
  readonly allow: (writes: number) => void;
  readonly started: () => number;
  readonly heard: () => readonly ToExtension[];
  readonly isClosed: () => boolean;
  readonly closed: Promise<void>;
};

const extension = (generation = newGeneration(), allowed = Number.POSITIVE_INFINITY): Extension => {
  const upward = new TransformStream<Uint8Array, Uint8Array>(undefined, { highWaterMark: 1_000 });
  const writer = upward.writable.getWriter();
  const parts = openReceiver("extension", generation);
  const heard: ToExtension[] = [];
  const waiting: { readonly pass: () => void; readonly fail: (error: Error) => void }[] = [];
  const closed = Promise.withResolvers<void>();
  let isClosed = false;
  let budget = allowed;
  let started = 0;
  const take = (chunk: Uint8Array) => {
    const value: Envelope = JSON.parse(new TextDecoder().decode(chunk.subarray(4)));
    const whole = isPart(value) ? Result.getOrThrow(parts.take(value)) : chunk.subarray(4);
    if (whole !== undefined) heard.push(Result.getOrThrow(decode("extension", whole)));
  };
  return {
    generation,
    duplex: {
      readable: upward.readable,
      write: async (chunk) => {
        started += 1;
        if (isClosed) throw new Error("closed");
        if (budget > 0) budget -= 1;
        else await new Promise<void>((pass, fail) => waiting.push({ pass, fail }));
        take(chunk);
      },
      destroy: () => {
        isClosed = true;
        for (const { fail } of waiting.splice(0)) fail(new Error("closed"));
        void writer.close().catch(() => undefined);
        closed.resolve();
      },
    },
    send: (message, under = generation) => {
      for (const envelope of Result.getOrThrow(cut({ version: protocolVersion, direction: "toDesktop", generation: under, ...message }, maxFrameBytes.toDesktop, 1))) void writer.write(frame(envelope)).catch(() => undefined);
    },
    raw: (bytes) => void writer.write(bytes).catch(() => undefined),
    end: () => void writer.close().catch(() => undefined),
    allow: (writes) => {
      for (const { pass } of waiting.splice(0, writes)) {
        writes -= 1;
        pass();
      }
      budget += writes;
    },
    started: () => started,
    heard: () => heard,
    isClosed: () => isClosed,
    closed: closed.promise,
  };
};

const until = Effect.fnUntraced(function* (holds: () => boolean) {
  for (const deadline = performance.now() + 4_000; !holds(); yield* Effect.promise(() => Bun.sleep(2))) if (performance.now() > deadline) throw new Error(`Not reached within 4 s: ${holds}`);
});

const settled = Effect.promise(() => Bun.sleep(30));

const status = { tag: "status", kind: "note", serves: ["status", "request"] } as const;

const call: RequestCall = { origin: "https://example.org", method: "GET", url: "https://example.org/1", headers: {}, cookieHeaders: {}, ceiling: 1_000, timeLimit: 1_000, send: true };

const large = (parts: number): RequestCall => ({ ...call, method: "POST", body: Buffer.alloc(parts * 589_000 - 300_000, 7).toString("base64") });

const reply = (url: string): RequestOutcome => ({ kind: "reply", document: "d", status: 200, headers: {}, body: Buffer.from(url).toString("base64") });

const running = <A>(body: (companions: Companions, stop: Effect.Effect<number>) => Effect.Effect<A, unknown>, own: string | undefined = origin, sink?: RecordingSink) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(layerCompanions(own), scope);
      const stop = Effect.suspend(() => {
        const before = performance.now();
        return Effect.map(Scope.close(scope, Exit.void), () => performance.now() - before);
      });
      return yield* Effect.ensuring(body(Context.get(context, Companions), stop), Scope.close(scope, Exit.void));
    }).pipe(sink === undefined ? (effect) => effect : Effect.provideService(RecordingSink, sink)),
  );

const joined = Effect.fnUntraced(function* (companions: Companions, joining: Extension = extension()) {
  yield* companions.take(joining.duplex, origin);
  joining.send(status);
  yield* until(() => joining.heard().length > 0);
  const [port] = yield* companions.ports;
  if (port === undefined || port.generation !== joining.generation) throw new Error("The new port is not the newest one.");
  return { joining, port };
});

const requestsOf = (joining: Extension) => joining.heard().filter((message) => message.tag === "request");

const lossOf = (fiber: Fiber.Fiber<RequestOutcome, unknown>) => Effect.map(Effect.flip(Fiber.join(fiber)), (error) => ({ ...(error instanceof Error ? error : {}) }));

const fork = (port: CompanionPort, asked: RequestCall) => Effect.forkDetach(port.request(asked), { startImmediately: true });

const generations = (companions: Companions) => Effect.map(companions.ports, (ports) => ports.map(({ generation }) => generation));

describe("the link of a browser extension", () => {
  test("answers the first status with ready and with every tag it serves", () =>
    running((companions) =>
      Effect.gen(function* () {
        const { joining, port } = yield* joined(companions);
        expect(joining.heard()).toEqual([{ version: protocolVersion, direction: "toExtension", generation: joining.generation, ...status, serves: servedTags, engine: "ready" }]);
        expect([...port.serves]).toEqual(status.serves.slice());
        expect([...port.origins]).toEqual([]);
      }),
    ));

  test.each([
    ["another extension", origin, `chrome-extension://${"p".repeat(32)}/`],
    ["any extension while the build names none", undefined, origin],
  ])("is closed before the first message for %s", (_, own, named) =>
    running((companions) =>
      Effect.gen(function* () {
        const joining = extension();
        yield* companions.take(joining.duplex, named);
        joining.send(status);
        yield* settled;
        expect({ closed: joining.isClosed(), started: joining.started(), ports: yield* generations(companions) }).toEqual({ closed: true, started: 0, ports: [] });
      }), own ?? "none"));

  test.each<[string, (joining: Extension) => void]>([
    ["starts with another message", (joining) => joining.send({ tag: "grantOrigin", kind: "note", origin: "https://example.org", granted: true })],
    ["ends inside a frame", (joining) => { joining.raw(Uint8Array.of(9, 0, 0, 0, 0x7b)); joining.end(); }],
    ["announces a frame above the limit", (joining) => joining.raw(new Uint8Array(new Uint32Array([maxMessageBytes + 1]).buffer))],
    ["sends an empty frame", (joining) => joining.raw(new Uint8Array(4))],
    ["sends a frame that holds no JSON", (joining) => joining.raw(Uint8Array.of(3, 0, 0, 0, 0x7b, 0x7b, 0x7b))],
  ])("is closed without a port if it %s", (_, act) =>
    running((companions) =>
      Effect.gen(function* () {
        const joining = extension();
        yield* companions.take(joining.duplex, origin);
        act(joining);
        yield* until(joining.isClosed);
        expect({ started: joining.started(), ports: yield* generations(companions) }).toEqual({ started: 0, ports: [] });
      }),
    ));

  test("is closed after 10 seconds without a first message, and lives on once it has sent one", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const companions = Context.get(yield* Layer.build(layerCompanions(origin)), Companions);
          const [silent, speaking] = [extension(), extension()];
          yield* companions.take(silent.duplex, origin);
          yield* companions.take(speaking.duplex, origin);
          speaking.send(status);
          yield* until(() => speaking.heard().length > 0);
          yield* TestClock.adjust(Duration.millis(9_999));
          yield* settled;
          const early = silent.isClosed();
          yield* TestClock.adjust(Duration.millis(1));
          yield* until(silent.isClosed);
          yield* TestClock.adjust(Duration.hours(1));
          yield* settled;
          expect({ early, speaking: speaking.isClosed(), ports: yield* generations(companions) }).toEqual({ early: false, speaking: false, ports: [speaking.generation] });
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    ));

  test("is closed if its generation is already live, and the live one goes on", () =>
    running((companions) =>
      Effect.gen(function* () {
        const { joining } = yield* joined(companions);
        const twin = extension(joining.generation);
        yield* companions.take(twin.duplex, origin);
        twin.send(status);
        yield* until(twin.isClosed);
        expect({ twin: twin.heard(), live: joining.isClosed(), ports: yield* generations(companions) }).toEqual({ twin: [], live: false, ports: [joining.generation] });
      }),
    ));

  test("gets one status under its own generation and ends if it speaks another version", () =>
    running((companions) =>
      Effect.gen(function* () {
        const joining = extension();
        yield* companions.take(joining.duplex, origin);
        const payload = encoder.encode(JSON.stringify({ version: 2, generation: joining.generation, tag: "hello" }));
        joining.raw(Buffer.concat([new Uint8Array(new Uint32Array([payload.length]).buffer), payload]));
        yield* until(joining.isClosed);
        expect({ heard: joining.heard().map(({ tag, generation }) => ({ tag, generation })), ports: yield* generations(companions) }).toEqual({ heard: [{ tag: "status", generation: joining.generation }], ports: [] });
      }),
    ));

  test("stays usable after an unknown tag, an invalid message and a message of another generation", () =>
    running((companions) =>
      Effect.gen(function* () {
        const { joining, port } = yield* joined(companions);
        for (const odd of [{ tag: "hello", kind: "note" }, { tag: "grantOrigin", kind: "note", origin: 5, granted: true }]) {
          const payload = encoder.encode(JSON.stringify({ version: protocolVersion, direction: "toDesktop", generation: joining.generation, ...odd }));
          joining.raw(Buffer.concat([new Uint8Array(new Uint32Array([payload.length]).buffer), payload]));
        }
        joining.send({ tag: "grantOrigin", kind: "note", origin: "https://stale.example", granted: true }, newGeneration());
        const asked = yield* fork(port, call);
        yield* until(() => requestsOf(joining).length === 1);
        joining.send({ tag: "request", kind: "answer", id: 1, outcome: reply("1") });
        expect({ outcome: yield* Fiber.join(asked), origins: [...port.origins] }).toEqual({ outcome: reply("1"), origins: [] });
      }),
    ));

  test("gets no place beside 16 others, which go on answering", () =>
    running((companions) =>
      Effect.gen(function* () {
        const live = yield* Effect.forEach(Array.from({ length: 16 }), () => joined(companions));
        const late = extension();
        yield* companions.take(late.duplex, origin);
        late.send(status);
        yield* settled;
        const asked = yield* Effect.forEach(live, ({ port }) => fork(port, call));
        yield* until(() => live.every(({ joining }) => requestsOf(joining).length === 1));
        for (const { joining } of live) joining.send({ tag: "request", kind: "answer", id: 1, outcome: reply(joining.generation) });
        expect({ late: { closed: late.isClosed(), heard: late.heard() }, outcomes: yield* Effect.forEach(asked, (fiber) => Fiber.join(fiber)) }).toEqual({
          late: { closed: true, heard: [] },
          outcomes: live.map(({ joining }) => reply(joining.generation)),
        });
        live[0]?.joining.end();
        yield* until(() => live[0]?.joining.isClosed() === true);
        yield* until(() => Effect.runSync(companions.ports).length === 15);
        yield* joined(companions);
      }),
    ));
});

describe("the ports of the engine", () => {
  test("stand newest first, name the origins that the extension released and tell of each change", () =>
    running((companions) =>
      Effect.gen(function* () {
        const seen: string[][] = [];
        yield* Effect.forkDetach(Stream.runForEach(companions.changes, (ports) => Effect.sync(() => void seen.push(ports.flatMap(({ origins }) => [...origins])))), { startImmediately: true });
        const first = yield* joined(companions);
        const second = yield* joined(companions);
        const order = yield* generations(companions);
        const note = (at: string, granted: boolean) => second.joining.send({ tag: "grantOrigin", kind: "note", origin: at, granted });
        note("https://one.example", true);
        note("https://two.example", true);
        yield* until(() => second.port.origins.size === 2);
        const both = [...second.port.origins];
        note("https://one.example", false);
        yield* until(() => second.port.origins.size === 1);
        yield* until(() => seen.at(-1)?.join() === "https://two.example");
        second.joining.end();
        yield* second.port.ended;
        const asked = yield* fork(first.port, call);
        yield* until(() => requestsOf(first.joining).length === 1);
        first.joining.send({ tag: "request", kind: "answer", id: 1, outcome: reply("1") });
        expect({ order, both, left: [...second.port.origins], after: yield* generations(companions), outcome: yield* Fiber.join(asked) }).toEqual({
          order: [second.joining.generation, first.joining.generation],
          both: ["https://one.example", "https://two.example"],
          left: ["https://two.example"],
          after: [first.joining.generation],
          outcome: reply("1"),
        });
        yield* until(() => seen.at(-1)?.length === 0);
      }),
    ));

  test("say ready before the first request of a caller that asks as soon as the port is there", () =>
    running((companions) =>
      Effect.gen(function* () {
        const joining = extension();
        const asking = Stream.runForEach(companions.changes, ([port]) => (port === undefined ? Effect.void : Effect.asVoid(Effect.exit(port.request(call)))));
        yield* Effect.forkDetach(asking, { startImmediately: true });
        yield* companions.take(joining.duplex, origin);
        joining.send(status);
        yield* until(() => joining.heard().length === 2);
        expect(joining.heard().map(({ tag }) => tag)).toEqual(["status", "request"]);
      }),
    ));

  test("give each request the answer of its own id, and drop an answer that nobody waits for", () =>
    running((companions) =>
      Effect.gen(function* () {
        const { joining, port } = yield* joined(companions);
        const asked = yield* Effect.forEach(["a", "b"], (url) => fork(port, { ...call, url }));
        yield* until(() => requestsOf(joining).length === 2);
        joining.send({ tag: "request", kind: "answer", id: 99, outcome: reply("99") });
        for (const { id, url } of requestsOf(joining).toReversed()) joining.send({ tag: "request", kind: "answer", id, outcome: reply(url) });
        expect({ outcomes: yield* Effect.forEach(asked, (fiber) => Fiber.join(fiber)), closed: joining.isClosed() }).toEqual({ outcomes: [reply("a"), reply("b")], closed: false });
      }),
    ));

  test("carry the largest body in both directions", () =>
    running((companions) =>
      Effect.gen(function* () {
        const { joining, port } = yield* joined(companions);
        const body: typeof Body.Type = Buffer.alloc(maxBodyBytes, 9).toString("base64");
        const asked = yield* fork(port, { ...call, method: "POST", body });
        yield* until(() => requestsOf(joining).length === 1);
        const outcome: RequestOutcome = { kind: "reply", document: "d", status: 200, headers: {}, body };
        joining.send({ tag: "request", kind: "answer", id: 1, outcome });
        expect({ sent: requestsOf(joining)[0]?.body === body, same: Bun.deepEquals(yield* Fiber.join(asked), outcome) }).toEqual({ sent: true, same: true });
      }),
    ), 20_000);
});

describe("a request whose port ends", () => {
  const lostAt = (allowed: number, parts: number, ends: (joining: Extension) => void) =>
    running((companions) =>
      Effect.gen(function* () {
        const { joining, port } = yield* joined(companions, extension(newGeneration(), 1));
        joining.allow(allowed);
        const asked = yield* fork(port, large(parts));
        yield* until(() => joining.started() === 2 + allowed);
        const waiting = yield* fork(port, call);
        yield* settled;
        ends(joining);
        return { first: yield* lossOf(asked), waiting: yield* lossOf(waiting) };
      }),
    );

  test.each([
    ["the extension reads the first of three frames", 0],
    ["the extension reads the second of three frames", 1],
  ])("was not handed over while %s", async (_, allowed) => {
    expect(await lostAt(allowed, 3, (joining) => joining.end())).toMatchObject({ first: { handedOver: false }, waiting: { handedOver: false } });
  });

  test("counts as handed over from the start of its last write, and the one behind it does not", async () => {
    expect(await lostAt(2, 3, (joining) => joining.end())).toMatchObject({ first: { handedOver: true }, waiting: { handedOver: false } });
  });

  test("counts as handed over if its last write fails half way", async () => {
    expect(await lostAt(0, 1, (joining) => joining.duplex.destroy())).toMatchObject({ first: { handedOver: true }, waiting: { handedOver: false } });
  });

  test("counts as handed over if all of it was written and no answer came", () =>
    running((companions) =>
      Effect.gen(function* () {
        const { joining, port } = yield* joined(companions);
        const asked = yield* fork(port, call);
        yield* until(() => requestsOf(joining).length === 1);
        joining.end();
        expect(yield* lossOf(asked)).toMatchObject({ handedOver: true });
        expect(yield* Effect.flip(port.request(call))).toMatchObject({ handedOver: false });
      }),
    ));

  test("is written to its end if its sender gives up in the middle, 9 times in a row", () =>
    running((companions) =>
      Effect.gen(function* () {
        const { joining, port } = yield* joined(companions, extension(newGeneration(), 1));
        for (let round = 0; round < 9; round += 1) {
          const asked = yield* fork(port, large(2));
          yield* until(() => joining.started() === 2 + round * 2);
          yield* Fiber.interrupt(asked);
          joining.allow(2);
          yield* until(() => requestsOf(joining).length === round + 1);
        }
        const asked = yield* fork(port, large(2));
        joining.allow(2);
        yield* until(() => requestsOf(joining).length === 10);
        joining.send({ tag: "request", kind: "answer", id: 10, outcome: reply("10") });
        expect(yield* Fiber.join(asked)).toEqual(reply("10"));
      }),
    ), 20_000);

  test("never leaves if its sender gives up while another message is written", () =>
    running((companions) =>
      Effect.gen(function* () {
        const { joining, port } = yield* joined(companions, extension(newGeneration(), 1));
        yield* fork(port, call);
        yield* until(() => joining.started() === 2);
        yield* Fiber.interrupt(yield* fork(port, { ...call, url: "given up" }));
        yield* fork(port, { ...call, url: "last" });
        joining.allow(10);
        yield* until(() => requestsOf(joining).length === 2);
        expect(requestsOf(joining).map(({ url }) => url)).toEqual([call.url, "last"]);
      }),
    ));
});

describe("a recording over the port", () => {
  const recording = "r";
  const start = { tag: "recordStart", kind: "call", id: 1, recording, origin: "https://example.org" } as const;
  const stop = { tag: "recordStop", kind: "call", id: 2, recording } as const;
  const note = (sequence: number) => ({ tag: "recordFrame", kind: "note", recording, sequence, method: "Network.requestWillBeSent", params: {} }) as const;

  test("is refused and lost without a store, and the extension hears nothing else from its first to its last byte", () =>
    running((companions, stopEngine) =>
      Effect.gen(function* () {
        const { joining } = yield* joined(companions);
        joining.send(start);
        for (let sequence = 0; sequence < 100; sequence += 1) joining.send(note(sequence));
        joining.send(stop);
        yield* until(() => joining.heard().length === 3);
        yield* stopEngine;
        const head = { version: protocolVersion, direction: "toExtension", generation: joining.generation } as const;
        expect(joining.heard()).toEqual([
          { ...head, tag: "status", kind: "note", serves: servedTags, engine: "ready" },
          { ...head, tag: "recordStart", kind: "answer", id: 1, outcome: { kind: "refused", reason: "unavailable" } },
          { ...head, tag: "recordStop", kind: "answer", id: 2, outcome: { kind: "lost", reason: "unavailable" } },
          { ...head, tag: "status", kind: "note", serves: servedTags, engine: "unavailable" },
        ] satisfies ToExtension[]);
      }),
    ));

  test("reaches the store in its order and only from the extension, and ends with the port", () => {
    const kept: string[] = [];
    const sink: RecordingSink = {
      start: (message) => Effect.sync(() => (kept.push(`start ${message.id}`), { kind: "started" })),
      frame: (message) => Effect.sync(() => void kept.push(`frame ${message.sequence}`)),
      stop: (message) => Effect.sync(() => (kept.push(`stop ${message.id}`), { kind: "saved" })),
      portEnded: (generation) => Effect.sync(() => void kept.push(`end ${generation}`)),
    };
    return running(
      (companions) =>
        Effect.gen(function* () {
          const { joining, port } = yield* joined(companions);
          const desktop = encoder.encode(JSON.stringify({ version: protocolVersion, direction: "toExtension", generation: joining.generation, ...start }));
          joining.raw(Buffer.concat([new Uint8Array(new Uint32Array([desktop.length]).buffer), desktop]));
          joining.send(start);
          joining.send(note(0));
          joining.send(start);
          joining.send(note(1));
          joining.end();
          yield* port.ended;
          yield* until(() => kept.length >= 4);
          expect(kept).toEqual(["start 1", "frame 0", "frame 1", `end ${joining.generation}`]);
        }),
      origin,
      sink,
    );
  });
});

describe("the stop of the engine", () => {
  test("says unavailable on an idle link and takes less than 100 ms", () =>
    running((companions, stop) =>
      Effect.gen(function* () {
        const { joining } = yield* joined(companions);
        const took = yield* stop;
        expect({ heard: joining.heard().map((message) => (message.tag === "status" ? message.engine : message.tag)), closed: joining.isClosed(), quick: took < 100 }).toEqual({ heard: ["ready", "unavailable"], closed: true, quick: true });
      }),
    ));

  test("closes 16 links that read nothing in the middle of a message, all within 1 second", () =>
    running((companions, stop) =>
      Effect.gen(function* () {
        const stuck = yield* Effect.forEach(Array.from({ length: 16 }), () => joined(companions, extension(newGeneration(), 1)));
        yield* Effect.forEach(stuck, ({ port }) => fork(port, large(2)));
        yield* until(() => stuck.every(({ joining }) => joining.started() === 2));
        const took = yield* stop;
        expect({ closed: stuck.every(({ joining }) => joining.isClosed()), quick: took < 1_000 }).toEqual({ closed: true, quick: true });
      }),
    ));
});
