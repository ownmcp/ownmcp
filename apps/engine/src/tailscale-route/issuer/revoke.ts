import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { asJson, badRequest, invalidGrant } from "./answers.ts";
import type { Issuer } from "./issuer.ts";
import { isRepeated, valueOf } from "./parameters.ts";
import type { OwnerBinding } from "./rows.ts";

const incomplete = asJson(badRequest("invalid_request", "The revocation needs token and client_id once."));

export const revokeWith = (issuer: Issuer, binding: OwnerBinding) => (parameters: URLSearchParams) => {
  const [token, clientId] = [valueOf(parameters, "token"), valueOf(parameters, "client_id")];
  if (isRepeated(parameters) || token === undefined || clientId === undefined) return Effect.succeed(incomplete);
  return Effect.map(issuer.revoke({ issuer: binding.issuer, clientId }, token), (revoked) => (revoked === "foreign" ? asJson(invalidGrant) : HttpServerResponse.empty({ status: 200 })));
};
