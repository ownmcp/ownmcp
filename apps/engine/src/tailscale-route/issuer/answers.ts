import { HttpServerResponse } from "effect/http";
import type { Login } from "./binding.ts";

export type Refusal = { readonly status: number; readonly error: string; readonly reason: string; readonly next: string; readonly retryAfter?: number };

export type Render = (refusal: Refusal) => HttpServerResponse.HttpServerResponse;

const addAgain = "Remove OwnMCP in the assistant and add it again.";

const startAgain = "Then start the sign-in again.";

export const notOwner: Readonly<Record<Exclude<Login, "owner">, Refusal>> = {
  foreign: { status: 403, error: "access_denied", reason: "The Tailscale login of this request is not the login of the owner.", next: `Sign this computer in to Tailscale with the login of the device that runs OwnMCP. ${startAgain}` },
  absent: { status: 403, error: "access_denied", reason: "This request carries no Tailscale login. A tagged device sends none.", next: `Use a computer that is signed in to Tailscale with the login of the device that runs OwnMCP. ${startAgain}` },
};

export const tooMany = (retryAfter: number): Refusal => ({ status: 429, error: "temporarily_unavailable", reason: "Too many sign-in requests arrived within one minute.", next: "Wait one minute and start the sign-in again.", retryAfter });

export const full = (retryAfter: number): Refusal => ({ status: 429, error: "temporarily_unavailable", reason: "Too many assistants registered and have not signed in yet.", next: "Finish a sign-in or try again later.", retryAfter });

export const closed: Refusal = { status: 503, error: "temporarily_unavailable", reason: "OwnMCP cannot open its registrations right now.", next: 'Unlock the device that runs OwnMCP and start the sign-in again. If this page comes back, run "ownmcp storage check" on that device.', retryAfter: 1 };

export const unknownClient: Refusal = { status: 400, error: "invalid_request", reason: "This device has no registration of this assistant.", next: addAgain };

export const unknownCallback: Refusal = { status: 400, error: "invalid_request", reason: "The assistant did not register the return address of this request.", next: addAgain };

export const badRequest = (error: string, reason: string, status = 400): Refusal => ({ status, error, reason, next: addAgain });

export const invalidGrant = badRequest("invalid_grant", "The code or the token is not valid.");

const headersOf = ({ retryAfter }: Refusal): Readonly<Record<string, string>> => (retryAfter === undefined ? {} : { "retry-after": String(retryAfter) });

export const asJson: Render = (refusal) => HttpServerResponse.jsonUnsafe({ error: refusal.error, error_description: refusal.reason }, { status: refusal.status, headers: headersOf(refusal) });

const pageHeaders = {
  "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

export const asPage: Render = (refusal) =>
  HttpServerResponse.text(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>OwnMCP sign-in stopped</title></head><body><h1>The sign-in stopped</h1><p>${refusal.reason}</p><p>${refusal.next}</p></body></html>`,
    { status: refusal.status, contentType: "text/html; charset=utf-8", headers: { ...pageHeaders, ...headersOf(refusal) } },
  );
