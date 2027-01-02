import { expect, test } from "bun:test";
import { type PostRequest, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { Effect, Fiber } from "effect";
import { address, at, created, decodeMessage } from "../../test/bridge/changes.ts";
import { batch, current, inOneLife } from "../../test/bridge/intake-desk.ts";

const thread = decodeMessage({ id: "x", thread: address("garden"), timestamp: at("10:00"), contentState: "normal", author: { id: "me", isSelf: true }, text: "x", mentions: [], attachments: [] }).thread;
const text = "An invented sentence of a usual length for a chat. ".repeat(4);
const post = (id: string): PostRequest => ({ id: WriteRequestId.make(id), thread, content: { text } });
const at95 = (times: ReadonlyArray<number>, share: number) => times.toSorted((a, b) => a - b)[Math.floor(times.length * share)] ?? 0;
const say = (times: ReadonlyArray<number>) => `${times.length} posts, median ${at95(times, 0.5).toFixed(2)} ms, p95 ${at95(times, 0.95).toFixed(2)} ms, longest ${Math.max(...times).toFixed(2)} ms`;
const pause = Effect.promise(() => new Promise((done) => setTimeout(done, 2)));

test("the time of a post", async () => {
  const { alone, beside, whole } = await inOneLife((life) =>
    Effect.gen(function* () {
      const timed = (id: string) =>
        Effect.gen(function* () {
          const start = performance.now();
          yield* life.intake.posts(post(id), current);
          return performance.now() - start;
        });
      const alone: Array<number> = [];
      for (let index = 0; index < 1_000; index += 1) alone.push(yield* timed(`a${index}`));
      const many = Array.from({ length: 2_500 }, (_, index) => created(decodeMessage({ id: `m${index}`, thread: address("yard"), timestamp: at("10:00"), contentState: "normal", author: { id: "bo", isSelf: false }, text: `${text} ${index}`, mentions: [], attachments: [] })));
      const start = performance.now();
      const taking = yield* Effect.forkChild(Effect.map(life.takes(batch(many)), () => performance.now() - start));
      const beside: Array<number> = [];
      while (taking.pollUnsafe() === undefined) {
        beside.push(yield* timed(`b${beside.length}`));
        yield* pause;
      }
      return { alone, beside, whole: yield* Fiber.join(taking) };
    }),
  );
  console.log(`${process.platform}: alone ${say(alone)}`);
  console.log(`${process.platform}: beside 2,500 changes that took ${whole.toFixed(0)} ms, ${say(beside)}`);
  expect(at95(alone, 0.95)).toBeLessThan(50);
}, 240_000);
