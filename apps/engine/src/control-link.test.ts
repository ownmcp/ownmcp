import { describe, expect, test } from "bun:test";
import { newFenceToken } from "@ownmcp.dev/protocol/interface";
import { Duration, Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import { type ControlLink, controlFrame, controlFrames, controlTags, drainWindow, fencedOutput, makePairs, openControl, pairingWindow, upToDate } from "./control-link.ts";
import type { Duplex } from "./session.ts";
import { forwardOutput } from "./shim.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

const settled = async () => {
  for (let round = 0; round < 20; round += 1) await turn();
};

const peer = () => {
  const toUs = new TransformStream<Uint8Array, Uint8Array>(undefined, { highWaterMark: 64 }, { highWaterMark: 64 });
  const far = toUs.writable.getWriter();
  const frames: Array<{ readonly tag: number; readonly byte: number }> = [];
  let gate = Promise.resolve();
  let started = 0;
  let destroyed = false;
  const leave = () => far.close().catch(() => undefined);
  const duplex: Duplex = {
    readable: toUs.readable,
    write: async (bytes) => {
      started += 1;
      for await (const frame of controlFrames(new Blob([Uint8Array.from(bytes)]).stream())) frames.push(frame);
      await gate;
    },
    destroy: () => {
      destroyed = true;
      void leave();
    },
  };
  return {
    duplex,
    frames,
    started: () => started,
    destroyed: () => destroyed,
    leave,
    say: (tag: number, byte?: number) => far.write(controlFrame(tag, byte)),
    sayBytes: (bytes: Uint8Array) => far.write(bytes),
    hold: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      gate = promise;
      return resolve;
    },
  };
};

const heldClient = () => {
  const taken: number[] = [];
  const waiting: Array<() => void> = [];
  let holding = true;
  return {
    taken,
    write: (bytes: Uint8Array) => {
      taken.push(bytes.length);
      return holding ? new Promise<void>((resolve) => void waiting.push(resolve)) : Promise.resolve();
    },
    next: () => waiting.shift()?.(),
    read: () => {
      holding = false;
      for (const resolve of waiting.splice(0)) resolve();
    },
  };
};

const timer = () => {
  const windows: Array<{ readonly ms: number; readonly pass: () => void; readonly signal: AbortSignal }> = [];
  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      windows.push({ ms, pass: resolve, signal });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  return { windows, sleep };
};

const notifications = (count: number) => new TextEncoder().encode(`${"n".repeat(559)}\n`.repeat(count));

const streamOf = (...chunks: readonly Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) controller.enqueue(chunk);
    },
  });

const shimOver = (client: ReturnType<typeof heldClient>) => {
  const { windows, sleep } = timer();
  const output = fencedOutput(client.write, sleep);
  const control = peer();
  void output.follow(control.duplex);
  return { output, control, windows };
};

