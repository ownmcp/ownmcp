import { Data, Result, Schema } from "effect";
import { limits } from "./limits.ts";

export const workerMode = "bridge-worker";

const Name = Schema.NonEmptyString;
const Size = Schema.Int.check(Schema.isGreaterThan(0));

export const Binding = Schema.Struct({ account: Name, route: Name, generation: Size });
export type Binding = typeof Binding.Type;

export const Folders = Schema.Struct({ directory: Name, assets: Name });
export type Folders = typeof Folders.Type;

export const workerFaults = ["broken frame", "unknown bridge", "lock held", "lock unknown", "library"] as const;
export type WorkerFault = (typeof workerFaults)[number];

export const FromEngine = Schema.TaggedUnion({
  Start: {
    id: Name,
    root: Name,
    placements: Schema.Array(Name),
    binding: Binding,
    folders: Folders,
    lockMillis: Schema.Int,
    wasm: Schema.Array(Schema.Struct({ placement: Name, member: Name, size: Size })),
  },
  Piece: { bytes: Schema.Uint8Array },
  End: {},
});
export type FromEngine = typeof FromEngine.Type;

export const FromWorker = Schema.TaggedUnion({ Ready: {}, Ended: {}, Failed: { reason: Schema.Literals(workerFaults) } });
export type FromWorker = typeof FromWorker.Type;

export type BrokenReason = "too large" | "malformed" | "cut off" | "unexpected";

export class BrokenFrame extends Data.TaggedError("BrokenFrame")<{ readonly reason: BrokenReason }> {}

const lengthBytes = 4;
const headerBytes = 2 * lengthBytes;

export const encodeFrame = (message: FromEngine | FromWorker): Uint8Array => {
  const { bytes, ...rest } = { bytes: new Uint8Array(0), ...message };
  const text = Buffer.from(JSON.stringify(rest));
  const size = lengthBytes + text.length + bytes.length;
  if (size > limits.frameBytes) throw new BrokenFrame({ reason: "too large" });
  const header = Buffer.alloc(headerBytes);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(text.length, lengthBytes);
  return Buffer.concat([header, text, bytes]);
};

const broken = (reason: BrokenReason) => Result.fail(new BrokenFrame({ reason }));

const bodyOf = (frame: Buffer): unknown => {
  const end = headerBytes + frame.readUInt32BE(lengthBytes);
  if (end > frame.length) return undefined;
  try {
    const body: unknown = JSON.parse(frame.toString("utf8", headerBytes, end));
    return end === frame.length || typeof body !== "object" ? body : { ...body, bytes: new Uint8Array(frame.subarray(end)) };
  } catch {
    return undefined;
  }
};

export const makeDecoder = <A, I>(messages: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownResult(messages, { onExcessProperty: "error" });
  let held: Buffer = Buffer.alloc(0);
  return {
    push: (chunk: Uint8Array): Result.Result<readonly A[], BrokenFrame> => {
      held = Buffer.concat([held, chunk]);
      const read: A[] = [];
      while (held.length >= lengthBytes) {
        const size = held.readUInt32BE(0);
        if (size > limits.frameBytes) return broken("too large");
        if (size < lengthBytes) return broken("malformed");
        if (held.length < lengthBytes + size) break;
        const message = decode(bodyOf(held.subarray(0, lengthBytes + size)));
        if (Result.isFailure(message)) return broken("malformed");
        read.push(message.success);
        held = held.subarray(lengthBytes + size);
      }
      return Result.succeed(read);
    },
    end: (): Result.Result<void, BrokenFrame> => (held.length === 0 ? Result.void : broken("cut off")),
  };
};
