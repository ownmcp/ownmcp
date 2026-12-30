import { Effect } from "effect";

const mebibyte = 1024 * 1024;

const posing = `","sessionId":"${"A".repeat(32)}"}`;

const filled = (size: number) => `"x".repeat(${size}) + ${JSON.stringify(posing)}`;

export const echo = Effect.map(
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        maxRequestBodySize: 32 * mebibyte,
        websocket: { maxPayloadLength: 32 * mebibyte, message: (socket, message) => void socket.send(message) },
        fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("<!doctype html><title>Echo</title>", { headers: { "content-type": "text/html", "access-control-allow-origin": "*" } })),
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  ),
  ({ port }) => `127.0.0.1:${port}`,
);

export const largeText = filled(17 * mebibyte);

export const larges = {
  "a post of 8 MiB": { methods: ["Network.requestWillBeSent"], script: (host: string) => `fetch("http://${host}/", { method: "POST", body: ${filled(8 * mebibyte)} }).then(({ status }) => status === 200)` },
  "a data: address of 17 MiB": { methods: ["Network.requestWillBeSent", "Network.responseReceived"], script: () => `fetch("data:text/plain," + ${largeText}).then(({ status }) => status === 200)` },
  "a WebSocket message of 17 MiB": {
    methods: ["Network.webSocketFrameSent", "Network.webSocketFrameReceived"],
    script: (host: string) => `new Promise((resolve) => { const socket = new WebSocket("ws://${host}/"); socket.onopen = () => socket.send(${largeText}); socket.onmessage = () => resolve(true); socket.onerror = () => resolve(false); })`,
  },
} as const;

export const largeNames = Object.keys(larges) as ReadonlyArray<keyof typeof larges>;

export const largePages = {
  "a window with a name of 17 MiB": { methods: ["Page.windowOpen"], script: `window.open("about:blank", ${largeText}); true` },
  "an iframe with a name of 17 MiB": {
    methods: ["Page.frameNavigated"],
    script: `new Promise((resolve) => { const frame = document.createElement("iframe"); frame.name = ${largeText}; frame.src = "/"; frame.onload = () => resolve(true); document.body.append(frame); })`,
  },
} as const;

export const largePageNames = Object.keys(largePages) as ReadonlyArray<keyof typeof largePages>;
