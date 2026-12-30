import { describe, expect, test } from "bun:test";
import { createContext, runInContext } from "node:vm";
import { Effect, Result, Stream } from "effect";
import {
  cut,
  decode,
  decodeValue,
  departureOf,
  encode,
  type Envelope,
  frame,
  frames,
  isPart,
  maxFrameBytes,
  maxMessageBytes,
  type Message,
  newGeneration,
  openDesktopPort,
  openExtensionPort,
  openReceiver,
  type OutcomeOnceDocumentPortHasRequest,
  type OutcomeOnlyBeforeDocumentPortHasRequest,
  outcomeWhenDocumentPortCloses,
  parse,
  type Part,
  type Received,
  type RequestOutcome,
  type Side,
  type ToDesktop,
  type ToExtension,
} from "./companion.ts";

const generation = "0123456789abcdef0123456789abcdef";
const earlier = "f".repeat(32);
const toDesktop = { version: 1, direction: "toDesktop", generation } as const;
const toExtension = { version: 1, direction: "toExtension", generation } as const;
const sides = ["desktop", "extension"] as const;

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const outcomes: ReadonlyArray<RequestOutcome> = [
  { kind: "ready", document: "D1" },
  { kind: "originDenied" },
  { kind: "cookieMissing", cookie: "csrf", header: "x-csrf" },
  { kind: "headerRefused", header: "x-token" },
  { kind: "expired" },
  { kind: "noDocument" },
  { kind: "documentGone" },
  { kind: "reply", document: "D1", status: 200, headers: { "content-type": "text/plain" }, body: base64(new TextEncoder().encode("grüße")) },
  { kind: "redirected" },
  { kind: "bodyTooLarge" },
  { kind: "timeout" },
  { kind: "failed" },
];

const answered = (outcome: RequestOutcome, id = 7): ToDesktop => ({ ...toDesktop, tag: "request", kind: "answer", id, outcome });

const request: Extract<ToExtension, { tag: "request" }> = {
  ...toExtension,
  tag: "request",
  kind: "call",
  id: 7,
  origin: "https://site.example",
  document: "D1",
  method: "POST",
  url: "https://site.example/items",
  headers: { accept: "application/json" },
  cookieHeaders: { "x-csrf": { cookie: "csrf", transform: "unquote" } },
  body: base64(new Uint8Array([0, 255, 128])),
  ceiling: 786_432,
  timeLimit: 30_000,
  notAfter: 1_800_000_000_000,
  send: true,
};

const recordStart: ToDesktop = { ...toDesktop, tag: "recordStart", kind: "call", id: 3, recording: "R1", origin: "https://site.example" };

const recordFrame: Extract<ToDesktop, { tag: "recordFrame" }> = {
  ...toDesktop,
  tag: "recordFrame",
  kind: "note",
  recording: "R1",
  sequence: 0,
  method: "Network.responseReceived",
  params: { requestId: "1.2", nested: [1, null, { deep: true }] },
  body: base64(new Uint8Array([1])),
};

const fromExtension: ReadonlyArray<ToDesktop> = [
  { ...toDesktop, tag: "status", kind: "note", serves: ["status", "request", "streamStart"] },
  { ...toDesktop, tag: "grantOrigin", kind: "note", origin: "https://site.example", granted: false },
  ...outcomes.map((outcome) => answered(outcome)),
  recordStart,
  recordFrame,
  { ...toDesktop, tag: "recordStop", kind: "call", id: 4, recording: "R1" },
];

const { document: _document, body: _body, notAfter: _notAfter, ...barest } = request;

const fromDesktop: ReadonlyArray<ToExtension> = [
  { ...toExtension, tag: "status", kind: "note", serves: ["status", "recordStart"], engine: "ready" },
  { ...toExtension, tag: "status", kind: "note", serves: [], engine: "unavailable" },
  request,
  barest,
  { ...toExtension, tag: "recordStart", kind: "answer", id: 3, outcome: { kind: "started" } },
  { ...toExtension, tag: "recordStart", kind: "answer", id: 3, outcome: { kind: "refused", reason: "unavailable" } },
  { ...toExtension, tag: "recordStop", kind: "answer", id: 4, outcome: { kind: "saved" } },
  { ...toExtension, tag: "recordStop", kind: "answer", id: 4, outcome: { kind: "lost", reason: "full" } },
];

