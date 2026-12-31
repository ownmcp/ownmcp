import { heapStats } from "bun:jsc";
import { describe, expect, test } from "bun:test";
import { Effect, Stream } from "effect";
import { frameBudget, nulFrames } from "./framing.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

const framesOf = (budget: number, chunks: ReadonlyArray<string>) => {
  const frames: Array<unknown> = [];
  return Effect.runPromise(
    Stream.fromIterable(chunks.map(bytes)).pipe(
      nulFrames(budget),
      Stream.runForEach((frame) => Effect.sync(() => void frames.push(frame instanceof Uint8Array ? new TextDecoder().decode(frame) : frame))),
      Effect.match({ onFailure: (failure) => ({ frames, failed: failure.budget }), onSuccess: () => ({ frames }) }),
    ),
  );
};

const session = "0123456789ABCDEF".repeat(2);

const posing = `","sessionId":"${"A".repeat(32)}"}`;

const large = "é".repeat(4096);

const answer = (id: number, value: string) => JSON.stringify({ id, result: { value }, sessionId: session });

const event = (method: string, value: string) => JSON.stringify({ method, params: { value }, sessionId: session });

const mark = (method: string) => ({ method, sessionId: session, skipped: true });

const cutAt = (text: string, size: number) => Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, (index + 1) * size));

describe("NUL framing", () => {
  test("joins short reads into frames and keeps an unfinished tail for the next read", async () => {
    expect(await framesOf(16, ['{"id"', ':1}\0{"id":2}', "\0{"])).toEqual({ frames: ['{"id":1}', '{"id":2}'] });
  });

  test("a frame of exactly the budget passes and one byte more fails, also while it is still unfinished", async () => {
    expect(await Promise.all([framesOf(8, ["12345678\0"]), framesOf(8, ["123456789\0"]), framesOf(8, ["1234", "56789"])])).toEqual([{ frames: ["12345678"] }, { frames: [], failed: 8 }, { frames: [], failed: 8 }]);
  });

  test.each([1, 7, 1000, 1_000_000])("names a skipped answer and the skipped events of a page and its network, and gives the frames around them, in reads of %d characters", async (size) => {
    const sent = [answer(1, "a"), answer(2, large), answer(3, "b"), event("Network.requestWillBeSent", large), event("Page.frameNavigated", large), event("Page.loadEventFired", "c"), event("Preload.ruleSetUpdated", large)];
    expect(await framesOf(2048, cutAt(sent.map((frame) => `${frame}\0`).join(""), size))).toEqual({
      frames: [sent[0], { id: 2 }, sent[2], mark("Network.requestWillBeSent"), mark("Page.frameNavigated"), sent[5], mark("Preload.ruleSetUpdated")],
    });
  });

  test.each([
    ["the name of its request, which stands first", { requestId: "366.7", value: large }, { requestId: "366.7" }],
    ["no name that stands behind another field", { value: "a", requestId: "366.7", rest: large }, {}],
  ])("a skipped event keeps %s", async (_, params, named) => {
    const method = "Network.requestWillBeSent";
    expect(await framesOf(2048, [`${JSON.stringify({ method, params, sessionId: session })}\0`])).toEqual({ frames: [{ ...mark(method), ...named }] });
  });

  test("takes no field from the text of a page", async () => {
    const text = `${large}${posing}`;
    const nested = JSON.stringify({ method: "Network.responseReceived", params: { sessionId: "B".repeat(32) }, sessionId: session });
    const unnamed = JSON.stringify({ method: "Network.responseReceived", params: { value: large, sessionId: "B".repeat(32) } });
    expect(await framesOf(2048, [`${event("Network.requestWillBeSent", text)}\0${answer(4, text)}\0${nested}\0`])).toEqual({ frames: [mark("Network.requestWillBeSent"), { id: 4 }, nested] });
    expect(await Promise.all([unnamed, JSON.stringify({ method: "Network.responseReceived", params: { value: text } })].map((frame) => framesOf(2048, [`${frame}\0`])))).toEqual([{ frames: [], failed: 2048 }, { frames: [], failed: 2048 }]);
  });

  test.each([
    ["a target event", event("Target.targetDestroyed", large)],
    ["an inspector event", event("Inspector.detached", large)],
    ["another order of the fields", JSON.stringify({ result: large, id: 1 })],
    ["a beginning with a space", ` ${answer(1, large)}`],
    ["a method that only begins like one", event("Networks.requestWillBeSent", large)],
    ["a method that only ends like one", event("Target.Page.frameNavigated", large)],
    ["no message at all", large],
  ])("fails on %s over the budget before it ends, and gives the frames before it", async (_, frame) => {
    expect(await framesOf(2048, [`${answer(1, "a")}\0${frame.slice(0, 4000)}`])).toEqual({ frames: [answer(1, "a")], failed: 2048 });
  });

  test("keeps no bytes of the frames it skips", async () => {
    const mebibyte = 1024 * 1024;
    const [start = bytes(""), end = bytes("")] = `${event("Network.requestWillBeSent", "|")}\0`.split("|").map(bytes);
    const held: Array<number> = [];
    const measured = () => {
      Bun.gc(true);
      held.push(heapStats().extraMemorySize);
    };
    const frames = function* () {
      for (let frame = 0; frame < 12; frame += 1) {
        yield start;
        for (let part = 0; part < 40; part += 1) yield new Uint8Array(mebibyte).fill(120);
        measured();
        yield end;
      }
    };
    let marks = 0;
    measured();
    await Effect.runPromise(Stream.fromIterable(frames(), { chunkSize: 1 }).pipe(nulFrames(frameBudget), Stream.runForEach((frame) => Effect.sync(() => void (marks += "skipped" in frame ? 1 : 0)))));
    const [before = 0, ...during] = held;
    expect(marks).toBe(12);
    expect(Math.max(...during) - before).toBeLessThan(8 * mebibyte);
  }, 120_000);
});
