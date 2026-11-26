import { CatalogError } from "@ownmcp/contracts/errors";
import { Cause, Deferred, Effect, Exit, Fiber, Result, Schema, Scope, Stream } from "effect";

const RequestId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Request = Schema.Struct({ id: RequestId, action: Schema.String, input: Schema.Json });

export type Request = typeof Request.Type;

export const Response = Schema.Union([
  Schema.Struct({ id: RequestId, ok: Schema.Literal(true), output: Schema.Json }),
  Schema.Struct({ id: RequestId, ok: Schema.Literal(false), error: CatalogError }),
]);

export type Response = typeof Response.Type;

export class FrameInvalid extends Schema.TaggedError<FrameInvalid>()("FrameInvalid", { reason: Schema.String }) {}

export const maxFrameBytes = 1024 * 1024;

const delimiter = 0x0a;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const frameCodec = <S extends Schema.Codec<unknown, Schema.Json>>(schema: S) => {
  const json = Schema.fromJsonString(schema);
  const encode = Schema.encodeSync(json);
  const decode = Schema.decodeUnknownResult(json, { onExcessProperty: "error" });
  return {
    encode: (frame: S["Type"]): Uint8Array => encoder.encode(`${encode(frame)}\n`),
    decode: (frame: Uint8Array): Result.Result<S["Type"], FrameInvalid> => {
      const body = frame.at(-1) === delimiter ? frame.subarray(0, -1) : frame;
      return Result.try({ try: () => decoder.decode(body), catch: () => new FrameInvalid({ reason: "The frame is not UTF-8." }) }).pipe(
        Result.flatMap((text) => Result.mapError(decode(text), (error) => new FrameInvalid({ reason: error.message }))),
      );
    },
  };
};

export const RequestFrame = frameCodec(Request);

export const ResponseFrame = frameCodec(Response);

const join = (parts: readonly Uint8Array[], size: number) => {
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

type Unfinished = { readonly parts: Uint8Array[]; readonly size: number };

const tooLong = (limit: number) => Effect.fail(new FrameInvalid({ reason: `A frame is longer than ${limit} bytes.` }));

const take = (limit: number) => (unfinished: Unfinished, chunk: Uint8Array): Effect.Effect<readonly [Unfinished, readonly Uint8Array[]], FrameInvalid> => {
  const frames: Uint8Array[] = [];
  let { parts, size } = unfinished;
  let start = 0;
  for (let end = chunk.indexOf(delimiter) + 1; end !== 0; end = chunk.indexOf(delimiter, start) + 1) {
    const length = size + end - start;
    if (length > limit) return tooLong(limit);
    parts.push(chunk.subarray(start, end));
    frames.push(join(parts, length));
    parts = [];
    size = 0;
    start = end;
  }
  const rest = chunk.length - start;
  if (rest === 0) return Effect.succeed([{ parts, size }, frames]);
  if (size + rest > limit) return tooLong(limit);
  parts.push(chunk.slice(start));
  return Effect.succeed([{ parts, size: size + rest }, frames]);
};

export const splitFrames = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>, limit = maxFrameBytes): Stream.Stream<Uint8Array, E | FrameInvalid, R> =>
  bytes.pipe(Stream.mapAccumEffect((): Unfinished => ({ parts: [], size: 0 }), take(limit)));

export type Transport = {
  readonly send: (frame: Uint8Array) => Effect.Effect<void>;
  readonly receive: Stream.Stream<Uint8Array>;
};

export type Requester = (action: string, input: Schema.Json) => Effect.Effect<Schema.Json, CatalogError>;

const lost: CatalogError = { _tag: "OutcomeUnknown" };

export const makeRequester = Effect.fnUntraced(function* (transport: Transport): Effect.fn.Return<Requester, never, Scope.Scope> {
  const sends = yield* Scope.fork(yield* Effect.scope, "parallel");
  const pending = new Map<number, Deferred.Deferred<Schema.Json, CatalogError>>();
  const closed = Deferred.makeUnsafe<never, CatalogError>();
  let nextId = 0;

  const settle = (response: Response) => {
    const waiting = pending.get(response.id);
    if (waiting === undefined) return Effect.void;
    pending.delete(response.id);
    return response.ok ? Deferred.succeed(waiting, response.output) : Deferred.fail(waiting, response.error);
  };

  const loseAll = Effect.suspend(() => {
    const waiting = [...pending.values()];
    pending.clear();
    return Effect.forEach(waiting, (reply) => Deferred.fail(reply, lost), { discard: true });
  });

  yield* splitFrames(transport.receive).pipe(
    Stream.runForEach((frame) => Result.match(ResponseFrame.decode(frame), { onSuccess: settle, onFailure: () => loseAll })),
    Effect.ensuring(Deferred.fail(closed, lost)),
    Effect.forkScoped,
  );

  return (action, input) =>
    Effect.suspend(() => {
      if (Deferred.isDoneUnsafe(closed)) return Effect.fail(lost);
      const id = nextId++;
      const frame = RequestFrame.encode({ id, action, input });
      const reply = Deferred.makeUnsafe<Schema.Json, CatalogError>();
      pending.set(id, reply);
      return Effect.uninterruptibleMask((restore) =>
        Effect.forkIn(transport.send(frame), sends).pipe(
          Effect.flatMap((sent) => restore(Fiber.await(sent)).pipe(Effect.onInterrupt(() => Effect.sync(() => sent.interruptUnsafe())))),
        ),
      ).pipe(
        Effect.flatMap(
          Exit.match({
            onSuccess: () => Deferred.await(reply),
            onFailure: (cause) => (Cause.hasInterruptsOnly(cause) ? Effect.fail(lost) : Effect.failCause(cause)),
          }),
        ),
        Effect.raceFirst(Deferred.await(closed)),
        Effect.ensuring(Effect.sync(() => pending.delete(id))),
      );
    });
});