const receiverOf = (message: Message): Side => (message.direction === "toDesktop" ? "desktop" : "extension");

const other = (side: Side): Side => (side === "desktop" ? "extension" : "desktop");

const refused = (result: Result.Result<unknown, object>): unknown => (Result.isFailure(result) ? JSON.parse(JSON.stringify(result.failure)) : { accepted: true });

const got = <A>(result: Result.Result<A, object>): A => {
  expect(refused(result)).toEqual({ accepted: true });
  return Result.getOrThrow(result);
};

const parted = (message: Message, limit: number, transfer: number) =>
  got(cut(message, limit, transfer)).map((envelope): Part => {
    if (envelope.kind !== "part") throw new Error("the message went whole");
    return envelope;
  });

const arrival = <S extends Side>(side: S, of = generation) => {
  const receiver = openReceiver(side, of);
  return (value: unknown): Received[S] | undefined => {
    if (!isPart(value)) return got(decodeValue(side, value));
    const whole = got(receiver.take(value));
    return whole === undefined ? undefined : got(decode(side, whole));
  };
};

const through = (message: Message, limit: number) => {
  const envelopes = got(cut(message, limit, 1));
  const arrive = arrival(receiverOf(message));
  return { sizes: envelopes.map((envelope) => bytesOf(envelope).length), arrived: envelopes.map((envelope) => arrive(JSON.parse(JSON.stringify(envelope)))) };
};

const filled = (text: string) => ({
  toDesktop: { ...recordFrame, params: { text } } satisfies ToDesktop,
  toExtension: { ...request, headers: { text } } satisfies ToExtension,
});

const sized = (direction: "toDesktop" | "toExtension", size: number, character: string): Message => {
  const room = size - bytesOf(filled("")[direction]).length;
  const width = new TextEncoder().encode(character).length;
  return filled(character.repeat(Math.floor(room / width)) + "a".repeat(room % width))[direction];
};

const lengthPrefix = (length: number) => new Uint8Array(new Uint32Array([length]).buffer);

const readFrames = async (limit: number, chunks: Iterable<Uint8Array>) => {
  const read: Array<Uint8Array> = [];
  const outcome = await Effect.runPromise(Effect.result(Stream.runForEach(Stream.fromIterable(chunks, { chunkSize: 1 }).pipe(frames(limit)), (bytes) => Effect.sync(() => void read.push(bytes)))));
  return { read, ended: refused(outcome) };
};

const joined = (pieces: ReadonlyArray<Uint8Array>) => new Uint8Array(Buffer.concat(pieces));

