import { Context, Effect, Layer, type Scope } from "effect";
import { HttpRouter, HttpServer, type HttpServerError } from "effect/http";
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import { maxBodyBytes, originOf, type Place } from "./checks.ts";
import { makeRegistries, type Options, type Registries } from "./registries.ts";
import { type Access, type OtherRoutes, routesOf } from "./routes.ts";

export type ListenerOptions = Place & Pick<Options, "frontOf"> & Partial<Pick<Options, "bodyWithin">> & { readonly access: Access; readonly routes?: OtherRoutes };

export type Listener = Omit<Registries, "answer" | "close"> & { readonly port: number };

export const openListener = ({ host, prefix, access, routes: others, frontOf, bodyWithin = "30 seconds" }: ListenerOptions): Effect.Effect<Listener, HttpServerError.ServeError, Scope.Scope> =>
  Effect.gen(function* () {
    const { answer, close, ...ends } = yield* makeRegistries({ origin: originOf({ host }), frontOf, isCurrent: access.isCurrent, bodyWithin });
    const server = BunHttpServer.layerServer({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 2 * maxBodyBytes, gracefulShutdownTimeout: "500 millis" });
    const routes = routesOf({ host, prefix }, access, { answer, close, ...ends }, others);
    const served = yield* Layer.build(Layer.provideMerge(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }), server));
    yield* Effect.addFinalizer(() => close);
    const { address } = Context.get(served, HttpServer.HttpServer);
    if (address._tag === "UnixPathAddress") return yield* Effect.die(new Error("The HTTP route listens on no port."));
    return { ...ends, port: address.port };
  });
