import { heapStats } from "bun:jsc";
import { Effect, Stream } from "effect";
import { frameBudget, nulFrames } from "../framing.ts";

const mebibyte = 1024 * 1024;
const [start, end] = ['{"method":"Network.requestWillBeSent","params":{"value":"', `"},"sessionId":"${"0123456789ABCDEF".repeat(2)}"}\0`].map((text) => new TextEncoder().encode(text));
if (start === undefined || end === undefined) throw new Error("The frame has no edges.");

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

let skipped = 0;
measured();
await Effect.runPromise(Stream.fromIterable(frames(), { chunkSize: 1 }).pipe(nulFrames(frameBudget), Stream.runForEach((frame) => Effect.sync(() => void (skipped += "skipped" in frame ? 1 : 0)))));

const [before = 0, ...during] = held;
console.log(JSON.stringify({ skipped, held: Math.max(...during) - before }));
