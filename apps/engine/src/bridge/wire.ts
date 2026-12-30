import { SiteAnswer } from "@ownmcp.dev/bridge-sdk";
import { LoginAttemptId, OfferedStep, WaitEnded } from "@ownmcp.dev/bridge-sdk/attempt";
import { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { Binding, ProvenIdentity } from "@ownmcp.dev/bridge-sdk/identity";
import { StateMigration } from "@ownmcp.dev/bridge-sdk/state-format";
import { Data, Result, Schema } from "effect";
import { CallFailure, EventJson, Offers, OperationName, SessionFailure } from "./calls.ts";
import { limits } from "./limits.ts";

export const workerMode = "bridge-worker";

const Name = Schema.NonEmptyString;
const Size = Schema.Int.check(Schema.isGreaterThan(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Folders = Schema.Struct({ directory: Name, assets: Name });
export type Folders = typeof Folders.Type;

export const workerFaults = ["broken frame", "unknown bridge", "other library", "lock held", "lock unknown", "library", "not connected", "signed out", "session", "session format", "shared name"] as const;
export type WorkerFault = (typeof workerFaults)[number];

const flow = {
  Part: { stream: Count, bytes: Schema.Uint8Array },
  Over: { stream: Count, failure: Schema.optionalKey(CallFailure) },
  Took: { stream: Count },
  Close: { stream: Count },
} as const;

const FlowFrame = Schema.TaggedUnion(flow);
export type FlowFrame = typeof FlowFrame.Type;

const Entries = Schema.Array(Schema.Struct({ key: Schema.String, size: Count }));
export type Entries = typeof Entries.Type;

const Near = Schema.optionalKey(Schema.Literal(true));

const serves = { binding: Binding, folders: Folders, site: Schema.optionalKey(SiteAddress), isNear: Near, steps: Schema.Array(StateMigration), lockMillis: Schema.Int };

export const Purpose = Schema.TaggedUnion({ Connect: serves, SignIn: { ...serves, attempt: LoginAttemptId }, CheckSites: { assets: Name } });
export type Purpose = typeof Purpose.Type;

const Hidden = Schema.RedactedFromValue(Schema.String);

const StepAnswer = Schema.TaggedUnion({ Values: { values: Schema.Record(Schema.String, Hidden) }, Address: { address: Hidden } });

const WaitCause = Schema.Literals(["expired", "cutoff", "refused", "cancelled", "interrupted"]);
export type WaitCause = typeof WaitCause.Type;

const serviceFailure = {
  reason: Schema.Literals(["RateLimited", "Unsupported", "Transport", "PlatformUnavailable", "NoAdapter", "Unauthenticated", "Forbidden", "NotFound", "TooLarge", "InvalidRequest", "InvalidResponse", "Unknown"]),
  retryAfter: Schema.optionalKey(Schema.DurationFromMillis),
  symptom: Schema.optionalKey(Schema.Literal("local_address")),
};
const ServiceFailure = Schema.Struct(serviceFailure);
export type ServiceFailure = typeof ServiceFailure.Type;

const SignInFailure = Schema.TaggedUnion({ Unproven: serviceFailure, WaitEnded: { cause: WaitEnded.fields.cause } });

const SiteOutcome = Schema.Union([SiteAnswer, Schema.TaggedStruct("Unanswered", serviceFailure)]);

export const FromEngine = Schema.TaggedUnion({
  Start: {
    id: Name,
    root: Name,
    placements: Schema.Array(Name),
    purpose: Purpose,
    isDevelopment: Schema.optionalKey(Schema.Literal(true)),
    wasm: Schema.Array(Schema.Struct({ placement: Name, member: Name, size: Size })),
  },
  Piece: { bytes: Schema.Uint8Array },
  End: {},
  Call: { call: Count, operation: OperationName, input: Schema.Json },
  Cancel: { call: Count },
  Confirm: {},
  Values: { ask: Count, entries: Entries, bytes: Schema.Uint8Array },
  Names: { ask: Count, names: Schema.Array(Schema.String) },
  Saved: { ask: Count },
  Refused: { ask: Count, failure: SessionFailure },
  Answered: { offer: Count, answer: StepAnswer },
  WaitOver: { offer: Count, cause: WaitCause },
  CheckSite: { site: SiteAddress, isNear: Near },
  ...flow,
});
export type FromEngine = typeof FromEngine.Type;

export const FromWorker = Schema.TaggedUnion({
  Ready: { offers: Offers },
  Ended: {},
  Failed: { reason: Schema.Literals(workerFaults) },
  Answer: { call: Count, answer: Schema.Json },
  Refusal: { call: Count, failure: CallFailure },
  Event: { event: EventJson },
  PeerRefused: {},
  Read: { ask: Count, keys: Schema.Array(Schema.String) },
  List: { ask: Count, prefix: Schema.String },
  Save: { ask: Count, entries: Entries, remove: Schema.Array(Schema.String), bytes: Schema.Uint8Array },
  Convert: { ask: Count, entries: Entries, bytes: Schema.Uint8Array },
  Open: { stream: Count, call: Count, file: Count },
  Offer: { offer: Count, step: Schema.RedactedFromValue(OfferedStep) },
  Withdrawn: { offer: Count },
  Proven: { identity: ProvenIdentity },
  Unproven: { failure: SignInFailure },
  Site: { outcome: SiteOutcome },
  ...flow,
});
export type FromWorker = typeof FromWorker.Type;

export const packed = (values: ReadonlyMap<string, Uint8Array>) => ({ entries: [...values].map(([key, { length }]) => ({ key, size: length })), bytes: new Uint8Array(Buffer.concat([...values.values()])) });

export const unpacked = ({ entries, bytes }: { readonly entries: Entries; readonly bytes: Uint8Array }): ReadonlyMap<string, Uint8Array> => {
  let from = 0;
  return new Map(entries.map(({ key, size }) => [key, bytes.slice(from, (from += size))]));
};

export type BrokenReason = "too large" | "malformed" | "cut off" | "unexpected";

export class BrokenFrame extends Data.TaggedError("BrokenFrame")<{ readonly reason: BrokenReason }> {}

const lengthBytes = 4;
const moreFollows = 0x8000_0000;

const encodeEngine = Schema.encodeSync(FromEngine);
const encodeWorker = Schema.encodeSync(FromWorker);

const wellFormed = (_: string, value: unknown) => (typeof value === "string" ? value.toWellFormed() : value);

const framed = (message: typeof FromEngine.Encoded | typeof FromWorker.Encoded, replacer?: typeof wellFormed): Uint8Array => {
  const bytes = "bytes" in message ? message.bytes : new Uint8Array(0);
  const text = Buffer.from(JSON.stringify("bytes" in message ? { ...message, bytes: true } : message, replacer));
  const total = lengthBytes + text.length + bytes.length;
  if (total > limits.messageBytes) throw new BrokenFrame({ reason: "too large" });
  const textLength = Buffer.alloc(lengthBytes);
  textLength.writeUInt32BE(text.length);
  const body = Buffer.concat([textLength, text, bytes]);
  const frames: Uint8Array[] = [];
  for (let from = 0; from < total; from += limits.frameBytes) {
    const part = body.subarray(from, from + limits.frameBytes);
    const header = Buffer.alloc(lengthBytes);
    header.writeUInt32BE(part.length + (from + part.length < total ? moreFollows : 0));
    frames.push(header, part);
  }
  return Buffer.concat(frames);
};

export const engineFrame = (message: FromEngine): Uint8Array => framed(encodeEngine(message));

export const workerFrame = (message: FromWorker): Uint8Array => framed(encodeWorker(message), wellFormed);

const broken = (reason: BrokenReason) => Result.fail(new BrokenFrame({ reason }));

const hasBytes = Schema.is(Schema.Struct({ bytes: Schema.Literal(true) }));

const messageOf = (body: Buffer): unknown => {
  if (body.length < lengthBytes) return undefined;
  const end = lengthBytes + body.readUInt32BE(0);
  if (end > body.length) return undefined;
  try {
    const message: unknown = JSON.parse(body.toString("utf8", lengthBytes, end));
    if (hasBytes(message)) return { ...message, bytes: new Uint8Array(body.subarray(end)) };
    return end === body.length ? message : undefined;
  } catch {
    return undefined;
  }
};

export const makeDecoder = <A, I>(messages: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownResult(messages, { onExcessProperty: "error" });
  let held: Buffer = Buffer.alloc(0);
  let parts: Buffer[] = [];
  let size = 0;
  return {
    push: (chunk: Uint8Array): Result.Result<readonly A[], BrokenFrame> => {
      held = Buffer.concat([held, chunk]);
      const read: A[] = [];
      while (held.length >= lengthBytes) {
        const header = held.readUInt32BE(0);
        const isLast = header < moreFollows;
        const length = isLast ? header : header - moreFollows;
        if (length > limits.frameBytes || size + length > limits.messageBytes) return broken("too large");
        if (isLast ? length === 0 || (length < lengthBytes && size === 0) : length !== limits.frameBytes) return broken("malformed");
        if (held.length < lengthBytes + length) break;
        parts.push(Buffer.from(held.subarray(lengthBytes, lengthBytes + length)));
        size += length;
        held = held.subarray(lengthBytes + length);
        if (!isLast) continue;
        const message = decode(messageOf(Buffer.concat(parts)));
        if (Result.isFailure(message)) return broken("malformed");
        read.push(message.success);
        [parts, size] = [[], 0];
      }
      return Result.succeed(read);
    },
    end: (): Result.Result<void, BrokenFrame> => (held.length === 0 && size === 0 ? Result.void : broken("cut off")),
  };
};
