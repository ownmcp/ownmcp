import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { RequestRefused } from "@ownmcp.dev/bridge-sdk";
import type { DeclaredRequest } from "@ownmcp.dev/bridge-sdk/capabilities";
import { networkOf } from "./network.ts";

const home = "https://chat.invented.example";
const requests: readonly DeclaredRequest[] = [...(["GET", "POST", "PUT"] as const).map((method) => ({ purpose: "test", method, destination: home })), { purpose: "test", method: "GET", destination: "wss://chat.invented.example" }];

type Seen = { readonly method: string; readonly path: string; readonly host: string | null; readonly headers: Headers; readonly body: string };
let seen: Seen[] = [];
let answer: (request: Request, url: URL) => Response | undefined = () => undefined;
let server: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  seen = [];
  answer = () => undefined;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request, listening) => {
      const url = new URL(request.url);
      if (url.pathname === "/socket" && listening.upgrade(request, { data: undefined })) return undefined;
      seen.push({ method: request.method, path: `${url.pathname}${url.search}`, host: request.headers.get("host"), headers: request.headers, body: url.pathname === "/early" ? "" : await request.text() });
      return answer(request, url) ?? new Response("ok");
    },
    websocket: { open: (socket) => void socket.send("hello"), message: () => undefined },
  });
});
afterEach(() => server.stop(true));

const network = () => networkOf({ requests }, undefined, ({ protocol, pathname, search }) => `${protocol === "wss:" ? "ws" : "http"}://127.0.0.1:${server.port}${pathname}${search}`);
const refusalOf = (call: () => Promise<unknown>) => call().then(() => "answered", (error: unknown) => (error instanceof RequestRefused ? `refused ${error.origin}` : String(error)));

describe("the network of a bridge", () => {
  const refused: readonly (readonly [string, string, RequestInit, string])[] = [
    ["another origin", "https://other.example/a?secret=1", {}, "refused https://other.example"],
    ["another method", `${home}/a`, { method: "DELETE" }, "refused https://chat.invented.example"],
    ["a plain connection", "http://chat.invented.example/", {}, "refused http://chat.invented.example"],
    ["an address with a password", "https://a:b@chat.invented.example/", {}, "refused https://chat.invented.example"],
    ["the place of a socket", "wss://chat.invented.example/a", {}, "refused wss://chat.invented.example"],
    ["a text that is no address", "nothing", {}, "refused null"],
  ];
  test.each(refused)("sends nothing to %s", async (_, address, init, outcome) => {
    expect({ outcome: await refusalOf(() => network().fetch(address, init)), sent: seen.length }).toEqual({ outcome, sent: 0 });
  });

  test("sets the headers of the connection itself", async () => {
    await network().fetch(`${home}/a`, { method: "POST", body: "text", headers: { host: "other.example", "content-length": "1", "transfer-encoding": "chunked", te: "trailers", "x-own": "kept" } });
    expect(seen.map(({ host, body, headers }) => ({ host, body, own: headers.get("x-own"), length: headers.get("content-length"), te: headers.get("te") }))).toEqual([{ host: "chat.invented.example", body: "text", own: "kept", length: "4", te: null }]);
  });

  const form = { method: "POST", headers: { "x-own": "kept" }, body: new URLSearchParams({ a: "1" }) };
  test.each<[string, Parameters<ReturnType<typeof network>["fetch"]>]>([
    ["an address", [`${home}/a`, form]],
    ["a request", [new Request(`${home}/a`, form)]],
  ])("sends a form as a form, given as %s", async (_, given) => {
    await network().fetch(...given);
    expect(seen.map(({ headers, body }) => [headers.get("content-type"), headers.get("x-own"), body])).toEqual([["application/x-www-form-urlencoded;charset=UTF-8", "kept", "a=1"]]);
  });

  test("leaves out each option outside of the contract", async () => {
    const options = { proxy: "http://127.0.0.1:1", unix: "/nowhere", verbose: true, keepalive: false };
    expect({ status: (await network().fetch(`${home}/a`, options)).status, sent: seen.length }).toEqual({ status: 200, sent: 1 });
  });

  const redirectTo = (location: string, status = 302): typeof answer => (_, { pathname }) => (pathname === "/from" ? new Response(null, { status, headers: { location } }) : undefined);

  test("follows a redirect inside of its origin, and hands over one that leaves it", async () => {
    answer = redirectTo("/to?x=1");
    const inside = await network().fetch(`${home}/from`);
    const followed = seen.map(({ path }) => path);
    seen = [];
    answer = redirectTo("https://other.example/to");
    const outside = await network().fetch(`${home}/from`);
    expect({ inside: inside.status, followed, outside: outside.status, location: outside.headers.get("location"), sent: seen.map(({ path }) => path) }).toEqual({ inside: 200, followed: ["/from", "/to?x=1"], outside: 302, location: "https://other.example/to", sent: ["/from"] });
  });

  test("hands over each redirect when the bridge asks for it", async () => {
    answer = redirectTo("/to");
    expect({ status: (await network().fetch(`${home}/from`, { redirect: "manual" })).status, sent: seen.length }).toEqual({ status: 302, sent: 1 });
  });

  test("refuses each redirect when the bridge wants none", async () => {
    answer = redirectTo("/to", 307);
    expect(await refusalOf(() => network().fetch(`${home}/from`, { method: "POST", body: "text", redirect: "error" }))).toContain("TypeError");
    expect(seen.map(({ path }) => path)).toEqual(["/from"]);
  });

  test("follows no address of an answer that is no redirect", async () => {
    answer = redirectTo("/to", 300);
    expect({ status: (await network().fetch(`${home}/from`)).status, sent: seen.length }).toEqual({ status: 300, sent: 1 });
  });

  test("ends a circle of redirects", async () => {
    answer = redirectTo("/from");
    expect({ status: (await network().fetch(`${home}/from`)).status, sent: seen.length }).toEqual({ status: 302, sent: 21 });
  });

  const kept: readonly (readonly [number, string, string])[] = [
    [303, "GET", ""],
    [302, "GET", ""],
    [307, "POST", "text"],
    [308, "POST", "text"],
  ];
  test.each(kept)("follows a %d after a POST with %s", async (status, method, body) => {
    answer = redirectTo("/to", status);
    await network().fetch(`${home}/from`, { method: "POST", body: "text", headers: { "content-type": "text/plain" } });
    expect(seen.map((request) => [request.method, request.body, request.headers.has("content-type")]).at(-1)).toEqual([method, body, method === "POST"]);
  });

  test("sends a stream piece by piece, and answers before it ends", async () => {
    const gate = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        controller.enqueue(new TextEncoder().encode("first"));
        await gate.promise;
        controller.close();
      },
    });
    const response = await network().fetch(`${home}/early`, { method: "PUT", body });
    gate.resolve();
    expect(response.status).toBe(200);
  });

  test("ends a request with its signal", async () => {
    const ending = new AbortController();
    answer = () => new Response(new ReadableStream({ start: () => ending.abort() }));
    expect(await refusalOf(async () => (await network().fetch(`${home}/a`, { signal: ending.signal })).text())).toContain("Abort");
  });

  test("opens a socket to a declared place alone", async () => {
    expect(() => network().webSocket("wss://other.example/socket")).toThrow(RequestRefused);
    expect(() => network().webSocket(`${home}/socket`)).toThrow(RequestRefused);
    const socket = network().webSocket("wss://chat.invented.example/socket");
    const said = await new Promise((resolve) => socket.addEventListener("message", ({ data }) => resolve(data)));
    socket.close();
    expect(said).toBe("hello");
  });
});
