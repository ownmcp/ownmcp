import type { ListenRefusal } from "@ownmcp.dev/front/leaving";
import { mcpPath, refusedRequest, withoutStore } from "@ownmcp.dev/front/server";
import { classOf } from "@ownmcp.dev/core/log";
import { ByteSize, Cause, Duration, Effect, Option } from "effect";
import { HttpIncomingMessage, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";

export type Place = { readonly host: string; readonly prefix: string };

export const originOf = ({ host }: Pick<Place, "host">) => `https://${host}`;

const empty = (status: number) => HttpServerResponse.empty({ status });

export const resourceDocument = `/.well-known/oauth-protected-resource${mcpPath}` as const;

export const scope = "mcp";

export const unauthorized = (origin: string, error?: "invalid_token") =>
  HttpServerResponse.empty({ status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}${resourceDocument}", scope="${scope}"${error === undefined ? "" : `, error="${error}"`}` } });

export const unavailable = HttpServerResponse.empty({ status: 503, headers: { "retry-after": "1" } });

const refused = (status: number, message: string, data?: { readonly limit: number }) =>
  HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: null, error: { code: -32600, message, ...(data === undefined ? {} : { data }) } }, { status });

export const maxBodyBytes = 1_048_576;

const tooLarge = refused(413, `The request body exceeds ${maxBodyBytes} bytes`, { limit: maxBodyBytes });

export const refusedListen = (request: string, { status, ...refusal }: ListenRefusal) => HttpServerResponse.jsonUnsafe(refusedRequest(request, refusal), { status });

const exceeds = ({ reason }: HttpServerError.HttpServerError) => reason._tag === "RequestParseError" && reason.reason === "BodyTooLarge";

export type BodyRefusal = 400 | 408 | 413;

export const refusedBody = (request: HttpServerRequest.HttpServerRequest, within: Duration.Input, limit: number) =>
  request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.fromInputUnsafe(limit)),
    Effect.as(Option.none<BodyRefusal>()),
    Effect.timeoutOrElse({ duration: within, orElse: () => Effect.succeedSome<BodyRefusal>(408) }),
    Effect.catchTag("HttpServerError", (error) => Effect.succeedSome<BodyRefusal>(exceeds(error) ? 413 : 400)),
  );

const bodyRefusals = { 400: empty(400), 408: refused(408, "The request body did not arrive in time"), 413: tooLarge };

export const readBody = (request: HttpServerRequest.HttpServerRequest, within: Duration.Input) => Effect.map(refusedBody(request, within, maxBodyBytes), Option.map((status) => bodyRefusals[status]));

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
      if (request.headers["tailscale-funnel-request"] !== undefined) return empty(403);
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