describe("the shim's side of the control link", () => {
  test("starts no further piece of eight notifications of one chunk after the marker's second, and ends", async () => {
    const client = heldClient();
    const { output, control, windows } = shimOver(client);
    const all = notifications(8);
    const forwarded = forwardOutput(streamOf(all), output.hand, 60_000);
    await control.say(controlTags.marker, all.length);
    await settled();
    const before = { taken: [...client.taken], windows: windows.map(({ ms }) => ms), acknowledged: control.frames.some(({ tag }) => tag === controlTags.passed) };
    windows[0]?.pass();
    const stopped = await output.stopped;
    client.read();
    const ended = await Promise.race([forwarded, settled().then(() => "open")]);
    expect({ before, stopped, forwarded: ended, taken: client.taken }).toEqual({ before: { taken: [4_096], windows: [drainWindow], acknowledged: false }, stopped: "unread", forwarded: "unread", taken: [4_096] });
  });

  test("acknowledges the marker once its byte is handed over, and goes on", async () => {
    const client = heldClient();
    const { output, control, windows } = shimOver(client);
    const all = notifications(8);
    void forwardOutput(streamOf(all, notifications(1)), output.hand, 60_000);
    await control.say(controlTags.marker, all.length);
    await settled();
    client.next();
    await settled();
    const early = control.frames.filter(({ tag }) => tag === controlTags.passed);
    client.read();
    await settled();
    const acknowledged = control.frames.filter(({ tag }) => tag === controlTags.passed);
    const ended = await Promise.race([output.stopped, settled().then(() => "open")]);
    expect({ early, acknowledged, given: windows[0]?.signal.aborted, ended, taken: client.taken }).toEqual({ early: [], acknowledged: [{ tag: controlTags.passed, byte: all.length }], given: true, ended: "open", taken: [4_096, 384, 560] });
  });

  test("decides on a marker by its own count while its report is held back", async () => {
    const client = heldClient();
    client.read();
    const { output, control, windows } = shimOver(client);
    await settled();
    const release = control.hold();
    await output.hand(notifications(1));
    await output.hand(notifications(1));
    await output.hand(notifications(1));
    await settled();
    const underWay = control.frames.map(({ byte }) => byte);
    await control.say(controlTags.marker, 1_680);
    await settled();
    const answer = control.frames.at(-1);
    release();
    await settled();
    expect({ underWay, answer, windows: windows.length, last: control.frames.at(-1) }).toEqual({ underWay: [560], answer: { tag: controlTags.passed, byte: 1_680 }, windows: 0, last: { tag: controlTags.handed, byte: 1_680 } });
  });

  test("reports what it handed over before the control link was there", async () => {
    const output = fencedOutput(async () => undefined, timer().sleep);
    await output.hand(notifications(2));
    const control = peer();
    void output.follow(control.duplex);
    await settled();
    expect(control.frames).toEqual([{ tag: controlTags.handed, byte: 1_120 }]);
  });

  test.each([
    ["a stop", (control: ReturnType<typeof peer>) => control.say(controlTags.stop), "unread"],
    ["the end of a paired control link", (control: ReturnType<typeof peer>) => control.say(controlTags.paired).then(control.leave), "lost"],
  ] as const)("ends at once on %s, and starts no further piece", async (_, cut, reason) => {
    const client = heldClient();
    const { output, control, windows } = shimOver(client);
    const forwarded = forwardOutput(streamOf(notifications(8)), output.hand, 60_000);
    await settled();
    await cut(control);
    const stopped = await output.stopped;
    client.read();
    await Promise.race([forwarded, settled()]);
    expect({ stopped, taken: client.taken, windows: windows.length }).toEqual({ stopped: reason, taken: [4_096], windows: 0 });
  });

  test("goes on without the control link when the engine closes it before it is paired", async () => {
    const client = heldClient();
    client.read();
    const { output, control } = shimOver(client);
    await control.leave();
    await settled();
    await output.hand(notifications(1));
    expect({ taken: client.taken, ended: await Promise.race([output.stopped, settled().then(() => "open")]) }).toEqual({ taken: [560], ended: "open" });
  });

  test("leaves the control link open after a stop, so that only the end of its process closes it", async () => {
    const { control } = shimOver(heldClient());
    await control.say(controlTags.stop);
    await settled();
    const next = control.say(controlTags.marker, 1).then(
      () => "open",
      () => "closed",
    );
    expect(await next).toBe("open");
  });

  test("tells the native writer of a stop while a piece is under way", async () => {
    let seen: AbortSignal | undefined;
    const output = fencedOutput((_, stopped) => {
      seen = stopped;
      return new Promise(() => undefined);
    }, timer().sleep);
    const control = peer();
    void output.follow(control.duplex);
    void output.hand(notifications(1));
    const before = seen?.aborted;
    await control.say(controlTags.stop);
    await output.stopped;
    expect({ before, after: seen?.aborted }).toEqual({ before: false, after: true });
  });
});

const passing = (link: ControlLink, byte: number) =>
  new Promise<void>((resolve) => {
    link.reached(byte, resolve);
    link.mark(byte);
  });

