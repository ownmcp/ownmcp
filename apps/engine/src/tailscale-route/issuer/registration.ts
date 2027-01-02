import { isVisible, readsAsWritten } from "@ownmcp.dev/contracts/shown-text";
import { Clock, Effect, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { scope } from "../checks.ts";
import { asJson, badRequest, full } from "./answers.ts";
import { grantTypes, responseTypes } from "./discovery.ts";
import type { Issuer } from "./issuer.ts";
import { redirectOf } from "./redirects.ts";
import type { OwnerBinding } from "./rows.ts";
import { clientIdFrom, type Random } from "./secrets.ts";

const Metadata = Schema.fromJsonString(
  Schema.Struct({
    client_name: Schema.optionalKey(Schema.String),
    redirect_uris: Schema.optionalKey(Schema.Array(Schema.String)),
    response_types: Schema.optionalKey(Schema.Array(Schema.String)),
    grant_types: Schema.optionalKey(Schema.Array(Schema.String)),
    token_endpoint_auth_method: Schema.optionalKey(Schema.String),
  }),
);

const decodeMetadata = Schema.decodeUnknownOption(Metadata);

const maxNameBytes = 256;

const maxRedirects = 8;

const maxRedirectBytes = 2048;

export const unnamed = "An assistant";

const invalid = (reason: string) => asJson(badRequest("invalid_client_metadata", reason));

const invalidRedirect = asJson(badRequest("invalid_redirect_uri", "Each redirect is an http address on 127.0.0.1, [::1] or localhost without a user name and a fragment."));

const refusalOf = ({ client_name = "", redirect_uris = [], response_types = responseTypes, grant_types = grantTypes, token_endpoint_auth_method = "none" }: typeof Metadata.Type) => {
  if (Buffer.byteLength(client_name) > maxNameBytes) return invalid(`client_name exceeds ${maxNameBytes} bytes.`);
  if (!readsAsWritten(client_name)) return invalid("client_name holds a control character, one that turns the writing direction or half of an emoji.");
  if (redirect_uris.length > maxRedirects) return invalid(`redirect_uris holds more than ${maxRedirects} addresses.`);
  if (redirect_uris.some((redirect) => Buffer.byteLength(redirect) > maxRedirectBytes)) return invalid(`An address in redirect_uris exceeds ${maxRedirectBytes} bytes.`);
  if (!response_types.includes("code")) return invalid("response_types has to hold code.");
  if (!grant_types.includes("authorization_code")) return invalid("grant_types has to hold authorization_code.");
  if (token_endpoint_auth_method !== "none") return invalid("token_endpoint_auth_method has to be none.");
  return redirect_uris.length === 0 || redirect_uris.some((redirect) => redirectOf(redirect) === undefined) ? invalidRedirect : undefined;
};

export const registerWith = (issuer: Issuer, binding: OwnerBinding, random: Random) => (body: string) =>
  Effect.gen(function* () {
    const metadata = decodeMetadata(body);
    if (Option.isNone(metadata)) return invalid("The registration is no JSON object of the expected form.");
    const refusal = refusalOf(metadata.value);
    if (refusal !== undefined) return refusal;
    const { redirect_uris: redirects = [], client_name } = metadata.value;
    const name = client_name === undefined || !isVisible(client_name) ? unnamed : client_name;
    yield* issuer.provisioned;
    const clientId = yield* clientIdFrom(random, (id) => Option.isSome(issuer.held({ issuer: binding.issuer, clientId: id })));
    yield* issuer.register({ clientId, name, redirects });
    return HttpServerResponse.jsonUnsafe(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor((yield* Clock.currentTimeMillis) / 1000),
        client_name: name,
        redirect_uris: redirects,
        response_types: responseTypes,
        grant_types: grantTypes,
        token_endpoint_auth_method: "none",
        scope,
      },
      { status: 201 },
    );
  }).pipe(Effect.catchTag("RegistrationsFull", ({ freeAt }) => Effect.map(Clock.currentTimeMillis, (now) => asJson(full(Math.max(1, Math.ceil((freeAt - now) / 1000)))))));