describe("messages", () => {
  test("each message arrives equal on its side, as bytes and as a finished value", () => {
    for (const message of [...fromExtension, ...fromDesktop]) {
      const bytes = got(encode(message));
      expect(got(decode(receiverOf(message), bytes))).toEqual(message);
      expect(got(decodeValue(receiverOf(message), JSON.parse(new TextDecoder().decode(bytes))))).toEqual(message);
    }
  });

  test("each message is refused on the side that sent it", () => {
    for (const message of [...fromExtension, ...fromDesktop])
      expect({ tag: message.tag, refused: refused(decode(other(receiverOf(message)), bytesOf(message))) }).toEqual({ tag: message.tag, refused: { _tag: "DirectionWrong" } });
  });

  test("recordStart is refused at the extension whatever direction it names", () => {
    for (const direction of ["toDesktop", "toExtension", "sideways"]) expect(refused(decode("extension", bytesOf({ ...recordStart, direction })))).toEqual({ _tag: "DirectionWrong" });
  });

  test("another version is refused with both numbers before anything else is read", () => {
    for (const side of sides)
      for (const version of [2, 0])
        for (const tag of ["status", "tomorrow"])
          expect(refused(decode(side, bytesOf({ version, direction: "sideways", generation, tag, kind: 9 })))).toEqual({ _tag: "VersionUnknown", known: 1, received: version, generation });
  });

  test("a first message of version 2 names the generation under which the desktop side answers", () => {
    const first = decode("desktop", bytesOf({ version: 2, direction: "toDesktop", generation, tag: "hello" }));
    expect(refused(first)).toEqual({ _tag: "VersionUnknown", known: 1, received: 2, generation });
    if (!Result.isFailure(first) || first.failure._tag !== "VersionUnknown" || first.failure.generation === undefined) throw new Error("no generation to answer under");
    const answer: ToExtension = { version: 1, direction: "toExtension", generation: first.failure.generation, tag: "status", kind: "note", serves: ["status"], engine: "ready" };
    const read = got(decode("extension", got(encode(answer))));
    expect(got(openExtensionPort(generation).accept(read))).toEqual(answer);
    for (const malformed of ["short", generation.toUpperCase(), 5]) expect(refused(decode("desktop", bytesOf({ version: 2, generation: malformed })))).toEqual({ _tag: "VersionUnknown", known: 1, received: 2 });
  });

  test("an unknown tag is refused alone and the next message arrives", () => {
    const port = openDesktopPort();
    const receive = (value: unknown) => Result.flatMap(decode("desktop", bytesOf(value)), port.accept);
    expect(Result.isSuccess(receive(fromExtension[0]))).toBe(true);
    expect(refused(receive({ ...toDesktop, tag: "streamStart", kind: "call", id: 1 }))).toEqual({ _tag: "TagUnknown" });
    expect(got(receive(recordStart))).toEqual(recordStart);
  });

  test("a field that this version does not know is left out", () => {
    const outcome = { kind: "redirected" } as const;
    expect(got(decode("desktop", bytesOf({ ...answered(outcome), later: 1, outcome: { ...outcome, later: 1 } })))).toEqual(answered(outcome));
    expect(got(decode("extension", bytesOf({ ...request, later: { a: 1 } })))).toEqual(request);
  });

  test("a body of 8,388,608 bytes passes and one byte more is refused, in both directions", () => {
    const whole = base64(new Uint8Array(8_388_608));
    const over = base64(new Uint8Array(8_388_609));
    expect(over.length).toBe(whole.length);
    const carriers = [(body: string): Message => ({ ...request, body }), (body: string): Message => ({ ...recordFrame, body }), (body: string) => answered({ kind: "reply", document: "D1", status: 200, headers: {}, body })];
    for (const carry of carriers) {
      const side = receiverOf(carry(""));
      expect(got(decode(side, got(encode(carry(whole))))) as Message).toEqual(carry(whole));
      expect(refused(encode(carry(over)))).toEqual({ _tag: "BodyTooLarge", limit: 8_388_608 });
      expect(refused(decode(side, bytesOf(carry(over))))).toEqual({ _tag: "BodyTooLarge", limit: 8_388_608 });
    }
  });

  test("a body that is not padded Base64 is refused by the name of its field", () => {
    for (const body of ["QQ", "Q-__", "QQ==\n", "plain text"]) expect(refused(decode("extension", bytesOf({ ...request, body })))).toEqual({ _tag: "MessageInvalid", field: "body" });
  });

  test("invalid UTF-8 is refused before the JSON is read", () => {
    const [before, after] = JSON.stringify(fromExtension[1]).split("site");
    const text = new TextEncoder();
    for (const invalid of [[0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf0, 0x9f, 0x98]]) expect(refused(decode("desktop", joined([text.encode(before), new Uint8Array(invalid), text.encode(after)])))).toEqual({ _tag: "Utf8Invalid" });
    expect(refused(decode("desktop", new Uint8Array([0x7b, 0xff])))).toEqual({ _tag: "Utf8Invalid" });
    expect(refused(decode("desktop", text.encode("{")))).toEqual({ _tag: "JsonInvalid" });
  });

  test("a lone surrogate arrives equal", () => {
    for (const text of ["\ud83d", "a\ude00b", "\ude00\ud83d"]) {
      const message = filled(text.repeat(400)).toDesktop;
      expect(got(decode("desktop", got(encode(message))))).toEqual(message);
      const { arrived } = through(message, 400);
      expect(arrived.length).toBeGreaterThan(1);
      expect(arrived.at(-1)).toEqual(message);
    }
  });

  test("a value that JSON cannot hold is refused at the sender", () => {
    for (const change of [{ timeLimit: Number.NaN }, { id: 0 }, { id: 1.5 }]) expect(refused(encode({ ...request, ...change }))).toEqual({ _tag: "MessageInvalid", field: Object.keys(change)[0] });
    expect(refused(encode({ ...recordFrame, params: { deep: JSON.parse("[".repeat(200_000) + "]".repeat(200_000)) } }))).toEqual({ _tag: "MessageInvalid" });
  });

  test("a failure holds no piece of the message", () => {
    const secret = "Zq7Xv9Kw3Jp5";
    const pieces = Array.from({ length: secret.length - 3 }, (_, start) => secret.slice(start, start + 4));
    const hidden = (value: unknown): unknown => {
      if (typeof value === "string") return secret;
      if (Array.isArray(value)) return value.map(hidden);
      return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([key, field]) => [key, hidden(field)])) : value;
    };
    const structural = new Set(["version", "direction", "generation", "tag", "kind"]);
    const held = (message: Message) => Object.fromEntries(Object.entries(message).map(([key, value]) => [key, structural.has(key) ? value : key === "outcome" ? { ...message, ...Object(hidden(value)), kind: value.kind } : hidden(value)]));
    const failures: Array<unknown> = [];
    const keep = (result: Result.Result<unknown, unknown>) => {
      if (Result.isFailure(result)) failures.push(result.failure);
    };
    for (const message of [...fromExtension, ...fromDesktop]) {
      const fields = held(message);
      for (const key of Object.keys(fields))
        for (const broken of [secret, { [secret]: 5 }, [secret], undefined]) {
          keep(decode(receiverOf(message), bytesOf({ ...fields, [key]: broken })));
          keep(decode(receiverOf(message), bytesOf({ ...fields, version: 2, [key]: broken })));
        }
    }
    for (const field of ["headers", "cookieHeaders"]) keep(decode("extension", bytesOf({ ...request, [field]: { [secret]: { cookie: secret } } })));
    keep(decode("desktop", bytesOf(secret)));
    keep(decode("desktop", new TextEncoder().encode(secret)));
    keep(decode("desktop", joined([new TextEncoder().encode(secret), new Uint8Array([0xff])])));
    const [part] = parted(request, 400, 1);
    for (const key of Object.keys(part ?? {})) for (const broken of [secret, { [secret]: secret }]) keep(openReceiver("extension", generation).take({ ...part, data: secret, [key]: broken }));
    expect(failures.length).toBeGreaterThan(200);
    for (const failure of failures) {
      const shown = `${String(failure)}\n${JSON.stringify(failure)}\n${Bun.inspect(failure)}`;
      expect(pieces.filter((piece) => shown.includes(piece))).toEqual([]);
    }
  });
});

