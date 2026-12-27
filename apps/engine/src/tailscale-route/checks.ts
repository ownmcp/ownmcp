import { withoutStore } from "@ownmcp/front/server";
import { classOf } from "@ownmcp/core/log";
import { ByteSize, Cause, Duration, Effect, Option } from "effect";
import { HttpIncomingMessage, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";

export type Place = { readonly host: string; readonly prefix: string };

export const originOf = ({ host }: Pick<Place, "host">) => `https://${host}`;

const empty = (status: number) => HttpServerResponse.empty({ status });

export const unauthorized = HttpServerResponse.empty({ status: 401, headers: { "www-authenticate": "Bearer" } });

export const unavailable = HttpServerResponse.empty({ status: 503, headers: { "retry-after": "1" } });

const refused = (status: number, message: string, data?: { readonly limit: number }) =>
  HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: null, error: { code: -32600, message, ...(data === undefined ? {} : { data }) } }, { status });

export const maxBodyBytes = 1_048_576;

const tooLarge = refused(413, `The request body exceeds ${maxBodyBytes} bytes`, { limit: maxBodyBytes });

const exceeds = ({ reason }: HttpServerError.HttpServerError) => reason._tag === "RequestParseError" && reason.reason === "BodyTooLarge";

export const readBody = (request: HttpServerRequest.HttpServerRequest, within: Duration.Input) =>
  request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.fromInputUnsafe(maxBodyBytes)),
    Effect.as(Option.none<HttpServerResponse.HttpServerResponse>()),
    Effect.timeoutOrElse({ duration: within, orElse: () => Effect.succeedSome(refused(408, "The request body did not arrive in time")) }),
    Effect.catchTag("HttpServerError", (error) => Effect.succeedSome(exceeds(error) ? tooLarge : empty(400))),
  );

const isLoopback = (address: Option.Option<string>) => Option.exists(address, (peer) => peer.startsWith("127."));

const below = (prefix: string, url: string) => (url.startsWith(`/${prefix}/`) ? url.slice(prefix.length + 1) : undefined);

export const checkedAt =
  (place: Place) =>
  <E, R>(route: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!isLoopback(request.peerAddress)) return empty(403);
      const url = below(place.prefix, request.url);
      if (url === undefined) return empty(404);
      const { host, origin } = request.headers;
      if (host !== place.host || (origin !== undefined && origin !== originOf(place))) return empty(403);
      return yield* Effect.provideService(route, HttpServerRequest.HttpServerRequest, request.modify({ url }));
    });

const responseTo = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.succeed(unavailable);
  const error = Cause.squash(cause);
  if (HttpServerError.isHttpServerError(error) && error.reason._tag === "RouteNotFound") return Effect.succeed(empty(404));
  return Effect.as(Effect.logError(`A request of the HTTP route ended in a defect: ${classOf(error)}`), empty(500));
};

export const answered = <E, R>(route: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R> =>
  Effect.map(Effect.catchCause(route, responseTo), withoutStore);
