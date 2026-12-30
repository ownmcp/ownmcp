import { Result, Schema } from "effect";
import { base64Bytes, Count, directionTo, DirectionWrong, encoded, type EncodeFailure, fieldsOf, Generation, maxMessageBytes, type Message, MessageInvalid, MessageTooLarge, type OpenFailure, PositiveInt, protocolVersion, type Side } from "./messages.ts";

export const maxOpenTransfers = 8;

export const Part = Schema.Struct({
  version: Schema.Literal(protocolVersion),
  direction: Schema.Literals([directionTo.desktop, directionTo.extension]),
  generation: Generation,
  kind: Schema.Literal("part"),
  transfer: PositiveInt,
  index: Count,
  count: PositiveInt,
  total: PositiveInt,
  data: Schema.String.check(Schema.isNonEmpty(), Schema.isBase64()),
});

export type Part = typeof Part.Type;

export type Envelope = Message | Part;

export class TransferDiscarded extends Schema.TaggedError<TransferDiscarded>()("TransferDiscarded", {
  transfer: Schema.Int,
  reason: Schema.Literals(["orphan", "gap", "repeated", "changed", "size", "full", "invalid", "generation"]),
}) {}

const toBase64 = Schema.encodeSync(Schema.Uint8ArrayFromBase64);

const fromBase64 = Schema.decodeSync(Schema.Uint8ArrayFromBase64);

const isTransfer = Schema.is(PositiveInt);

export const cut = (message: Message, frameLimit: number, transfer: number): Result.Result<ReadonlyArray<Envelope>, EncodeFailure> =>
  Result.flatMap(encoded(message), ({ message: checked, bytes }): Result.Result<ReadonlyArray<Envelope>, MessageInvalid | MessageTooLarge> => {
    if (!isTransfer(transfer)) return Result.fail(new MessageInvalid({ field: "transfer" }));
    if (bytes.length <= frameLimit) return Result.succeed([checked]);
    const total = bytes.length;
    const part = (index: number, count: number, data: string): Part => ({ version: protocolVersion, direction: checked.direction, generation: checked.generation, kind: "part", transfer, index, count, total, data });
    const room = Math.floor((frameLimit - JSON.stringify(part(total, total, "")).length) / 4) * 3;
    if (room <= 0) return Result.fail(new MessageTooLarge({ limit: frameLimit }));
    const count = Math.ceil(total / room);
    return Result.succeed(Array.from({ length: count }, (_, index) => part(index, count, toBase64(bytes.subarray(index * room, (index + 1) * room)))));
  });

export const isPart = (value: unknown) => typeof value === "object" && value !== null && "kind" in value && value.kind === "part";

type Transfer = { readonly whole: Uint8Array; readonly count: number; next: number; filled: number };

export type Receiver = { readonly take: (value: unknown) => Result.Result<Uint8Array | undefined, OpenFailure | DirectionWrong | MessageTooLarge | TransferDiscarded> };

export const openReceiver = (receiving: Side, generation: string): Receiver => {
  const transfers = new Map<number, Transfer>();
  const kept = (part: Part): Uint8Array | undefined | TransferDiscarded["reason"] => {
    const { transfer, index, count, total, data } = part;
    const known = transfers.get(transfer);
    if (known === undefined && index !== 0) return "orphan";
    if (known === undefined && transfers.size >= maxOpenTransfers) return "full";
    if (known !== undefined && (known.whole.length !== total || known.count !== count)) return "changed";
    const next = known?.next ?? 0;
    if (index !== next) return index < next ? "repeated" : "gap";
    const end = (known?.filled ?? 0) + base64Bytes(data);
    const last = index === count - 1;
    if (index >= count || end > total || last !== (end === total)) return "size";
    const open = known ?? { whole: new Uint8Array(total), count, next: 0, filled: 0 };
    open.whole.set(fromBase64(data), open.filled);
    open.next = index + 1;
    open.filled = end;
    transfers.set(transfer, open);
    if (!last) return undefined;
    transfers.delete(transfer);
    return open.whole;
  };
  return {
    take: (value) =>
      Result.gen(function* () {
        const fields = yield* fieldsOf(value);
        if (fields["direction"] !== directionTo[receiving]) return yield* Result.fail(new DirectionWrong({}));
        const { transfer, total } = fields;
        if (!isTransfer(transfer)) return yield* Result.fail(new MessageInvalid({ field: "transfer" }));
        if (fields["generation"] !== generation) return yield* Result.fail(new TransferDiscarded({ transfer, reason: "generation" }));
        if (typeof total === "number" && total > maxMessageBytes) {
          transfers.delete(transfer);
          return yield* Result.fail(new MessageTooLarge({ limit: maxMessageBytes, transfer }));
        }
        const part = Schema.decodeUnknownResult(Part)(fields);
        const taken = Result.isFailure(part) ? "invalid" : kept(part.success);
        if (typeof taken !== "string") return taken;
        transfers.delete(transfer);
        return yield* Result.fail(new TransferDiscarded({ transfer, reason: taken }));
      }),
  };
};