describe("the outcomes of a request", () => {
  test("each outcome tells whether the request may have left the browser", () => {
    expect(outcomes.map((outcome) => [outcome.kind, departureOf(outcome)])).toEqual([
      ["ready", "neverLeft"],
      ["originDenied", "neverLeft"],
      ["cookieMissing", "neverLeft"],
      ["headerRefused", "neverLeft"],
      ["expired", "neverLeft"],
      ["noDocument", "neverLeft"],
      ["documentGone", "neverLeft"],
      ["reply", "mayHaveLeft"],
      ["redirected", "mayHaveLeft"],
      ["bodyTooLarge", "mayHaveLeft"],
      ["timeout", "mayHaveLeft"],
      ["failed", "mayHaveLeft"],
    ]);
  });

  test("a document port that closes after it got the request leaves open whether the request left", () => {
    const before: OutcomeOnlyBeforeDocumentPortHasRequest = outcomeWhenDocumentPortCloses(false);
    const after: OutcomeOnceDocumentPortHasRequest = outcomeWhenDocumentPortCloses(true);
    expect([before, after].map((outcome) => [outcome.kind, departureOf(outcome)])).toEqual([
      ["documentGone", "neverLeft"],
      ["failed", "mayHaveLeft"],
    ]);
  });
});

describe("a port", () => {
  test("delivers a call once, in any order of ids, and each direction counts its own", () => {
    const port = openExtensionPort(generation);
    expect([9, 7, 9, 7, 8].map((id) => refused(port.accept({ ...request, id })))).toEqual([{ accepted: true }, { accepted: true }, { _tag: "MessageDiscarded", reason: "repeated" }, { _tag: "MessageDiscarded", reason: "repeated" }, { accepted: true }]);
    expect(refused(port.accept({ ...toExtension, tag: "recordStart", kind: "answer", id: 9, outcome: { kind: "started" } }))).toEqual({ accepted: true });
  });

  test("the desktop side takes the generation from a first status alone and discards another one", () => {
    const status: ToDesktop = { ...toDesktop, tag: "status", kind: "note", serves: ["status"] };
    const port = openDesktopPort();
    expect(refused(port.accept({ ...recordStart, generation: earlier }))).toEqual({ _tag: "FirstMessageRefused" });
    expect(port.generation()).toBeUndefined();
    expect(refused(port.accept(status))).toEqual({ accepted: true });
    expect(port.generation()).toBe(generation);
    for (const stale of [{ ...recordStart, generation: earlier }, { ...status, generation: earlier }]) expect(refused(port.accept(stale))).toEqual({ _tag: "MessageDiscarded", reason: "generation" });
    expect(got(port.accept(recordStart))).toEqual(recordStart);
  });

  test("the extension discards a message of an earlier generation, and its id stays free", () => {
    const port = openExtensionPort(generation);
    expect(refused(port.accept({ ...request, generation: earlier }))).toEqual({ _tag: "MessageDiscarded", reason: "generation" });
    expect(refused(port.accept(request))).toEqual({ accepted: true });
  });

  test("a new generation fits its form and differs from the one before", () => {
    const made = [newGeneration(), newGeneration()];
    expect(new Set(made).size).toBe(2);
    for (const fresh of made) expect(Result.isSuccess(encode({ ...request, generation: fresh }))).toBe(true);
  });
});

