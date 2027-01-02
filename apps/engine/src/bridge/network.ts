import { type Network, NotConnected, RequestRefused, type WebSocketOptions } from "@ownmcp.dev/bridge-sdk";
import { allowsRequest, type Capabilities, type SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { type Reach, within } from "./reach.ts";

const { fetch, WebSocket } = globalThis;

const redirectsFollowed = 20;

const ownedByTheEngine = /^(?:host|content-length|transfer-encoding|connection|upgrade|expect|te|trailer|sec-websocket-.*)$/iu;

const forFetch: ReadonlySet<string> = new Set(["https:", "http:"]);
const forSockets: ReadonlySet<string> = new Set(["wss:", "ws:"]);

const redirects: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const readsAlone: ReadonlySet<string> = new Set(["GET", "HEAD"]);

const describesTheBody = ["content-type", "content-encoding", "content-language", "content-location"];

type Sent = { readonly method: string; readonly address: string; readonly body: Exclude<RequestInit["body"], undefined> };

const headersOf = (given: ConstructorParameters<typeof Headers>[0], host: string) => {
  const headers = new Headers(given);
  for (const name of [...headers.keys()].filter((name) => ownedByTheEngine.test(name))) headers.delete(name);
  headers.set("host", host);
  return headers;
};

const isOfTheConnection = (cause: unknown): cause is Error & { readonly code: string } => cause instanceof Error && "code" in cause && typeof cause.code === "string";

const codeOf = (cause: unknown) => (isOfTheConnection(cause) ? cause.code : cause instanceof Error ? cause.name : "unknown");

const withoutAddress = (cause: unknown) => (isOfTheConnection(cause) ? Object.assign(new TypeError("The connection failed."), { code: cause.code }) : cause);

const readers = ["arrayBuffer", "blob", "bytes", "formData", "json", "text"] as const;

const dropped = async ({ body }: Response) => {
  await body?.cancel().catch(() => undefined);
};

const answerOf = (made: Response, url: URL): Response =>
  Object.defineProperties(made, {
    url: { value: url.href },
    clone: { value: () => answerOf(Response.prototype.clone.call(made), url) },
    ...Object.fromEntries(
      readers.map((name) => [
        name,
        {
          value: async () => {
            try {
              return await (Response.prototype[name].call(made) as Promise<unknown>);
            } catch (cause) {
              throw withoutAddress(cause);
            }
          },
        },
      ]),
    ),
  });

const socketOf = (made: WebSocket, url: URL): WebSocket => {
  made.addEventListener("error", (event) => {
    const error = withoutAddress("error" in event && isOfTheConnection(event.error) ? event.error : Object.assign(new Error(), { code: "unknown" }));
    Object.defineProperties(event, { error: { value: error }, message: { value: "The connection failed." } });
  });
  return Object.defineProperty(made, "url", { value: url.href });
};

const nextOf = ({ method, body }: Sent, status: number, address: string): Sent => ((status === 303 && method !== "HEAD") || (method === "POST" && status < 303) ? { method: "GET", body: null, address } : { method, body, address });

export const networkOf = ({ requests }: Pick<Capabilities, "requests">, site: SiteAddress | undefined, reach: Reach): Network => {
  const allowed = (method: string, address: string, protocols: ReadonlySet<string>) => {
    if (!protocols.has(URL.parse(address)?.protocol ?? "") || !allowsRequest(requests, { method, address, ...(site === undefined ? {} : { site }) })) throw new RequestRefused({ origin: URL.parse(address)?.origin ?? "null" });
    return new URL(address);
  };

  const reached = async (url: URL, signal: AbortSignal | null, hasSent = false) => {
    try {
      const { href, serverName } = await within(reach(url, signal), signal);
      return { href, tls: { rejectUnauthorized: true, ...(serverName === undefined ? {} : { serverName }) } };
    } catch (cause) {
      signal?.throwIfAborted();
      throw hasSent || cause instanceof RequestRefused ? cause : new NotConnected({ origin: url.origin, code: codeOf(cause) });
    }
  };

  return {
    fetch: async (input, { method, headers, body, signal, redirect } = {}) => {
      const request = input instanceof Request ? input : undefined;
      const given = new Headers(headers ?? request?.headers);
      const limit = signal ?? request?.signal ?? null;
      const mode = redirect ?? request?.redirect ?? "follow";
      let next: Sent = { method: (method ?? request?.method ?? "GET").toUpperCase(), address: request?.url ?? String(input), body: body ?? request?.body ?? null };
      for (let followed = 0; ; followed += 1) {
        const url = allowed(next.method, next.address, forFetch);
        const { href, tls } = await reached(url, limit, followed > 0);
        const answered = fetch(href, { method: next.method, headers: headersOf(given, url.host), redirect: "manual", keepalive: readsAlone.has(next.method), proxy: false, signal: limit, tls, ...(next.body === null ? {} : { body: next.body }) });
        const response = answerOf(
          await answered.catch((cause: unknown) => {
            limit?.throwIfAborted();
            throw withoutAddress(cause);
          }),
          url,
        );
        if (!redirects.has(response.status) || mode === "manual") return response;
        if (mode === "error") {
          await dropped(response);
          throw new TypeError("The address answers with a redirect.");
        }
        const location = response.headers.get("location");
        if (location === null || !URL.canParse(location, url.href)) return response;
        const target = new URL(location, url);
        const following = nextOf(next, response.status, target.href);
        if (target.origin !== url.origin || followed === redirectsFollowed || following.body instanceof ReadableStream) return response;
        await dropped(response);
        if (following.body === null) for (const name of describesTheBody) given.delete(name);
        next = following;
      }
    },
    webSocket: async (address, { protocols, headers, signal = null }: WebSocketOptions = {}) => {
      const url = allowed("GET", address, forSockets);
      if (url.href.includes("#")) throw new RequestRefused({ origin: url.origin });
      const { href, tls } = await reached(url, signal);
      signal?.throwIfAborted();
      return socketOf(new WebSocket(href, { headers: Object.fromEntries(headersOf(headers, url.host)), tls, ...(protocols === undefined ? {} : { protocols: [...protocols] }) }), url);
    },
  };
};

const originOf = (address: unknown) => URL.parse(address instanceof Request ? address.url : String(address))?.origin ?? "null";

class RefusedConnection {
  constructor(address: unknown) {
    throw new RequestRefused({ origin: originOf(address) });
  }
}

export const replaceGlobals = (current: () => Network | undefined) => {
  const replaced = async (input: string | URL | Request, init?: RequestInit) => {
    const network = current();
    if (network === undefined) throw new RequestRefused({ origin: originOf(input) });
    return network.fetch(input, init);
  };
  Object.assign(globalThis, { fetch: Object.assign(replaced, { preconnect: () => undefined }), WebSocket: RefusedConnection, EventSource: RefusedConnection });
};
