import { Context, Effect, Layer, type Scope } from "effect";
import { patient } from "./dial.ts";
import type { Endpoint } from "./endpoint.ts";
import { EndpointAbsent, type EngineError, type PipeBusy } from "./errors.ts";
import type { Duplex } from "./session.ts";
import { connectSocket, type Listener, listenSocket } from "./socket.ts";
import { connectPipe, listenPipe } from "./windows/pipe.ts";

type Service = {
  readonly attempt: (endpoint: Endpoint) => Effect.Effect<Duplex | "absent", EngineError | PipeBusy>;
  readonly listen: (endpoint: Endpoint, accept: (duplex: Duplex) => void, report: (error: Error) => void) => Effect.Effect<void, EngineError, Scope.Scope>;
};

const native: Service = {
  attempt: (endpoint) => (endpoint.kind === "socket" ? connectSocket(endpoint) : connectPipe(endpoint)),
  listen: (endpoint, accept, report) => {
    const listening: Effect.Effect<Listener, EngineError> = endpoint.kind === "socket" ? listenSocket(endpoint, accept, report) : listenPipe(endpoint, accept, report);
    return Effect.asVoid(Effect.acquireRelease(listening, (listener) => Effect.sync(listener.close)));
  },
};

export class Transport extends Context.Service<Transport, Service>()("ownmcp/engine/Transport") {
  static readonly layer = Layer.succeed(this)(native);
}

export const connect = (endpoint: Endpoint) => patient(native.attempt(endpoint));

export const dial = (endpoint: Endpoint) =>
  Transport.use((transport) => patient(transport.attempt(endpoint))).pipe(
    Effect.flatMap((duplex) => (duplex === "absent" ? Effect.fail(new EndpointAbsent({ endpoint: endpoint.path })) : Effect.succeed(duplex))),
  );
