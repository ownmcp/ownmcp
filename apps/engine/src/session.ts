import { said } from "@ownmcp.dev/core/log";
import type { ByteStreams } from "@ownmcp.dev/front/server";
import { Context, Effect, Layer, type Scope } from "effect";

export const endMarker = 0x00;

export const writeGrace = 60_000;

export const closeGrace = 2_000;

export const piece = 4 * 1024;

export const ahead = 1024 * 1024;

export type Duplex = {
  readonly readable: ReadableStream<Uint8Array>;
  readonly write: (chunk: Uint8Array) => Promise<void>;
  readonly destroy: () => void;
};

export type Session = {
  readonly streams: ByteStreams;
  readonly sent: () => number;
  readonly asks: () => boolean;
  readonly gone: Promise<void>;
  readonly endInput: () => void;
  readonly forceEnd: () => void;
};

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

export const sleepOn =
  (context: Context.Context<never>): Sleep =>
  (ms, signal) =>
    Effect.runPromiseWith(context)(Effect.sleep(ms), { signal });

const defaultSleep = sleepOn(Context.empty());

const late = (promise: Promise<unknown>, grace: number, sleep: Sleep) => {
  const stop = new AbortController();
  return Promise.race([promise.then(() => false), sleep(grace, stop.signal).then(() => true)]).finally(() => stop.abort());
};

export const paced = async (write: (piece: Uint8Array) => Promise<void>, bytes: Uint8Array, grace: number, sleep = defaultSleep) => {
  for (let offset = 0; offset < bytes.length; offset += piece) if (await late(write(bytes.subarray(offset, offset + piece)), grace, sleep)) return false;
  return true;
};

const finished = { done: true, value: undefined } as const;

export const openSession = (duplex: Duplex, grace: number, sleep = defaultSleep): Session => {
  const source = duplex.readable.getReader();
  let asking = true;
  let reading = false;
  let waiting = 0;
  const reads: Array<ReturnType<typeof source.read>> = [];
  const read = async () => {
    const result = await source.read().catch(() => finished);
    if (result.done || result.value.includes(endMarker)) asking = false;
    if (result.done) return result;
    reading = false;
    waiting += result.value.length;
    readAhead();
    return result;
  };
  const readAhead = () => {
    if (reading || waiting >= ahead) return;
    reading = true;
    reads.push(read());
  };
  const taken = ({ length }: Uint8Array) => {
    void reads.shift();
    waiting -= length;
    readAhead();
  };
  readAhead();
  const stopped = Promise.withResolvers<typeof finished>();
  const peerClosed = Promise.withResolvers<void>();
  let inputOpen = true;
  let fenced = false;
  let closing = false;
  let sent = 0;
  const held = new Set<(error: Error) => void>();
  const fenceError = () => said`The session ended before this write completed.`;

  const forceEnd = () => {
    if (fenced) return;
    fenced = true;
    for (const fail of held) fail(fenceError());
    held.clear();
    duplex.destroy();
  };

  const peerEnded = () => {
    if (held.size > 0 && !closing) forceEnd();
  };

  const endInput = () => {
    if (!inputOpen) return;
    inputOpen = false;
    stopped.resolve(finished);
    void (async () => {
      for (let next = await reads[0]; next?.done === false; next = await reads[0]) taken(next.value);
      peerEnded();
      peerClosed.resolve();
    })();
  };

  const readable = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const result = await Promise.race([reads[0], stopped.promise]);
      if (!inputOpen) return controller.close();
      if (result === undefined || result.done) {
        peerEnded();
        endInput();
        return controller.close();
      }
      taken(result.value);
      const marker = result.value.indexOf(endMarker);
      const chunk = marker === -1 ? result.value : result.value.subarray(0, marker);
      if (chunk.length > 0) controller.enqueue(chunk);
      if (marker === -1) return;
      endInput();
      controller.close();
    },
    cancel: forceEnd,
  });

  const fencedWrite = (chunk: Uint8Array) => {
    if (fenced) return Promise.reject(fenceError());
    if (!closing) sent += chunk.length;
    return new Promise<void>((resolve, reject) => {
      held.add(reject);
      duplex
        .write(chunk)
        .finally(() => held.delete(reject))
        .then(resolve, reject);
    });
  };

  const delivered = async (bytes: Uint8Array) => {
    const completed = await paced(fencedWrite, bytes, grace, sleep).catch((error: unknown) => {
      forceEnd();
      throw error;
    });
    if (completed) return;
    forceEnd();
    throw said`The peer completed no write for ${grace} ms.`;
  };

  const writable = new WritableStream<Uint8Array>({
    write: delivered,
    close: async () => {
      closing = true;
      endInput();
      try {
        await delivered(Uint8Array.of(endMarker));
        await late(peerClosed.promise, closeGrace, sleep);
      } finally {
        forceEnd();
      }
    },
    abort: forceEnd,
  });

  return { streams: { readable, writable }, sent: () => sent, asks: () => asking, gone: peerClosed.promise, endInput, forceEnd };
};

export type SessionHandle = {
  readonly streams: ByteStreams;
  readonly sent: () => number;
  readonly asks: Effect.Effect<boolean>;
  readonly gone: Effect.Effect<void>;
  readonly endInput: Effect.Effect<void>;
  readonly forceEnd: Effect.Effect<void>;
};

export class SessionTransport extends Context.Service<SessionTransport, { readonly open: (duplex: Duplex) => Effect.Effect<SessionHandle, never, Scope.Scope> }>()("ownmcp/engine/SessionTransport") {
  static readonly native = (grace: number) =>
    Layer.succeed(this)({
      open: (duplex) =>
        Effect.context<never>().pipe(
          Effect.flatMap((context) => Effect.acquireRelease(Effect.sync(() => openSession(duplex, grace, sleepOn(context))), (session) => Effect.sync(session.endInput))),
          Effect.map((session) => ({ streams: session.streams, sent: session.sent, asks: Effect.sync(session.asks), gone: Effect.promise(() => session.gone), endInput: Effect.sync(session.endInput), forceEnd: Effect.sync(session.forceEnd) })),
        ),
    });
}