describe("parts", () => {
  test.each(["é", "€", "😀"])("a frame of 1,048,576 bytes goes whole and one byte more goes in parts that fit, with %s", (character) => {
    for (const direction of ["toDesktop", "toExtension"] as const) {
      const whole = sized(direction, 1_048_576, character);
      expect(through(whole, maxFrameBytes.toExtension)).toEqual({ sizes: [1_048_576], arrived: [whole] });
      const over = sized(direction, 1_048_577, character);
      const { sizes, arrived } = through(over, maxFrameBytes.toExtension);
      expect(sizes.length).toBe(2);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(1_048_576);
      expect(arrived).toEqual([undefined, over]);
    }
  });

  test.each(["é", "€", "😀"])("a message of 12,582,912 bytes arrives in parts and one byte more is refused, with %s", (character) => {
    for (const direction of ["toDesktop", "toExtension"] as const) {
      const whole = sized(direction, 12_582_912, character);
      const { sizes, arrived } = through(whole, maxFrameBytes.toExtension);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(1_048_576);
      expect(arrived.slice(0, -1).every((message) => message === undefined)).toBe(true);
      expect(Bun.deepEquals(arrived.at(-1), whole)).toBe(true);
      const over = sized(direction, 12_582_913, character);
      expect(refused(cut(over, maxFrameBytes.toExtension, 1))).toEqual({ _tag: "MessageTooLarge", limit: 12_582_912 });
      expect(refused(decode(receiverOf(over), bytesOf(over)))).toEqual({ _tag: "MessageTooLarge", limit: 12_582_912 });
    }
  });

  test("a message of 12,582,912 bytes goes whole toward the desktop", () => {
    expect(through(sized("toDesktop", 12_582_912, "€"), maxFrameBytes.toDesktop).sizes).toEqual([12_582_912]);
  });

  test("a declared total above the bound is refused before its memory, and its transfer number stays usable", () => {
    const parts = parted(request, 400, 5);
    const receiver = openReceiver("extension", generation);
    for (const total of [12_582_913, Number.MAX_SAFE_INTEGER]) expect(refused(receiver.take({ ...parts[0], total }))).toEqual({ _tag: "MessageTooLarge", limit: 12_582_912, transfer: 5 });
    expect(got(receiver.take(parts[0]))).toBeUndefined();
    expect(refused(receiver.take({ ...parts[1], total: 12_582_913 }))).toEqual({ _tag: "MessageTooLarge", limit: 12_582_912, transfer: 5 });
    expect(refused(receiver.take(parts[1]))).toEqual({ _tag: "TransferDiscarded", transfer: 5, reason: "orphan" });
    expect(got(decode("extension", parts.map((part) => got(receiver.take(part))).at(-1) ?? new Uint8Array()))).toEqual(request);
  });

  test("a last part that leaves bytes out and an earlier one that fills the total are refused", () => {
    const parts = parted(request, 400, 5);
    const [first] = parts;
    if (first === undefined) throw new Error("the message went whole");
    const receiver = openReceiver("extension", generation);
    for (const wrong of [{ ...first, count: 1 }, { ...first, total: Buffer.from(first.data, "base64").length }]) expect(refused(receiver.take(wrong))).toEqual({ _tag: "TransferDiscarded", transfer: 5, reason: "size" });
    expect(got(decode("extension", parts.map((part) => got(receiver.take(part))).at(-1) ?? new Uint8Array()))).toEqual(request);
  });

  test("a transfer number that no receiver takes is refused at the sender, for a short message too", () => {
    for (const transfer of [0, -1, 1.5]) for (const limit of [400, maxFrameBytes.toExtension]) expect(refused(cut(request, limit, transfer))).toEqual({ _tag: "MessageInvalid", field: "transfer" });
  });

  test("a character of four bytes arrives equal wherever two parts cut it", () => {
    const messages = ["", "a", "aa", "aaa"].map((lead) => filled(`${lead}${"😀".repeat(400)}`).toExtension);
    const strict = new TextDecoder("utf-8", { fatal: true });
    const inside = (message: Message) => parted(message, 420, 1).some(({ data }) => Result.isFailure(Result.try(() => strict.decode(Buffer.from(data, "base64")))));
    expect(messages.some(inside)).toBe(true);
    for (const message of messages) expect(through(message, 420).arrived.at(-1)).toEqual(message);
  });

  test("two transfers that alternate both arrive", () => {
    const first = filled("1".repeat(2_000)).toExtension;
    const second = { ...filled("2".repeat(2_000)).toExtension, id: 8 };
    const [left, right] = [parted(first, 400, 1), parted(second, 400, 2)];
    const arrive = arrival("extension");
    const arrived = left.flatMap((part, index) => [arrive(part), arrive(right[index])]).filter((message) => message !== undefined);
    expect(arrived).toEqual([first, second]);
  });

  test("a gap discards its transfer alone, and the next message arrives equal", () => {
    const receiver = openReceiver("extension", generation);
    const [start, , third, fourth] = parted(filled("1".repeat(2_000)).toExtension, 400, 1);
    expect(got(receiver.take(start))).toBeUndefined();
    expect(refused(receiver.take(third))).toEqual({ _tag: "TransferDiscarded", transfer: 1, reason: "gap" });
    expect(refused(receiver.take(fourth))).toEqual({ _tag: "TransferDiscarded", transfer: 1, reason: "orphan" });
    const next = { ...filled("2".repeat(2_000)).toExtension, id: 8 };
    const whole = parted(next, 400, 1).map((part) => got(receiver.take(part))).at(-1);
    expect(got(decode("extension", whole ?? new Uint8Array()))).toEqual(next);
  });

  test.each<[string, (part: Part) => object, string]>([
    ["a repeated index", (part) => ({ ...part, index: 0 }), "repeated"],
    ["a changed total", (part) => ({ ...part, total: part.total + 1 }), "changed"],
    ["a changed count", (part) => ({ ...part, count: part.count + 1 }), "changed"],
    ["more bytes than its total", (part) => ({ ...part, data: base64(new Uint8Array(part.total)) }), "size"],
    ["data that is not Base64", (part) => ({ ...part, data: "?" }), "invalid"],
  ])("%s discards its transfer and leaves another one open", (_, change, reason) => {
    const receiver = openReceiver("extension", generation);
    const message = filled("1".repeat(2_000)).toExtension;
    const [broken, open] = [parted(message, 400, 1), parted(message, 400, 2)];
    for (const [first] of [broken, open]) expect(got(receiver.take(first))).toBeUndefined();
    const [, second] = broken;
    if (second === undefined) throw new Error("the message went whole");
    expect(refused(receiver.take(change(second)))).toEqual({ _tag: "TransferDiscarded", transfer: 1, reason });
    expect(refused(receiver.take(second))).toEqual({ _tag: "TransferDiscarded", transfer: 1, reason: "orphan" });
    const whole = open.slice(1).map((part) => got(receiver.take(part))).at(-1);
    expect(got(decode("extension", whole ?? new Uint8Array()))).toEqual(message);
  });

  test("a ninth open transfer is discarded and the eight arrive", () => {
    const receiver = openReceiver("extension", generation);
    const message = filled("1".repeat(2_000)).toExtension;
    const open = Array.from({ length: 9 }, (_, index) => parted(message, 400, index + 1));
    const ninth = open.pop();
    for (const [first] of open) expect(got(receiver.take(first))).toBeUndefined();
    expect(refused(receiver.take(ninth?.[0]))).toEqual({ _tag: "TransferDiscarded", transfer: 9, reason: "full" });
    const wholes = open.map((parts) => parts.slice(1).map((part) => got(receiver.take(part))).at(-1));
    for (const whole of wholes) expect(got(decode("extension", whole ?? new Uint8Array()))).toEqual(message);
    expect(got(receiver.take(ninth?.[0]))).toBeUndefined();
  });

  test("a part of an earlier generation is discarded and the transfer of the same number goes on", () => {
    const receiver = openReceiver("extension", generation);
    const message = filled("1".repeat(2_000)).toExtension;
    const [start, ...rest] = parted(message, 400, 1);
    const [, stale] = parted({ ...filled("2".repeat(2_000)).toExtension, generation: earlier }, 400, 1);
    expect(got(receiver.take(start))).toBeUndefined();
    expect(refused(receiver.take(stale))).toEqual({ _tag: "TransferDiscarded", transfer: 1, reason: "generation" });
    expect(got(decode("extension", rest.map((part) => got(receiver.take(part))).at(-1) ?? new Uint8Array()))).toEqual(message);
  });

  test("a part is refused on the side that sent it, and in another version with both numbers", () => {
    const [part] = parted(request, 400, 1);
    expect(refused(openReceiver("desktop", generation).take(part))).toEqual({ _tag: "DirectionWrong" });
    expect(refused(openReceiver("extension", generation).take({ ...part, version: 2 }))).toEqual({ _tag: "VersionUnknown", known: 1, received: 2, generation });
  });
});

