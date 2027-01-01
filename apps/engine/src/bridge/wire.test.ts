import { describe, expect, test } from "bun:test";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { inspect } from "node:util";
import { Redacted, Result } from "effect";
import { limits } from "./limits.ts";
import { type BrokenReason, engineFrame, FromEngine, FromWorker, makeDecoder, workerFrame } from "./wire.ts";

const start: FromEngine = {
  _tag: "Start",
  id: "chat",
  root: "/tree",
  placements: ["node_modules/app"],
  purpose: { _tag: "Connect", binding: { account: "a", route: RouteId.make("r"), generation: 1 }, folders: { directory: "/private", assets: "/assets" }, steps: [], lockMillis: 10, checkpoints: [{ scope: "account", epoch: "first", after: null, value: "17" }] },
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
    expect(readAll(Buffer.concat([start, piece, end].map(engineFrame)), chunk)).toEqual([start, piece, end]);
  });

  test("carry a value above the size of a frame in several frames", () => {
    const large: FromEngine = { _tag: "Values", ask: 1, entries: [], bytes: new Uint8Array(3 * limits.frameBytes + 1).fill(7) };
    expect(readAll(engineFrame(large), 65_536)).toEqual([large]);
  });

  test("carry a value without bytes as one with zero bytes", () => {
    const empty: FromEngine = { _tag: "Values", ask: 1, entries: [], bytes: new Uint8Array(0) };
    expect(readAll(engineFrame(empty))).toEqual([empty]);
  });

  test("refuse a value above the limit before it is sent", () => {
    expect(() => engineFrame({ _tag: "Piece", bytes: new Uint8Array(limits.messageBytes) })).toThrow();
  });

  const answer = (offer: number): FromEngine => ({ _tag: "Answered", offer, answer: { _tag: "Values", values: { password: Redacted.make("canary-value") } } });

  test("carry the value of a person, which no print of the frame shows", () => {
    const read = readAll(engineFrame(answer(1)));
    const [frame] = typeof read === "string" ? [] : read;
    const value = frame?._tag === "Answered" && frame.answer._tag === "Values" ? frame.answer.values["password"] : undefined;
    expect({ value: value && Redacted.value(value), shown: `${inspect(read, { depth: 9 })}${JSON.stringify(read)}`.includes("canary") }).toEqual({ value: "canary-value", shown: false });
  });

  test("name no byte of a broken frame that has a value", () => {
    const whole = engineFrame(answer(1));
    const pushes = [Buffer.from(whole).fill("!", whole.length - 1), Buffer.from(Buffer.from(whole).toString("latin1").replace('"offer":1', '"offer":x'), "latin1")].map((bytes) => makeDecoder(FromEngine).push(bytes));
    expect({ reasons: pushes.map((pushed) => Result.isFailure(pushed) && pushed.failure.reason), shown: pushes.some((pushed) => `${inspect(pushed, { depth: 9 })}${JSON.stringify(pushed)}`.includes("canary")) }).toEqual({ reasons: ["malformed", "malformed"], shown: false });
  });

  const cases: readonly (readonly [string, Uint8Array, BrokenReason])[] = [
    ["a text of a library", Buffer.from("hello"), "too large"],
    ["one byte above the limit", framed("", "", limits.frameBytes + 1).subarray(0, 4), "too large"],
    ["a length without room for a message", framed("", "", 3), "malformed"],
    ["a message longer than its frame", framed('{"_tag":"End"}', "", undefined, 99), "malformed"],
    ["a text that is no JSON", framed("{"), "malformed"],
    ["an empty frame before the last one of a value", Buffer.concat([Buffer.from([0x80, 0, 0, 0]), engineFrame(end)]), "malformed"],
    ["an unknown message", framed('{"_tag":"Other"}'), "malformed"],
    ["an unknown field", framed('{"_tag":"End","more":1}'), "malformed"],
    ["bytes after a message without bytes", framed('{"_tag":"End"}', "x"), "malformed"],
    ["a message of the other direction", workerFrame({ _tag: "Ended" }), "malformed"],
    ["an end between two frames of one value", engineFrame({ _tag: "Piece", bytes: new Uint8Array(limits.frameBytes) }).subarray(0, 4 + limits.frameBytes), "cut off"],
    ["an end inside a frame", engineFrame(end).subarray(0, 9), "cut off"],
  ];
  test.each(cases)("%s is a broken frame", (_, bytes, reason) => {
    expect(readAll(bytes)).toBe(reason);
  });

  test("a failure of a worker holds one of the fixed reasons", () => {
    const { push } = makeDecoder(FromWorker);
    expect([push(framed('{"_tag":"Failed","reason":"library"}')), push(framed('{"_tag":"Failed","reason":"a text of a library"}'))].map(Result.isSuccess)).toEqual([true, false]);
  });

  test.each([
    ["https://school.invented.example/login", true],
    ["schoolapp://token=canary", false],
    ["file:///canary", false],
  ])("an offer of the page %s is read: %p", (address, isRead) => {
    const offer = { _tag: "Offer", offer: 1, step: { _tag: "Browser", place: { device: "this_device", destination: "School", action: "Sign in", outcome: "Signed in" }, address, scheme: "schoolapp" } };
    const pushed = makeDecoder(FromWorker).push(framed(JSON.stringify(offer)));
    expect({ isRead: Result.isSuccess(pushed), shown: `${inspect(pushed, { depth: 9 })}${JSON.stringify(pushed)}`.includes("canary") }).toEqual({ isRead, shown: false });
  });
});
