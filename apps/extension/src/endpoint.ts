import type { RequestOutcome, ToExtension } from "@ownmcp.dev/protocol/companion";

export type Asked = Pick<Extract<ToExtension, { readonly tag: "request" }>, "origin" | "method" | "url" | "headers" | "cookieHeaders" | "body" | "ceiling" | "send"> & { readonly deadline: number };

type WithoutDocument<O> = O extends { readonly document: string } ? Omit<O, "document"> : O;

export type Answered = WithoutDocument<RequestOutcome>;

export const endpoint = (token: string) => {
  const port = chrome.runtime.connect({ name: token });
  const closed = new AbortController();
  port.onDisconnect.addListener(() => closed.abort());

  const send = (asked: Asked): Answered | Promise<Answered> => {
    const target = URL.parse(asked.url, location.href);
    if (target === null || location.origin !== asked.origin || target.origin !== asked.origin) return { kind: "originDenied" };
    const headers = new Headers();
    const isSet = (header: string, value: string) => {
      try {
        headers.set(header, value);
        return true;
      } catch {
        return false;
      }
    };
    for (const [header, value] of Object.entries(asked.headers)) if (!isSet(header, value)) return { kind: "headerRefused", header };
    const cookies = String(Reflect.get(Document.prototype, "cookie", document))
      .split(";")
      .map((pair) => pair.trim());
    for (const [header, { cookie, transform }] of Object.entries(asked.cookieHeaders)) {
      const pair = cookies.find((entry) => entry.startsWith(`${cookie}=`));
      if (pair === undefined) return { kind: "cookieMissing", cookie, header };
      const value = pair.slice(cookie.length + 1);
      const isQuoted = value.length >= 2 && value.startsWith('"') && value.endsWith('"');
      if (!isSet(header, transform === "unquote" && isQuoted ? value.slice(1, -1) : value)) return { kind: "headerRefused", header };
    }
    const settable = new Request(target.href, { headers, mode: "same-origin" }).headers;
    for (const [header, value] of headers) if (settable.get(header) !== value) return { kind: "headerRefused", header };
    const left = asked.deadline - Date.now();
    if (left <= 0) return { kind: "expired" };
    if (!asked.send) return { kind: "ready" };
    const timeout = AbortSignal.timeout(left);
    const response = fetch(target.href, {
      method: asked.method,
      headers,
      body: asked.body === undefined ? null : Uint8Array.fromBase64(asked.body),
      mode: "same-origin",
      credentials: "include",
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.any([timeout, closed.signal]),
    });
    return read(response, asked.ceiling).catch((): Answered => ({ kind: timeout.aborted ? "timeout" : "failed" }));
  };

  const read = async (pending: Promise<Response>, ceiling: number): Promise<Answered> => {
    const response = await pending;
    if (response.type === "opaqueredirect") return { kind: "redirected" };
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    for (;;) {
      const piece = await reader?.read();
      if (piece === undefined || piece.done) break;
      size += piece.value.byteLength;
      if (size > ceiling) {
        await reader?.cancel();
        return { kind: "bodyTooLarge" };
      }
      chunks.push(piece.value);
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: "reply", status: response.status, headers: Object.fromEntries(response.headers), body: body.toBase64() };
  };

  port.onMessage.addListener(async (asked: Asked) => {
    let answered: Answered;
    try {
      answered = await send(asked);
    } catch {
      answered = { kind: "failed" };
    }
    if (!closed.signal.aborted) port.postMessage(answered);
  });
};