describe("frames", () => {
  const sent: ReadonlyArray<Envelope> = [request, recordFrame];
  const payloads = sent.map((envelope) => bytesOf(envelope));

  test("the length may arrive in four pieces, and two frames may share one", async () => {
    const [first, second] = sent.map(frame);
    if (first === undefined || second === undefined) throw new Error("no frames");
    expect(await readFrames(maxMessageBytes, [...Array.from({ length: 4 }, (_, index) => first.subarray(index, index + 1)), first.subarray(4)])).toEqual({ read: payloads.slice(0, 1), ended: { accepted: true } });
    expect(await readFrames(maxMessageBytes, [joined([first, second])])).toEqual({ read: payloads, ended: { accepted: true } });
    expect(new Uint32Array(first.slice(0, 4).buffer)[0]).toBe(first.length - 4);
  });

  test("an end inside a frame and a length of 0 are failures", async () => {
    const whole = frame(request);
    for (const end of [1, 3, 4, 5, whole.length - 1]) expect(await readFrames(maxMessageBytes, [whole, whole.subarray(0, end)])).toEqual({ read: payloads.slice(0, 1), ended: { _tag: "FrameCut" } });
    expect(await readFrames(maxMessageBytes, [whole, lengthPrefix(0), whole])).toEqual({ read: payloads.slice(0, 1), ended: { _tag: "FrameEmpty" } });
  });

  test("a declared length above the bound is refused after its fourth byte, and the reader asks for no more", async () => {
    let asked = 0;
    const chunks = function* () {
      for (const chunk of [lengthPrefix(4_294_967_295), new Uint8Array(10)]) {
        asked += 1;
        yield chunk;
      }
    };
    expect({ ...(await readFrames(maxMessageBytes, chunks())), asked }).toEqual({ read: [], ended: { _tag: "FrameTooLarge", limit: 12_582_912 }, asked: 1 });
  });

  test("a declared length above the bound is refused before its memory", async () => {
    const original = globalThis.Uint8Array;
    const prefix = lengthPrefix(maxMessageBytes + 1);
    let largest = 0;
    globalThis.Uint8Array = new Proxy(original, {
      construct: (target, values: [unknown]) => {
        if (typeof values[0] === "number") largest = Math.max(largest, values[0]);
        return Reflect.construct(target, values);
      },
    });
    try {
      expect((await readFrames(maxMessageBytes, [prefix])).ended).toEqual({ _tag: "FrameTooLarge", limit: maxMessageBytes });
    } finally {
      globalThis.Uint8Array = original;
    }
    expect(largest).toBeLessThan(1_024);
  });

  test.each([1_048_576, 12_582_912, 67_108_864])("a frame of %d bytes passes its own bound, and one byte more is refused", async (size) => {
    const limits = [maxFrameBytes.toExtension, maxMessageBytes, maxFrameBytes.toDesktop];
    const limit = limits.find((bound) => bound === size) ?? 0;
    const { read, ended } = await readFrames(limit, [lengthPrefix(size), new Uint8Array(size)]);
    expect({ sizes: read.map((bytes) => bytes.length), ended }).toEqual({ sizes: [size], ended: { accepted: true } });
    expect(await readFrames(limit, [lengthPrefix(size + 1)])).toEqual({ read: [], ended: { _tag: "FrameTooLarge", limit: size } });
  });
});

