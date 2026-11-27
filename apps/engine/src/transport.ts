import type { Effect } from "effect";
import type { Endpoint } from "./endpoint.ts";
import type { EngineError } from "./errors.ts";
import type { Duplex } from "./session.ts";
import { connectSocket, type Listener, listenSocket } from "./socket.ts";
import { connectPipe, listenPipe } from "./windows/pipe.ts";

export const listen = (endpoint: Endpoint, accept: (duplex: Duplex) => void, report: (error: Error) => void): Effect.Effect<Listener, EngineError> =>
  endpoint.kind === "socket" ? listenSocket(endpoint, accept) : listenPipe(endpoint, accept, report);

export const connect = (endpoint: Endpoint): Effect.Effect<Duplex | "absent", EngineError> => (endpoint.kind === "socket" ? connectSocket(endpoint) : connectPipe(endpoint));