const outcomeOf = async (promise: Promise<unknown>) => Promise.race([promise.then(() => "passed"), settled().then(() => "waits")]);

describe("the engine's side of the control link", () => {
  test.each([
    ["the acknowledgement", (control: ReturnType<typeof peer>) => control.say(controlTags.passed, 900)],
    ["a report of a later byte", (control: ReturnType<typeof peer>) => control.say(controlTags.handed, 901)],
    ["the end of the link", (control: ReturnType<typeof peer>) => control.leave()],
  ] as const)("waits for a byte until %s", async (_, answer) => {
    const control = peer();
    const link = openControl(control.duplex);
    await control.say(controlTags.handed, 899);
    await settled();
    const passed = passing(link, 900);
    const before = await outcomeOf(passed);
    await answer(control);
    expect({ before, after: await outcomeOf(passed), frames: control.frames }).toEqual({ before: "waits", after: "passed", frames: [{ tag: controlTags.marker, byte: 900 }] });
  });

  test("asks for no byte that is already reported", async () => {
    const control = peer();
    const link = openControl(control.duplex);
    await control.say(controlTags.handed, 900);
    await settled();
    expect({ outcome: await outcomeOf(passing(link, 900)), frames: control.frames }).toEqual({ outcome: "passed", frames: [] });
  });

  test("keeps the link open after a stop until the shim closes it", async () => {
    const control = peer();
    const link = openControl(control.duplex);
    const ended = Effect.runPromise(link.ended);
    await Effect.runPromise(link.stop);
    const before = { ended: await outcomeOf(ended), open: link.isOpen(), destroyed: control.destroyed() };
    await control.leave();
    await ended;
    expect({ before, open: link.isOpen(), frames: control.frames.map(({ tag }) => tag) }).toEqual({ before: { ended: "waits", open: true, destroyed: false }, open: false, frames: [controlTags.stop] });
  });

  test("counts its own close as no word of the shim", async () => {
    const control = peer();
    const link = openControl(control.duplex);
    const [ended, passed] = [Effect.runPromise(link.ended), passing(link, 900)];
    await Effect.runPromise(link.close);
    expect({ destroyed: control.destroyed(), ended: await outcomeOf(ended), passed: await outcomeOf(passed) }).toEqual({ destroyed: true, ended: "waits", passed: "waits" });
  });

  test("reads a frame that arrives in two parts", async () => {
    const control = peer();
    const link = openControl(control.duplex);
    const passed = passing(link, 2 ** 40);
    const frame = controlFrame(controlTags.passed, 2 ** 40);
    await control.sayBytes(frame.subarray(0, 4));
    const before = await outcomeOf(passed);
    await control.sayBytes(frame.subarray(4));
    expect({ before, after: await outcomeOf(passed) }).toEqual({ before: "waits", after: "passed" });
  });
});

const clocked = <A, E>(program: Effect.Effect<A, E, TestClock.TestClock>) => Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));

const flushed = Effect.promise(settled);

