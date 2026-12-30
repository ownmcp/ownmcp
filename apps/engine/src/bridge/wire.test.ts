import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { limits } from "./limits.ts";
import { type BrokenReason, encodeFrame, FromEngine, FromWorker, makeDecoder } from "./wire.ts";

const start: FromEngine = {
  _tag: "Start",
  id: "chat",
  root: "/tree",
  placements: ["node_modules/app"],
  binding: { account: "a", route: "r", generation: 1 },
  folders: { directory: "/private", assets: "/assets" },
  lockMillis: 10,
  wasm: [{ placement: "node_modules/app", member: "a.wasm", size: 3 }],
};
const piece: FromEngine = { _tag: "Piece", bytes: Uint8Array.of(0, 255, 123) };
const end: FromEngine = { _tag: "End" };

const framed = (text: string, tail = "", size = 4 + text.length + tail.length, textSize = text.length) => {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(textSize, 4);
  return Buffer.concat([header, Buffer.from(text), Buffer.from(tail)]);
};

const readAll = (bytes: Uint8Array, chunk = bytes.length) => {
  const { push, end: finish } = makeDecoder(FromEngine);
  const read: FromEngine[] = [];
  for (let from = 0; from < bytes.length; from += chunk) {
    const pushed = push(bytes.subarray(from, from + chunk));
    if (Result.isFailure(pushed)) return pushed.failure.reason;
    read.push(...pushed.success);
  }
  const finished = finish();
  return Result.isFailure(finished) ? finished.failure.reason : read;
};

describe("the frames between the engine and a worker", () => {
  test.each([1, 7, 1_000_000])("arrive whole and in order in chunks of %d bytes", (chunk) => {
    expect(readAll(Buffer.concat([start, piece, end].map(encodeFrame)), chunk)).toEqual([start, piece, end]);
  });

  test("hold a piece of the largest size", () => {
    const large: FromEngine = { _tag: "Piece", bytes: new Uint8Array(limits.pieceBytes).fill(7) };
    expect(readAll(encodeFrame(large), 65_536)).toEqual([large]);
  });

  const cases: readonly (readonly [string, Uint8Array, BrokenReason])[] = [
    ["a text of a library", Buffer.from("hello"), "too large"],
    ["one byte above the limit", framed("", "", limits.frameBytes + 1).subarray(0, 4), "too large"],
    ["a length without room for a message", framed("", "", 3), "malformed"],
    ["a message longer than its frame", framed('{"_tag":"End"}', "", undefined, 99), "malformed"],
    ["a text that is no JSON", framed("{"), "malformed"],
    ["an unknown message", framed('{"_tag":"Other"}'), "malformed"],
    ["an unknown field", framed('{"_tag":"End","more":1}'), "malformed"],
    ["bytes after a message without bytes", framed('{"_tag":"End"}', "x"), "malformed"],
    ["a message of the other direction", encodeFrame({ _tag: "Ready" }), "malformed"],
    ["an end inside a frame", encodeFrame(end).subarray(0, 9), "cut off"],
  ];
  test.each(cases)("%s is a broken frame", (_, bytes, reason) => {
    expect(readAll(bytes)).toBe(reason);
  });

  test("a failure of a worker holds one of the fixed reasons", () => {
    const { push } = makeDecoder(FromWorker);
    expect([push(framed('{"_tag":"Failed","reason":"library"}')), push(framed('{"_tag":"Failed","reason":"a text of a library"}'))].map(Result.isSuccess)).toEqual([true, false]);
  });
});
