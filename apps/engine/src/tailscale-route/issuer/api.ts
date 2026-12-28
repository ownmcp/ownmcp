import { Effect, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { refusedBody, unauthorized, unavailable } from "../checks.ts";
import type { Access, OtherRoutes } from "../routes.ts";
import { asJson, asPage, badRequest, closed, notOwner, type Render, tooMany } from "./answers.ts";
import { authorizeWith } from "./authorize.ts";
import { bindingOf, loginOf, RouteInstance, RouteOwner } from "./binding.ts";
import { documentsOf, oauthPaths } from "./discovery.ts";
import { IssuerStore, type IssuerUnavailable } from "./issuer.ts";
import { type LimitKey, makeLimiter } from "./limiter.ts";
import { registerWith } from "./registration.ts";
import { revokeWith } from "./revoke.ts";
import { makeToken } from "./token.ts";

export type SignIn = { readonly access: Access; readonly routes: OtherRoutes };

type Answer = Effect.Effect<HttpServerResponse.HttpServerResponse, IssuerUnavailable>;

export const maxFormBytes = 131_072;

const bodyWithin = "30 seconds";

const form = "application/x-www-form-urlencoded";

const bearerOf = ({ headers }: HttpServerRequest.HttpServerRequest) => /^bearer +(.*)$/i.exec(headers.authorization ?? "")?.[1];

const otherMethod = (allowed: string) => HttpServerResponse.empty({ status: 405, headers: { allow: allowed } });

const mediaTypeOf = ({ headers }: HttpServerRequest.HttpServerRequest) => headers["content-type"]?.split(";")[0]?.trim().toLowerCase();

const queryOf = ({ url }: HttpServerRequest.HttpServerRequest) => new URLSearchParams(url.includes("?") ? url.slice(url.indexOf("?") + 1) : "");

const posted = (mediaType: string, answer: (body: string) => Answer) => (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    if (mediaTypeOf(request) !== mediaType) return asJson(badRequest("invalid_request", `The content type has to be ${mediaType}.`, 415));
    const refusal = yield* refusedBody(request, bodyWithin, maxFormBytes);
    if (Option.isSome(refusal)) return asJson(badRequest("invalid_request", "The body did not arrive whole within its limits.", refusal.value));
    return yield* answer(yield* Effect.orDie(request.text));
  });

export const openSignIn = Effect.gen(function* () {
  const issuer = yield* IssuerStore;
  const random = yield* SecureRandom.SecureRandom;
  const binding = bindingOf(yield* RouteOwner);
  const instance = yield* RouteInstance;
  const limit = yield* makeLimiter;
  const token = makeToken(issuer, binding, random);
  const revoke = revokeWith(issuer, binding);
  const authorize = authorizeWith(issuer, binding, random);
  yield* Effect.exit(issuer.provisioned);
  yield* Effect.exit(issuer.bind(binding));

  const verify: Access["verify"] = (request) =>
    Effect.gen(function* () {
      if (loginOf(request, binding) !== "owner") return yield* Effect.fail(HttpServerResponse.empty({ status: 403 }));
      const access = bearerOf(request);
      if (access === undefined) return yield* Effect.fail(unauthorized(binding.issuer));
      const bearer = yield* Effect.mapError(issuer.verify(access), () => unavailable);
      return yield* Option.match(bearer, { onNone: () => Effect.fail(unauthorized(binding.issuer, "invalid_token")), onSome: Effect.succeed });
    });

  const ofOwner = (key: LimitKey, allowed: "GET" | "POST", render: Render, answer: (request: HttpServerRequest.HttpServerRequest) => Answer) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const login = loginOf(request, binding);
      if (login !== "owner") return render(notOwner[login]);
      if (request.method !== allowed) return otherMethod(allowed);
      const wait = yield* limit(key);
      if (Option.isSome(wait)) return render(tooMany(wait.value));
      return yield* Effect.catchTag(answer(request), "IssuerUnavailable", () => Effect.succeed(render(closed)));
    });

  const document = (answer: HttpServerResponse.HttpServerResponse) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { method } = request;
      const wait = loginOf(request, binding) === "owner" ? Option.none<number>() : yield* limit("documents");
      if (Option.isSome(wait)) return asJson(tooMany(wait.value));
      return method === "GET" || method === "HEAD" ? answer : otherMethod("GET, HEAD");
    });

  const parsed = (answer: (parameters: URLSearchParams) => Answer) => posted(form, (body) => answer(new URLSearchParams(body)));

  const routes: OtherRoutes = (router) =>
    Effect.gen(function* () {
      for (const [path, answer] of documentsOf(binding, instance)) yield* router.add("*", path, document(answer));
      yield* router.add("*", oauthPaths.register, ofOwner("owner", "POST", asJson, posted("application/json", registerWith(issuer, binding, random))));
      yield* router.add("*", oauthPaths.authorize, ofOwner("authorize", "GET", asPage, (request) => authorize(queryOf(request))));
      yield* router.add("*", oauthPaths.token, ofOwner("owner", "POST", asJson, parsed(token)));
      yield* router.add("*", oauthPaths.revoke, ofOwner("owner", "POST", asJson, parsed(revoke)));
    });

  return { access: { verify, standingOf: issuer.standingOf, onEnd: issuer.onEnd }, routes } satisfies SignIn;
});
