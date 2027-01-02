import { connect, connectCaller } from "@ownmcp.dev/actions/client";
import { type ActionServices, actions, type Declared, revisionReadOf, wholeWrite } from "@ownmcp.dev/actions/registry";
import { Face, faceHeader } from "@ownmcp.dev/contracts/device-activity";
import { type StepServices, steps } from "@ownmcp.dev/actions/steps";
import { CatalogError, invalidInputFor } from "@ownmcp.dev/contracts/errors";
import { said } from "@ownmcp.dev/core/log";
import { preface } from "@ownmcp.dev/protocol/interface";
import { Cause, Context, Deferred, Effect, ErrorReporter, Layer, Option, Schema, Stream } from "effect";
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import { NetAddress } from "effect/net";
import { Socket, SocketServer } from "effect/socket";
import { CallerFace } from "./device-activity.ts";
import type { Endpoint } from "./endpoint.ts";
import type { Duplex } from "./session.ts";
import { dial } from "./transport.ts";

const streamsOf = (duplex: Duplex) => ({
  readable: duplex.readable,
  writable: new WritableStream<Uint8Array>({ write: (chunk) => duplex.write(chunk), close: duplex.destroy, abort: duplex.destroy }),
});

const closed = new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) });

const written = (cause: unknown) => new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) });

const acceptedSocket = (duplex: Duplex): Socket.Socket => {
  let ended = false;
  const end = Effect.sync(() => {
    ended = true;
    duplex.destroy();
  });
  const send = (chunk: Uint8Array | string) =>
    ended ? Effect.fail(closed) : Effect.tryPromise({ try: () => duplex.write(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk), catch: written });
  return Socket.make({
    reader: Effect.gen(function* () {
      const reader = duplex.readable.getReader();
      yield* Effect.addFinalizer(() => Effect.andThen(end, Effect.promise(() => reader.cancel().catch(() => undefined))));
      const read = Effect.tryPromise({ try: () => reader.read(), catch: () => closed });
      return {
        pull: Effect.flatMap(read, (next) => (next.done ? Effect.andThen(end, Effect.fail(closed)) : Effect.succeed([next.value] as const))),
        upgrade: () => Effect.fail(closed),
      };
    }),
    writer: Effect.acquireRelease(
      Effect.succeed({
        write: (chunk: Uint8Array | string | Socket.CloseEvent) => (Socket.isCloseEvent(chunk) ? end : send(chunk)),
        writeAll: (chunks: readonly [Uint8Array | string, ...(Uint8Array | string)[]]) => Effect.forEach(chunks, send, { discard: true }),
      }),
      () => end,
    ),
  });
};

const strict = { onExcessProperty: "error" } as const;

const isCatalogError = Schema.is(CatalogError);

const decodeFace = Schema.decodeUnknownOption(Face);

const faceOf = (headers: Readonly<Record<string, string>>) => Option.getOrNull(decodeFace(headers[faceHeader]));

const decodeObject = Schema.decodeUnknownEffect(Schema.JsonObject);

const onWire = (rpc: Declared) => Rpc.make(rpc._tag, { payload: Schema.Any, success: rpc.successSchema, error: rpc.errorSchema }).annotateMerge(rpc.annotations);

type Accessed<Rpcs extends Declared> = Effect.Success<ReturnType<RpcGroup.RpcGroup<Rpcs>["accessHandler"]>>;

