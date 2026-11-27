import type { ByteStreams } from "@ownmcp/front/server";

export const endMarker = 0x00;

export const writeGrace = 60_000;

export const closeGrace = 2_000;

export const piece = 4 * 1024;

export type Duplex = {
  readonly readable: ReadableStream<Uint8Array>;
  readonly write: (chunk: Uint8Array) => Promise<void>;
  readonly destroy: () => void;
};

export type Session = {
  readonly streams: ByteStreams;
  readonly endInput: () => void;
};

const late = (promise: Promise<unknown>, grace: number) =>
  new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => resolve(true), grace);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(false);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

export const paced = async (write: (piece: Uint8Array) => Promise<void>, bytes: Uint8Array, grace: number) => {
  for (let offset = 0; offset < bytes.length; offset += piece) if (await late(write(bytes.subarray(offset, offset + piece)), grace)) return false;
  return true;
};

const finished = { done: true, value: undefined } as const;

export const openSession = (duplex: Duplex, grace: number): Session => {
  const source = duplex.readable.getReader();
  const read = () => source.read().catch(() => finished);
  const stopped = Promise.withResolvers<typeof finished>();
  const peerClosed = Promise.withResolvers<void>();
  let next = read();
  let inputOpen = true;

  const endInput = () => {
    if (!inputOpen) return;
    inputOpen = false;
    stopped.resolve(finished);
    void (async () => {
      while (!(await next).done) next = read();
      peerClosed.resolve();
    })();
  };

  const readable = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const result = await Promise.race([next, stopped.promise]);
      if (!inputOpen) return controller.close();
      if (result.done) {
        endInput();
        return controller.close();
      }
      next = read();
      const marker = result.value.indexOf(endMarker);
      const chunk = marker === -1 ? result.value : result.value.subarray(0, marker);
      if (chunk.length > 0) controller.enqueue(chunk);
      if (marker === -1) return;
      endInput();
      controller.close();
    },
    cancel: () => duplex.destroy(),
  });

  const delivered = async (bytes: Uint8Array) => {
    if (await paced(duplex.write, bytes, grace)) return;
    duplex.destroy();
    throw new Error(`The peer completed no write for ${grace} ms.`);
  };

  const writable = new WritableStream<Uint8Array>({
    write: delivered,
    close: async () => {
      endInput();
      try {
        await delivered(Uint8Array.of(endMarker));
        await late(peerClosed.promise, closeGrace);
      } finally {
        duplex.destroy();
      }
    },
    abort: () => duplex.destroy(),
  });

  return { streams: { readable, writable }, endInput };
};
