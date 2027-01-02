import { type Client, connect, connectCaller } from "@ownmcp.dev/actions/client";
import { stepShow, steps } from "@ownmcp.dev/actions/steps";
import type { StepId } from "@ownmcp.dev/contracts/connect";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Channel, invoke } from "@tauri-apps/api/core";
import { Data, Effect, Queue, type Redacted, Schema, Stream } from "effect";
import { Socket } from "effect/socket";
import type { Delivery } from "./links.ts";

export const listenForLinks = (onDelivery: (delivery: Delivery) => void) => invoke<null>("links", { listener: new Channel<Delivery>(onDelivery) });

export const linksApplied = (subscription: number, number: number) => invoke<null>("links_applied", { subscription, number });

export const shown = (destination: string) => invoke("shown", { destination });

export const deviceName = () => invoke<string>("device_name");

export type EngineState = { readonly phase: string; readonly since: number; readonly episode: number; readonly version: string };

export const listenForStates = (onState: (state: EngineState) => void) =>
  Effect.acquireRelease(
    Effect.promise(() => invoke<number>("phases", { listener: new Channel<EngineState>(onState) })),
    (id) => Effect.promise(() => invoke("phases_close", { id }).catch(() => undefined)),
  );

export const engineStates = Stream.callback<EngineState>((queue) => listenForStates((state) => Queue.offerUnsafe(queue, state)));

export const enginePhases = Stream.map(engineStates, (state) => state.phase);

export const restartEngine = (episode: number) => invoke<null>("restart", { episode });

export type Update =
  | { readonly kind: "none" }
  | { readonly kind: "downloading" | "installing" | "notInstalled" | "byHand"; readonly version: string }
  | { readonly kind: "ready"; readonly version: string; readonly unreached: boolean }
  | { readonly kind: "failed"; readonly version: string; readonly at: "download" | "integrity" | "space" };

export type Updates = { readonly installed: string; readonly overdue: { readonly checkedAt: number | null } | null; readonly update: Update };

export const updates = Stream.callback<Updates>((queue) =>
  Effect.acquireRelease(
    Effect.promise(() => invoke<number>("updates", { listener: new Channel<Updates>((state) => Queue.offerUnsafe(queue, state)) })),
    (id) => Effect.promise(() => invoke("updates_close", { id }).catch(() => undefined)),
  ),
);

export const installUpdate = () => invoke<null>("update_install");

export const retryUpdate = () => invoke<null>("update_retry");

export const allowEngineFront = () => invoke<null>("engine_front").catch(() => null);

const answeredYes = (command: "claude_open" | "claude_show") => Effect.orElseSucceed(Effect.tryPromise(() => invoke<boolean>(command)), () => false);

export const openBundleInClaude = answeredYes("claude_open");

export const showBundle = answeredYes("claude_show");

const opened = (cause: unknown) => new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: "Unknown", cause }) });

const engineStreams = Effect.acquireRelease(
  Effect.tryPromise({
    try: async () => {
      const incoming = new Channel<ArrayBuffer>();
      const readable = new ReadableStream<Uint8Array>({
        start: (controller) => {
          incoming.onmessage = (bytes) => (bytes.byteLength === 0 ? controller.close() : controller.enqueue(new Uint8Array(bytes)));
        },
        cancel: () => {
          incoming.onmessage = () => undefined;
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

export class Unopened extends Data.TaggedError("Unopened") {}

const unopened: CatalogError = { _tag: "OutcomeUnknown" };

type Engine = Omit<Client, "tool call">;

const withoutOwnerRun = ({ "tool call": _ownerRun, ...client }: Client): Engine => client;

const openedSocket = Effect.flatMap(Effect.mapError(engineStreams, () => new Unopened()), (streams) => Socket.fromTransformStream(Effect.succeed(streams)));

const face = { face: "interface" } as const;

export const openedEngine = Effect.flatMap(openedSocket, (socket) => Effect.map(connect(socket, face), withoutOwnerRun));

export const engine = Effect.mapError(openedEngine, () => unopened);

const isShownCode = Schema.is(Schema.toType(stepShow.successSchema));

export const shownCode = (attempt: string, step: StepId) =>
  Effect.scoped(
    Effect.gen(function* () {
      const call = yield* connectCaller(steps)(yield* Effect.mapError(openedSocket, () => unopened), face);
      const shown = yield* call("step show", { attempt, step });
      return isShownCode(shown) ? shown : yield* Effect.fail(unopened);
    }),
  );

type StepReply = { readonly way: StepId } | { readonly values: Readonly<Record<string, Redacted.Redacted<string>>> };

export const replyToStep = (attempt: string, step: StepId, reply: StepReply) =>
  Effect.scoped(
    Effect.gen(function* () {
      const call = yield* connectCaller(steps)(yield* Effect.mapError(openedSocket, () => unopened), face);
      yield* call("step value", { attempt, step, ...reply });
    }),
  );