const decodingHandlers = <Rpcs extends Declared>(group: RpcGroup.RpcGroup<Rpcs>) =>
  Effect.map(
    Effect.forEach([...group.requests.values()], (rpc) =>
      Effect.map(group.accessHandler(rpc._tag) as Effect.Effect<Accessed<Rpcs>, never, Rpc.ToHandler<Rpcs>>, (handle) => {
        const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(rpc.payloadSchema), strict);
        const refused = invalidInputFor(revisionReadOf(rpc));
        const decoded = (payload: unknown, options: Parameters<typeof handle>[1]) =>
          Effect.flatMap(Effect.mapError(Effect.andThen(decodeObject(payload), decode), refused), (input) => {
            const result = handle(input as Rpc.Payload<Rpcs>, options);
            return Stream.isStream(result) ? Effect.die(new Error(`The action ${rpc._tag} streams, and the engine serves no stream.`)) : Effect.provideService(Effect.catch(result, (error) => (isCatalogError(error) ? Effect.fail(error) : Effect.die(error))), CallerFace, faceOf(options.headers));
          });
        return [rpc._tag, decoded] as const;
      }),
    ),
    (handlers) => Object.fromEntries(handlers),
  );

const defectsLogged = <A, E, R>(served: Effect.Effect<A, E, R>) =>
  Effect.contextWith((context: Context.Context<never>) => {
    const log = Effect.runForkWith(context);
    const report: ErrorReporter.ErrorReporter["report"] = ({ cause }) => {
      if (!Cause.hasDies(cause) || Cause.hasInterrupts(cause)) return;
      log(Effect.logError(typeof Cause.squash(cause) === "string" ? said`An answer does not fit the schema of its action.` : cause));
    };
    return Effect.provideService(served, ErrorReporter.CurrentErrorReporters, new Set([{ [ErrorReporter.TypeId]: ErrorReporter.TypeId, report }]));
  });

export const serveGroup = <Rpcs extends Declared>(group: RpcGroup.RpcGroup<Rpcs>) => (duplex: Duplex) =>
  Effect.gen(function* () {
    const wire = RpcGroup.make(...[...group.requests.values()].map(onWire));
    const handlers = yield* wire.toHandlers(decodingHandlers(group));
    const socket = acceptedSocket(duplex);
    const ended = yield* Deferred.make<void>();
    const server = Layer.succeed(SocketServer.SocketServer)({
      address: NetAddress.unixPathAddress("ownmcp-engine"),
      run: (handle) => Effect.andThen(Effect.ensuring(Effect.orDie(handle(socket)), Deferred.succeed(ended, undefined)), Effect.never),
    });
    const serving = Layer.effectDiscard(Effect.flatMap(wholeWrite(group), (onRequest) => Effect.forkScoped(Effect.provideContext(RpcServer.make(wire, { onRequest }), handlers))));
    yield* Layer.build(serving.pipe(Layer.provide(RpcServer.layerProtocolSocketServer), Layer.provide([server, RpcSerialization.layerNdjson])));
    yield* Deferred.await(ended);
  }).pipe(Effect.scoped, defectsLogged);

export type LocalServices = ActionServices | StepServices;

export const RpcSurface = Context.Reference<(duplex: Duplex) => Effect.Effect<void, never, LocalServices>>("ownmcp/engine/RpcSurface", { defaultValue: () => serveGroup(actions.merge(steps)) });

const opened = (cause: unknown) => new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: "Unknown", cause }) });

export const connectRpc = (target: Endpoint, face?: Face) =>
  Effect.gen(function* () {
    const connection = Effect.acquireRelease(dial(target), (duplex) => Effect.sync(duplex.destroy)).pipe(
      Effect.mapError(opened),
      Effect.tap((duplex) => Effect.tryPromise({ try: () => duplex.write(preface("rpc")), catch: opened })),
      Effect.map(streamsOf),
    );
    return yield* connect(yield* Socket.fromTransformStream(connection), { face });
  });

export const callerOver = <Rpcs extends Declared>(duplex: Duplex, group: RpcGroup.RpcGroup<Rpcs>, face?: Face) =>
  Effect.flatMap(
    Socket.fromTransformStream(Effect.as(Effect.tryPromise({ try: () => duplex.write(preface("rpc")), catch: opened }), streamsOf(duplex))),
    (socket) => connectCaller(group)(socket, { face }),
  );