describe("the whole way", () => {
  const seeded = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };

  test("200 random messages arrive equal through random cuts of the bytes", async () => {
    const random = seeded(8_1);
    const upTo = (limit: number) => Math.floor(random() * limit);
    const alphabet = ["a", '"', "\\", "\n", "\u0000", "é", "€", "😀", "\ud83d", "\ude00", "\u2028", "<"];
    const text = () => Array.from({ length: upTo(300) }, () => alphabet[upTo(alphabet.length)]).join("");
    const body = () => base64(Uint8Array.from({ length: upTo(900) }, () => upTo(256)));
    const messageOf = (id: number): Message =>
      [
        (): Message => ({ ...request, id, url: text(), headers: { [text()]: text(), ["__proto__"]: text() }, body: body() }),
        (): Message => answered({ kind: "reply", document: text(), status: upTo(600), headers: { [text()]: text() }, body: body() }, id),
        (): Message => ({ ...recordFrame, sequence: id, params: { [text()]: [text(), random(), null], text: text() }, body: body() }),
      ][upTo(3)]?.() ?? request;
    const messages = Array.from({ length: 200 }, (_, index) => messageOf(index + 1));
    const bytes = joined(messages.flatMap((message, index) => got(cut(message, 300 + upTo(1_500), index + 1)).map(frame)));
    const chunks: Array<Uint8Array> = [];
    for (let start = 0; start < bytes.length; ) {
      const end = start + 1 + upTo(random() < 0.3 ? 5 : 2_000);
      chunks.push(bytes.subarray(start, end));
      start = end;
    }
    const { read, ended } = await readFrames(maxMessageBytes, chunks);
    expect(ended).toEqual({ accepted: true });
    const arrive = { toDesktop: arrival("desktop"), toExtension: arrival("extension") };
    const values = read.map((payload) => got(parse(payload)) as Envelope);
    expect(values.some(isPart)).toBe(true);
    expect(values.map((value) => arrive[value.direction](value)).filter((message) => message !== undefined)).toEqual(messages);
  });

  test("runs bundled for a browser, with web globals alone and no code from strings", async () => {
    const built = await Bun.build({ entrypoints: [`${import.meta.dir}/companion.ts`], target: "browser", format: "cjs", minify: true });
    const source = await built.outputs[0]?.text();
    const module = { exports: {} };
    const web = { module, exports: module.exports, Uint8Array, TextEncoder, TextDecoder, crypto, URL, AbortController, ReadableStream, performance, queueMicrotask, setTimeout, clearTimeout, console };
    const context = createContext(web, { codeGeneration: { strings: false, wasm: false } });
    runInContext(source ?? "", context);
    const round = `(({ cut, decode, newGeneration, openReceiver }, message) => {
      const sent = { ...message, generation: newGeneration() };
      const receiver = openReceiver("extension", sent.generation);
      const whole = cut(sent, 400, 1).success.map((part) => receiver.take(part).success).at(-1);
      return JSON.stringify([sent, decode("extension", whole).success]);
    })(module.exports, ${JSON.stringify(request)})`;
    const [sent, arrived] = JSON.parse(runInContext(round, context));
    expect(sent).toEqual({ ...request, generation: sent.generation });
    expect(arrived).toEqual(sent);
  });
});