describe("the pairing of the data link and the control link", () => {
  const window = Duration.toMillis(pairingWindow);

  test("lets a call wait for a control link that comes 1 s after its data link", () =>
    clocked(
      Effect.scoped(
        Effect.gen(function* () {
          const pairs = makePairs();
          const token = newFenceToken();
          const paired = yield* pairs.data(token);
          const call = yield* Effect.forkChild(Effect.result(upToDate(paired)));
          yield* TestClock.adjust(1_000);
          yield* flushed;
          const before = call.pollUnsafe() === undefined;
          const control = peer();
          yield* Effect.forkChild(pairs.control(token, control.duplex, Effect.never));
          expect({ before, result: Result.isSuccess(yield* Fiber.join(call)) }).toEqual({ before: true, result: true });
        }),
      ),
    ));

  test("refuses the calls of a data link whose control link does not come, at the end of the window counted from its arrival", () =>
    clocked(
      Effect.scoped(
        Effect.gen(function* () {
          const paired = yield* makePairs().data(newFenceToken());
          yield* TestClock.adjust(window - 1_000);
          const call = yield* Effect.forkChild(Effect.result(upToDate(paired)));
          yield* flushed;
          yield* TestClock.adjust(999);
          yield* flushed;
          const before = call.pollUnsafe() === undefined;
          yield* TestClock.adjust(1);
          expect({ before, first: yield* Fiber.join(call), later: yield* Effect.result(upToDate(paired)) }).toEqual({ before: true, first: Result.fail({ _tag: "AssistantOutdated" }), later: Result.fail({ _tag: "AssistantOutdated" }) });
        }),
      ),
    ));

  test("refuses the calls of an assistant without a token at once", () =>
    clocked(Effect.scoped(Effect.gen(function* () {
      expect(yield* Effect.result(upToDate(yield* makePairs().data(undefined)))).toEqual(Result.fail({ _tag: "AssistantOutdated" }));
    }))));

  test("pairs a control link that comes first, and closes a second one for its token", () =>
    clocked(
      Effect.scoped(
        Effect.gen(function* () {
          const pairs = makePairs();
          const token = newFenceToken();
          const [first, second] = [peer(), peer()];
          yield* Effect.forkChild(pairs.control(token, first.duplex, Effect.never));
          yield* flushed;
          yield* pairs.control(token, second.duplex, Effect.never);
          const paired = yield* pairs.data(token);
          yield* upToDate(paired);
          paired.current()?.mark(7);
          yield* flushed;
          expect({ first: first.destroyed(), second: second.destroyed(), marked: first.frames }).toEqual({ first: false, second: true, marked: [{ tag: controlTags.paired, byte: 0 }, { tag: controlTags.marker, byte: 7 }] });
        }),
      ),
    ));

  test("gives a control link to its own token alone", () =>
    clocked(
      Effect.scoped(
        Effect.gen(function* () {
          const pairs = makePairs();
          const paired = yield* pairs.data(newFenceToken());
          const control = peer();
          yield* Effect.forkChild(pairs.control(newFenceToken(), control.duplex, Effect.never));
          yield* flushed;
          expect(paired.current()).toBeUndefined();
        }),
      ),
    ));

  test("closes a control link whose data link does not come within the window", () =>
    clocked(
      Effect.gen(function* () {
        const control = peer();
        const waiting = yield* Effect.forkChild(makePairs().control(newFenceToken(), control.duplex, Effect.never));
        yield* TestClock.adjust(window - 1);
        yield* flushed;
        const before = control.destroyed();
        yield* TestClock.adjust(1);
        yield* Fiber.join(waiting);
        expect({ before, after: control.destroyed() }).toEqual({ before: false, after: true });
      }),
    ));

  test("keeps a paired control link after the end of its data link until the shim closes it, and closes one that comes later", () =>
    clocked(
      Effect.gen(function* () {
        const pairs = makePairs();
        const [paired, late] = [peer(), peer()];
        const [token, other] = [newFenceToken(), newFenceToken()];
        const answered = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* pairs.data(token);
            yield* pairs.data(other);
            const fiber = yield* Effect.forkDetach(pairs.control(token, paired.duplex, Effect.never));
            yield* flushed;
            return fiber.pollUnsafe() !== undefined;
          }),
        );
        yield* TestClock.adjust(2 * window);
        yield* flushed;
        const before = paired.destroyed();
        yield* Effect.promise(paired.leave);
        yield* flushed;
        expect({ answered, before, after: paired.destroyed() }).toEqual({ answered: true, before: false, after: true });
        yield* Effect.scoped(pairs.data(other));
        const after = newFenceToken();
        yield* Effect.scoped(pairs.data(after));
        yield* pairs.control(after, late.duplex, Effect.never);
        expect(late.destroyed()).toBe(true);
      }),
    ));
});
