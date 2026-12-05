import { connect } from "@ownmcp/actions/client";
import { Channel, invoke } from "@tauri-apps/api/core";
import { Effect, Queue, Stream } from "effect";
import { Socket } from "effect/socket";
import type { Delivery } from "./links.ts";

export const listenForLinks = (onDelivery: (delivery: Delivery) => void) => invoke<null>("links", { listener: new Channel<Delivery>(onDelivery) });

export const linksApplied = (subscription: number, number: number) => invoke<null>("links_applied", { subscription, number });

export const shown = (destination: string) => invoke("shown", { destination });

export const enginePhases = Stream.callback<string>((queue) =>
  Effect.acquireRelease(
    Effect.promise(() => invoke<number>("phases", { listener: new Channel<string>((phase) => Queue.offerUnsafe(queue, phase)) })),
    (id) => Effect.promise(() => invoke("phases_close", { id }).catch(() => undefined)),
  ),
);

const opened = (cause: unknown) => new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: "Unknown", cause }) });

const engineStreams = Effect.acquireRelease(
  Effect.tryPromise({
    try: async () => {
      const incoming = new Channel<ArrayBuffer>();
      const readable = new ReadableStream<Uint8Array>({
        start: (controller) => {
          incoming.onmessage = (bytes) => (bytes.byteLength === 0 ? controller.close() : controller.enqueue(new Uint8Array(bytes)));
        },
      });
      const id = await invoke<number>("rpc_open", { incoming });
      const writable = new WritableStream<Uint8Array>({ write: (chunk) => invoke("rpc_send", chunk, { headers: { "ownmcp-connection": String(id) } }) });
      return { id, readable, writable };
    },
    catch: opened,
  }),
  ({ id }) => Effect.promise(() => invoke("rpc_close", { id }).catch(() => undefined)),
);

export const engine = Effect.flatMap(Socket.fromTransformStream(engineStreams), (socket) => connect(socket));
