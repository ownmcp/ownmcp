import { mcpPath } from "@ownmcp.dev/front/server";
import { Context } from "effect";
import type { HttpServerRequest } from "effect/http";
import type { OwnerBinding } from "./rows.ts";

export type Owner = Omit<OwnerBinding, "resource">;

export class RouteOwner extends Context.Service<RouteOwner, Owner>()("ownmcp/engine/RouteOwner") {}

export const RouteInstance = Context.Reference<string | undefined>("ownmcp/engine/RouteInstance", { defaultValue: () => undefined });

export const bindingOf = (owner: Owner): OwnerBinding => {
  const issuer = new URL(owner.issuer).origin;
  return { ...owner, issuer, resource: `${issuer}${mcpPath}` };
};

const ascii = /^[ -~]*$/;

const encodedLogin = /^=\?utf-8\?q\?[^? ]*\?=(?: =\?utf-8\?q\?[^? ]*\?=)*$/i;

const encodedWord = / ?=\?utf-8\?q\?([^? ]*)\?=/gi;

const decodedLogin = (login: string) => {
  if (!encodedLogin.test(login)) return login;
  const text = login.replaceAll(encodedWord, "$1").replaceAll("_", " ");
  return Buffer.from(text.replaceAll(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), "latin1").toString("utf8");
};

export type Login = "owner" | "foreign" | "absent";

export const loginOf = ({ headers }: HttpServerRequest.HttpServerRequest, { login }: OwnerBinding): Login => {
  const received = headers["tailscale-user-login"];
  if (received === undefined || received === "") return "absent";
  return (ascii.test(login) ? received : decodedLogin(received)) === login ? "owner" : "foreign";
};
