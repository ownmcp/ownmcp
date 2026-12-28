import { HttpServerResponse } from "effect/http";
import { resourceDocument, scope } from "../checks.ts";
import type { OwnerBinding } from "./rows.ts";

export const oauthPaths = { register: "/oauth/register", authorize: "/oauth/authorize", token: "/oauth/token", revoke: "/oauth/revoke" } as const;

export const issuerDocument = "/.well-known/oauth-authorization-server";

export const instanceDocument = "/.well-known/ownmcp/instance";

export const grantTypes = ["authorization_code", "refresh_token"] as const;

export const responseTypes = ["code"] as const;

export const documentsOf = ({ issuer, resource }: OwnerBinding, instance: string | undefined) =>
  [
    ...(instance === undefined ? [] : [[instanceDocument, HttpServerResponse.jsonUnsafe({ instance })] as const]),
    [resourceDocument, HttpServerResponse.jsonUnsafe({ resource, authorization_servers: [issuer], scopes_supported: [scope], bearer_methods_supported: ["header"] })],
    [
      issuerDocument,
      HttpServerResponse.jsonUnsafe({
        issuer,
        registration_endpoint: `${issuer}${oauthPaths.register}`,
        authorization_endpoint: `${issuer}${oauthPaths.authorize}`,
        token_endpoint: `${issuer}${oauthPaths.token}`,
        revocation_endpoint: `${issuer}${oauthPaths.revoke}`,
        response_types_supported: responseTypes,
        response_modes_supported: ["query"],
        grant_types_supported: grantTypes,
        scopes_supported: [scope],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      }),
    ],
  ] as const;
