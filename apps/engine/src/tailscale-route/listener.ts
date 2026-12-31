import { Context, Effect, Layer, type Scope } from "effect";
import { HttpRouter, HttpServer, type HttpServerError } from "effect/http";
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import { closeGrace } from "../session.ts";
import { maxBodyBytes, originOf, type Place } from "./checks.ts";
import { type Ending, makeRegistries, type Options, type Registries } from "./registries.ts";
import { type Access, makeDoor, type OtherRoutes, routesOf } from "./routes.ts";

export type ListenerOptions = Place & Pick<Options, "frontOf"> & Partial<Pick<Options, "bodyWithin">> & { readonly access: Access; readonly routes?: OtherRoutes; readonly opensFor?: (path: string) => boolean };

export type Listener = Omit<Registries, "answer" | "cutStored"> & { readonly port: number; readonly quiet: Effect.Effect<void>; readonly admit: Effect.Effect<void> };

const orderly: Ending = { grace: closeGrace, refusals: "500 millis" };

export const openListener = ({ host, prefix, access, routes: others, frontOf, bodyWithin = "30 seconds", opensFor }: ListenerOptions): Effect.Effect<Listener, HttpServerError.ServeError, Scope.Scope> =>
  Effect.gen(function* () {
    const { answer, refuse, close, cutStored, ...ends } = yield* makeRegistries({ origin: originOf({ host }), frontOf, standingOf: access.standingOf, bodyWithin });
    const door = makeDoor(opensFor);
    yield* access.onEnd(({ registration, ended }) => {
      switch (ended) {
        case "registration":
          return Effect.asVoid(ends.end(registration, orderly));
        case "family":
          return Effect.andThen(cutStored(registration, "answers"), ends.endListens(registration));
        case "token":
          return cutStored(registration, "answersAndListens");
      }
    });
    const server = BunHttpServer.layerServer({ hostname: "127.0.0.1", port: 0, development: false, maxRequestBodySize: 2 * maxBodyBytes, gracefulShutdownTimeout: "500 millis" });
    const served = yield* Layer.build(Layer.provideMerge(HttpRouter.serve(routesOf({ host, prefix }, access, { answer }, door, others), { disableLogger: true, disableListenLog: true }), server));
    const closed: Registries["close"] = (ending) => Effect.andThen(door.shut, close(ending));
    yield* Effect.addFinalizer(() => closed(orderly));
    const { address } = Context.get(served, HttpServer.HttpServer);
    if (address._tag === "UnixPathAddress") return yield* Effect.die(new Error("The HTTP route listens on no port."));
    return { ...ends, port: address.port, refuse: Effect.andThen(door.shut, refuse), quiet: door.quiet, admit: door.admit, close: closed };
  });
