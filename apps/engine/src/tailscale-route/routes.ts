import { mcpPath } from "@ownmcp.dev/front/server";
import { Effect, Latch, type Scope } from "effect";
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from "effect/http";
import { answered, checkedAt, type Place, unavailable } from "./checks.ts";
import type { OnEnd } from "./issuer/issuer.ts";
import type { Bearer, Registries, Standing } from "./registries.ts";

export type Access = {
  readonly verify: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<Bearer, HttpServerResponse.HttpServerResponse>;
  readonly standingOf: (bearer: Bearer) => Standing;
  readonly onEnd: (listener: OnEnd) => Effect.Effect<void, never, Scope.Scope>;
};

export type OtherRoutes = (router: HttpRouter.HttpRouter) => Effect.Effect<void>;

export const makeDoor = (opensFor: (path: string) => boolean = () => true) => {
  let admits = opensFor;
  const quiet = Latch.makeUnsafe(true);
  let running = 0;
  let isShut = false;
  const entered = Effect.acquireRelease(
    Effect.sync(() => {
      running += 1;
      quiet.closeUnsafe();
    }),
    () =>
      Effect.sync(() => {
        running -= 1;
        if (running === 0) quiet.openUnsafe();
      }),
  );
  return {
    through: <E, R>(route: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ url }) => (isShut || !admits(url.replace(/\?.*$/s, "")) ? Effect.succeed(unavailable) : Effect.andThen(entered, route))),
    admit: Effect.sync(() => void (admits = () => true)),
    shut: Effect.sync(() => void (isShut = true)),
    quiet: quiet.await,
  };
};

export type Door = ReturnType<typeof makeDoor>;

export const routesOf = (place: Place, { verify }: Access, { answer }: Pick<Registries, "answer">, { through }: Door, others: OtherRoutes = () => Effect.void) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      yield* router.addGlobalMiddleware((route) => answered(checkedAt(place)(through(route))));
      yield* others(router);
      yield* router.add(
        "*",
        mcpPath,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          return yield* Effect.matchEffect(verify(request), { onFailure: Effect.succeed, onSuccess: (bearer) => answer(request, bearer) });
        }),
      );
    }),
  );
