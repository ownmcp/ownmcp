import type { CookieHeader } from "@ownmcp.dev/core/executor";

declare const location: { readonly origin: string; readonly href: string };
declare const document: { readonly cookie: string };

export type PageRequest = {
  readonly origin: string;
  readonly method: string;
  readonly url: string;
  readonly body: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly cookieHeaders: Readonly<Record<string, CookieHeader>>;
  readonly ceiling: number;
  readonly timeLimit: number;
  readonly notAfter: number | undefined;
  readonly send: boolean;
};

export type PageOutcome =
  | { readonly kind: "reply"; readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string }
  | { readonly kind: "originDenied" }
  | { readonly kind: "redirected" }
  | { readonly kind: "ceiling" }
  | { readonly kind: "cookie"; readonly name: string; readonly header: string; readonly url: string }
  | { readonly kind: "header"; readonly header: string }
  | { readonly kind: "timeout" }
  | { readonly kind: "ready" }
  | { readonly kind: "failed"; readonly message: string };

export const inPage = async (request: PageRequest): Promise<PageOutcome> => {
  const target = new URL(request.url, location.href);
  if (location.origin !== request.origin || target.origin !== request.origin) return { kind: "originDenied" };
  const headers = new Headers();
  const set = (header: string, value: () => string) => {
    try {
      headers.set(header, value());
      return true;
    } catch {
      return false;
    }
  };
  for (const [header, value] of Object.entries(request.headers)) if (!set(header, () => value)) return { kind: "header", header };
  const jar = document.cookie.split(";").map((pair) => pair.trim());
  for (const [header, { cookie, transform }] of Object.entries(request.cookieHeaders)) {
    const pair = jar.find((entry) => entry.startsWith(`${cookie}=`));
    if (pair === undefined) return { kind: "cookie", name: cookie, header, url: target.href };
    const value = pair.slice(cookie.length + 1);
    if (!set(header, () => (transform === "unquote" && value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value))) return { kind: "header", header };
  }
  const settable = new Request(target.href, { headers, mode: "same-origin" }).headers;
  for (const [header, value] of headers) if (settable.get(header) !== value) return { kind: "header", header };
  if (!request.send) return { kind: "ready" };
  const left = Math.min(request.timeLimit, (request.notAfter ?? Infinity) - Date.now());
  if (left <= 0) return { kind: "timeout" };
  const signal = AbortSignal.timeout(left);
  const lost = (error: unknown): PageOutcome => (signal.aborted ? { kind: "timeout" } : { kind: "failed", message: String(error) });
  let response: Response;
  try {
    response = await fetch(target.href, { method: request.method, headers, body: request.body, mode: "same-origin", credentials: "include", redirect: "manual", cache: "no-store", signal });
  } catch (error) {
    return lost(error);
  }
  if (response.type === "opaqueredirect") return { kind: "redirected" };
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  try {
    for (;;) {
      const read = await reader?.read();
      if (read === undefined || read.done) break;
      size += read.value.byteLength;
      if (size > request.ceiling) {
        await reader?.cancel();
        return { kind: "ceiling" };
      }
      chunks.push(read.value);
    }
  } catch (error) {
    return lost(error);
  }
  const whole = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    whole.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "reply", status: response.status, headers: Object.fromEntries(response.headers), body: new TextDecoder().decode(whole) };
};

export const markerOf = (binding: string) => `globalThis.ownmcpBinding = ${JSON.stringify(binding)}; addEventListener("pagehide", () => { globalThis.ownmcpBinding = undefined; }); true`;

export const expressionOf = (binding: string, request: PageRequest) =>
  `"use strict"; (async (binding, request) => globalThis.ownmcpBinding === binding ? (${inPage.toString()})(request) : undefined)(${JSON.stringify(binding)}, ${JSON.stringify(request)})`;
