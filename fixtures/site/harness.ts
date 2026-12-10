import { connect } from "node:net";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { type AccountId, csrfHeader, FixtureSite, layerAt } from "./site.ts";

export const startSite = async (port = 0) => {
  const scope = await Effect.runPromise(Scope.make());
  const context = await Effect.runPromise(Layer.buildWithScope(layerAt(port), scope));
  return {
    site: Context.get(context, FixtureSite),
    run: <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};

export const composeToken = async (origin: string, conversation: string, headers: Readonly<Record<string, string>>) => {
  const body: unknown = await (await fetch(`${origin}/api/conversations/${conversation}/compose`, { headers })).json();
  return typeof body === "object" && body !== null && "token" in body && typeof body.token === "string" ? body.token : "";
};

export const signIn = async (origin: string, account: AccountId) => {
  const response = await fetch(`${origin}/session`, { method: "POST", body: JSON.stringify({ account }) });
  const pairs = response.headers.getSetCookie().map((header) => header.split(";")[0] ?? "");
  const csrf = pairs.find((pair) => pair.startsWith("csrf="))?.slice("csrf=".length) ?? "";
  return { response, cookie: pairs.join("; "), csrf, headers: { cookie: pairs.join("; "), [csrfHeader]: csrf } };
};

export type RawResponse =
  | { readonly status: number; readonly headers: ReadonlyMap<string, string>; readonly body: string }
  | { readonly status: "closed"; readonly received: number };

export const openConnection = async (origin: string, localPort?: number) => {
  const url = new URL(origin);
  const socket = connect({ port: Number(url.port), host: url.hostname, localAddress: url.hostname, localPort });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  let buffer = Buffer.alloc(0);
  let closed = false;
  let wake = () => {};
  const ended = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    wake();
  });
  socket.on("close", () => {
    closed = true;
    wake();
  });
  socket.on("error", () => {});

  const next = async (): Promise<RawResponse> => {
    for (;;) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end !== -1) {
        const [statusLine = "", ...lines] = buffer.subarray(0, end).toString("latin1").split("\r\n");
        const headers = new Map(lines.map((line) => [line.slice(0, line.indexOf(":")).trim().toLowerCase(), line.slice(line.indexOf(":") + 1).trim()] as const));
        const length = Number(headers.get("content-length") ?? "0");
        if (buffer.length >= end + 4 + length) {
          const body = buffer.subarray(end + 4, end + 4 + length).toString("utf8");
          buffer = buffer.subarray(end + 4 + length);
          return { status: Number(statusLine.split(" ")[1]), headers, body };
        }
      }
      if (closed) return { status: "closed", received: buffer.length };
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };

  return {
    localPort: socket.localPort,
    ended,
    send: (method: string, path: string, options: { readonly headers?: Readonly<Record<string, string>>; readonly body?: string } = {}) => {
      const body = options.body ?? "";
      const headers = { host: url.host, "content-length": String(Buffer.byteLength(body)), ...options.headers };
      const head = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
      socket.write(`${method} ${path} HTTP/1.1\r\n${head.join("\r\n")}\r\n\r\n${body}`);
      return next();
    },
    close: () => {
      socket.destroy();
    },
    reset: () => {
      socket.resetAndDestroy();
      return ended;
    },
  };
};
