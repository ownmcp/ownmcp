import { Effect, Option } from "effect";
import { HttpServerResponse } from "effect/http";
import { scope } from "../checks.ts";
import { asPage, unknownCallback, unknownClient } from "./answers.ts";
import type { Issuer } from "./issuer.ts";
import { isRepeated, namesResource, scopesOf, valueOf } from "./parameters.ts";
import { isRegistered } from "./redirects.ts";
import type { OwnerBinding } from "./rows.ts";
import type { Random } from "./secrets.ts";

const challengeShape = /^[A-Za-z0-9_-]{43}$/;

const errorOf = (parameters: URLSearchParams, resource: string) => {
  const responseType = valueOf(parameters, "response_type");
  if (isRepeated(parameters) || responseType === undefined) return "invalid_request";
  if (responseType !== "code") return "unsupported_response_type";
  if (valueOf(parameters, "code_challenge_method") !== "S256" || !challengeShape.test(valueOf(parameters, "code_challenge") ?? "")) return "invalid_request";
  if (!namesResource(parameters, resource)) return "invalid_target";
  return scopesOf(parameters).includes(scope) ? undefined : "invalid_scope";
};

export const authorizeWith = (issuer: Issuer, binding: OwnerBinding, random: Random) => (parameters: URLSearchParams) =>
  Effect.gen(function* () {
    const held = yield* issuer.usable({ issuer: binding.issuer, clientId: valueOf(parameters, "client_id") ?? "" });
    if (Option.isNone(held)) return asPage(unknownClient);
    const { registration, generation, family, redirects } = held.value;
    const redirect = valueOf(parameters, "redirect_uri");
    if (redirect === undefined || !isRegistered(redirect, redirects)) return asPage(unknownCallback);
    const returned = (outcome: Readonly<Record<string, string>>) => {
      const state = valueOf(parameters, "state");
      const answer = new URLSearchParams({ ...outcome, iss: binding.issuer, ...(state === undefined ? {} : { state }) });
      return HttpServerResponse.redirect(`${redirect}${redirect.includes("?") ? "&" : "?"}${answer}`, { headers: { "referrer-policy": "no-referrer" } });
    };
    const error = errorOf(parameters, binding.resource);
    if (error !== undefined) return returned({ error });
    const challenge = valueOf(parameters, "code_challenge") ?? "";
    return returned({ code: yield* issuer.codes.issue({ registration, generation, family, proof: { redirect, challenge } }, random) });
  });
