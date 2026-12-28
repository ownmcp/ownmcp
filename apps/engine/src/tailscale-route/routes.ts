import { mcpPath } from "@ownmcp/front/server";
import { Effect } from "effect";
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from "effect/http";
import { answered, checkedAt, type Place } from "./checks.ts";
import type { Bearer, Registries } from "./registries.ts";

export type Access = {
  readonly verify: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<Bearer, HttpServerResponse.HttpServerResponse>;
  readonly isCurrent: (bearer: Bearer) => boolean;
};

export type OtherRoutes = (router: HttpRouter.HttpRouter) => Effect.Effect<void>;

export const routesOf = (place: Place, { verify }: Access, { answer }: Registries, others: OtherRoutes = () => Effect.void) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      yield* router.addGlobalMiddleware((route) => answered(checkedAt(place)(route)));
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
