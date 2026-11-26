import { describe, expect, test } from "bun:test";
import { Cause, Deferred, Effect, Exit, Fiber, Queue, Result, Scope, Stream } from "effect";
import { makeRequester, maxFrameBytes, type Request, RequestFrame, type Response, ResponseFrame, splitFrames, type Transport } from "./interface.ts";

const encoder = new TextEncoder();

const fakeEngine = Effect.gen(function* () {
  const sent = yield* Queue.unbounded<Uint8Array>();
  const replies = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const transport: Transport = { send: (frame) => Queue.offer(sent, frame).pipe(Effect.asVoid), receive: Stream.fromQueue(replies) };
  return {
    transport,
    received: Queue.take(sent).pipe(Effect.map((frame) => Result.getOrThrow(RequestFrame.decode(frame)))),
    reply: (response: Response) => Queue.offer(replies, ResponseFrame.encode(response)),
    replyBytes: (bytes: Uint8Array) => Queue.offer(replies, bytes),
    close: Queue.end(replies),
  };
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

describe("frames", () => {
  test("carry a request and a response through bytes", () => {
    const request: Request = { id: 7, action: "settings set", input: { autostart: true } };
    const failure: Response = { id: 7, ok: false, error: { _tag: "InputInvalid", message: "no" } };
    expect(Result.getOrThrow(RequestFrame.decode(RequestFrame.encode(request)))).toEqual(request);
    expect(Result.getOrThrow(ResponseFrame.decode(ResponseFrame.encode(failure)))).toEqual(failure);
  });

  test("end with one line feed and hold no other", () => {
    const bytes = RequestFrame.encode({ id: 1, action: "status show", input: { note: "a\nb" } });
    expect(bytes.filter((byte) => byte === 0x0a).length).toBe(1);
    expect(bytes.at(-1)).toBe(0x0a);
  });

  test.each([
    ["text that is not JSON", "hello\n"],
    ["a response with an unknown field", '{"id":1,"ok":true,"output":1,"extra":1}\n'],
    ["a response without ok", '{"id":1,"output":1}\n'],
    ["an error outside the catalog", '{"id":1,"ok":false,"error":{"_tag":"Oops"}}\n'],
    ["a negative id", '{"id":-1,"ok":true,"output":1}\n'],
  ])("refuse %s with a typed failure", (_, text) => {
    const decoded = ResponseFrame.decode(encoder.encode(text));
    expect(Result.isFailure(decoded) && decoded.failure._tag).toBe("FrameInvalid");
  });

  test("refuse bytes that are not UTF-8", () => {
    const decoded = ResponseFrame.decode(new Uint8Array([...encoder.encode('{"id":1,"ok":true,"output":"'), 0xff, ...encoder.encode('"}\n')]));
    expect(Result.isFailure(decoded) && decoded.failure._tag).toBe("FrameInvalid");
  });

  test("split from a byte stream in any chunking", async () => {
    const bytes = new Uint8Array([...RequestFrame.encode({ id: 1, action: "a b", input: 1 }), ...RequestFrame.encode({ id: 2, action: "c d", input: [] })]);
    const chunks = [bytes.subarray(0, 5), bytes.subarray(5, 30), bytes.subarray(30)];
    const frames = await Effect.runPromise(Stream.runCollect(splitFrames(Stream.fromIterable(chunks))));
    expect(frames.map((frame) => Result.getOrThrow(RequestFrame.decode(frame)).id)).toEqual([1, 2]);
  });

  test("pass a frame of the largest size and refuse a longer run of bytes without a line feed", async () => {
    const largest = new Uint8Array(maxFrameBytes).fill(0x20);
    largest[maxFrameBytes - 1] = 0x0a;
    const split = (chunks: readonly Uint8Array[]) => Effect.runPromise(Effect.result(Stream.runCollect(splitFrames(Stream.fromIterable(chunks)))));
    const passed = await split([largest.subarray(0, 7), largest.subarray(7)]);
    const refused = await split([new Uint8Array(maxFrameBytes).fill(0x20), new Uint8Array(1).fill(0x20)]);
    expect(Result.isSuccess(passed) && passed.success.map((frame) => frame.length)).toEqual([maxFrameBytes]);
    expect(Result.isFailure(refused) && refused.failure._tag).toBe("FrameInvalid");
  });

  test("refuse one chunk that holds a frame longer than the largest size", async () => {
    const chunk = new Uint8Array([...RequestFrame.encode({ id: 1, action: "a b", input: 1 }), ...new Uint8Array(maxFrameBytes + 1).fill(0x20)]);
    chunk[chunk.length - 1] = 0x0a;
    const refused = await Effect.runPromise(Effect.result(Stream.runCollect(splitFrames(Stream.make(chunk)))));
    expect(Result.isFailure(refused) && refused.failure._tag).toBe("FrameInvalid");
  });

  test("keep an unfinished frame across empty chunks", async () => {
    const bytes = RequestFrame.encode({ id: 1, action: "a b", input: 1 });
    const empty = Array.from({ length: 1000 }, () => new Uint8Array(0));
    const chunks = [...empty, bytes.subarray(0, 5), ...empty, bytes.subarray(5), ...empty];
    const frames = await Effect.runPromise(Stream.runCollect(splitFrames(Stream.fromIterable(chunks))));
    expect(frames.map((frame) => Result.getOrThrow(RequestFrame.decode(frame)))).toEqual([{ id: 1, action: "a b", input: 1 }]);
  });
});

describe("the requester", () => {
  test("routes two responses in reverse order to their requests", async () => {
    const outputs = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const request = yield* makeRequester(engine.transport);
        const first = yield* Effect.forkChild(request("settings show", {}));
        const second = yield* Effect.forkChild(request("status show", {}));
        const [a, b] = [yield* engine.received, yield* engine.received];
        yield* engine.reply({ id: b.id, ok: true, output: b.action });
        yield* engine.reply({ id: a.id, ok: true, output: a.action });
        return [yield* Fiber.join(first), yield* Fiber.join(second)];
      }),
    );
    expect(outputs).toEqual(["settings show", "status show"]);
  });

  test("returns an error of the catalog as a typed failure", async () => {
    const error = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const request = yield* makeRequester(engine.transport);
        const call = yield* Effect.forkChild(Effect.flip(request("settings set", { autostart: true })));
        const sent = yield* engine.received;
        yield* engine.reply({ id: sent.id, ok: false, error: { _tag: "GrantDenied" } });
        return yield* Fiber.join(call);
      }),
    );
    expect(error).toEqual({ _tag: "GrantDenied" });
  });

  test("reports a lost reply as an unknown outcome when the stream ends", async () => {
    const error = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const request = yield* makeRequester(engine.transport);
        const call = yield* Effect.forkChild(Effect.flip(request("settings set", { autostart: true })));
        yield* engine.received;
        yield* engine.close;
        return yield* Fiber.join(call);
      }),
    );
    expect(error).toEqual({ _tag: "OutcomeUnknown" });
  });

  test("sends nothing once the stream has ended", async () => {
    let sends = 0;
    const error = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const request = yield* makeRequester({
          send: (frame) => {
            sends += 1;
            return engine.transport.send(frame);
          },
          receive: engine.transport.receive,
        });
        const call = yield* Effect.forkChild(Effect.flip(request("settings show", {})));
        yield* engine.received;
        yield* engine.close;
        yield* Fiber.join(call);
        return yield* Effect.flip(request("settings set", { autostart: true }));
      }),
    );
    expect({ error, sends }).toEqual({ error: { _tag: "OutcomeUnknown" }, sends: 1 });
  });

  test("reports an unknown outcome when the stream ends while a send that nobody can interrupt hangs", async () => {
    const error = await run(
      Effect.gen(function* () {
        const replies = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const request = yield* makeRequester({
          send: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.uninterruptible),
          receive: Stream.fromQueue(replies),
        });
        const call = yield* Effect.forkChild(Effect.flip(request("settings set", { autostart: true })));
        yield* Deferred.await(started);
        yield* Queue.end(replies);
        const failure = yield* Fiber.join(call);
        yield* Deferred.succeed(release, undefined);
        return failure;
      }),
    );
    expect(error).toEqual({ _tag: "OutcomeUnknown" });
  });

  test("reports an unknown outcome when its scope closes while a send that nobody can interrupt hangs", async () => {
    const errors = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const scope = yield* Scope.make();
        const request = yield* makeRequester({
          send: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.uninterruptible),
          receive: engine.transport.receive,
        }).pipe(Scope.provide(scope));
        const call = yield* Effect.forkChild(Effect.flip(request("settings set", { autostart: true })));
        yield* Deferred.await(started);
        const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        const waiting = yield* Fiber.join(call);
        const late = yield* Effect.flip(request("settings show", {}));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(closing);
        return [waiting, late];
      }),
    );
    expect(errors).toEqual([{ _tag: "OutcomeUnknown" }, { _tag: "OutcomeUnknown" }]);
  });

  test("reports an unknown outcome when a send interrupts itself", async () => {
    const error = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const request = yield* makeRequester({ send: () => Effect.interrupt, receive: engine.transport.receive });
        return yield* Effect.flip(request("settings show", {}));
      }),
    );
    expect(error).toEqual({ _tag: "OutcomeUnknown" });
  });

  test("stops a send that waits for room when its caller stops", async () => {
    const left = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const wire = yield* Queue.bounded<Uint8Array>(1);
        yield* Queue.offer(wire, new Uint8Array([0xff]));
        const waiting = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const request = yield* makeRequester({
          send: (frame) =>
            Deferred.succeed(waiting, undefined).pipe(
              Effect.andThen(Queue.offer(wire, frame)),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
              Effect.asVoid,
            ),
          receive: engine.transport.receive,
        });
        const call = yield* Effect.forkChild(request("settings set", { autostart: true }));
        yield* Deferred.await(waiting);
        yield* Fiber.interrupt(call);
        yield* Deferred.await(stopped);
        yield* Queue.take(wire);
        return yield* Queue.size(wire);
      }),
    );
    expect(left).toBe(0);
  });

  test("lets a send that nobody can interrupt finish its frame when its caller stops", async () => {
    const sent = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const request = yield* makeRequester({
          send: (frame) =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate)), Effect.andThen(engine.transport.send(frame)), Effect.uninterruptible),
          receive: engine.transport.receive,
        });
        const call = yield* Effect.forkChild(request("settings set", { autostart: true }));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(call);
        yield* Deferred.succeed(gate, undefined);
        return yield* engine.received;
      }),
    );
    expect(sent).toEqual({ id: 0, action: "settings set", input: { autostart: true } });
  });

  test("fails the request with the defect of its send", async () => {
    const exit = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const request = yield* makeRequester({ send: () => Effect.die("the pipe broke"), receive: engine.transport.receive });
        return yield* Effect.exit(request("settings show", {}));
      }),
    );
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe("the pipe broke");
  });

  test("finishes a send before it returns a reply that arrived first", async () => {
    const events: string[] = [];
    const note = (event: string) => Effect.sync(() => events.push(event));
    const output = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const gate = yield* Deferred.make<void>();
        const request = yield* makeRequester({
          send: (frame) => {
            const { action } = Result.getOrThrow(RequestFrame.decode(frame));
            return engine.transport.send(frame).pipe(
              Effect.andThen(action === "settings set" ? Deferred.await(gate) : Effect.void),
              Effect.andThen(note(`sent ${action}`)),
            );
          },
          receive: engine.transport.receive,
        });
        const slow = yield* Effect.forkChild(request("settings set", { autostart: true }).pipe(Effect.tap(() => note("answered settings set"))));
        const first = yield* engine.received;
        yield* engine.reply({ id: first.id, ok: true, output: { autostart: true } });
        const fast = yield* Effect.forkChild(request("settings show", {}));
        const second = yield* engine.received;
        yield* engine.reply({ id: second.id, ok: true, output: {} });
        yield* Fiber.join(fast);
        yield* Deferred.succeed(gate, undefined);
        return yield* Fiber.join(slow);
      }),
    );
    expect(output).toEqual({ autostart: true });
    expect(events).toEqual(["sent settings show", "sent settings set", "answered settings set"]);
  });

  test("reports an unknown outcome when a frame longer than the largest size arrives", async () => {
    const error = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const request = yield* makeRequester(engine.transport);
        const call = yield* Effect.forkChild(Effect.flip(request("settings set", { autostart: true })));
        yield* engine.received;
        yield* engine.replyBytes(new Uint8Array(maxFrameBytes + 1).fill(0x20));
        return yield* Fiber.join(call);
      }),
    );
    expect(error).toEqual({ _tag: "OutcomeUnknown" });
  });

  test("reports an unknown outcome when a frame it cannot read arrives", async () => {
    const error = await run(
      Effect.gen(function* () {
        const engine = yield* fakeEngine;
        const request = yield* makeRequester(engine.transport);
        const call = yield* Effect.forkChild(Effect.flip(request("settings set", { autostart: true })));
        yield* engine.received;
        yield* engine.replyBytes(encoder.encode("garbage\n"));
        return yield* Fiber.join(call);
      }),
    );
    expect(error).toEqual({ _tag: "OutcomeUnknown" });
  });
});
