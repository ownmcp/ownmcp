import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { Effect, Option } from "effect";
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";
import { checkedAt } from "../../src/tailscale-route/checks.ts";
import { call, closeRoutes, dialled, headersOf, host, issuer, message, onEnd, openRoute, post, prefix, raw, registrations, rpc, tokenOf } from "./harness.ts";
import { openStandIn } from "../../src/probe-stand-in.ts";

afterEach(closeRoutes);

const seen = async (response: Promise<Response>) => {
  const answer = await response;
  return { status: answer.status, store: answer.headers.get("cache-control"), location: answer.headers.get("location"), text: await answer.text() };
};

const empty = (status: number) => ({ status, store: "no-store", location: null, text: "" });

const accepts = (address: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: address, port, timeout: 1000 });
    const settle = (accepted: boolean) => {
      socket.destroy();
      resolve(accepted);
    };
    socket.on("connect", () => settle(true));
    socket.on("error", () => settle(false));
    socket.on("timeout", () => settle(false));
  });

const opened = {
  listener: openRoute,
  "stand-in for Tailscale": async () => {
    const standIn = await openStandIn({ port: (await openRoute()).port, prefix, login: "owner@example.com" });
    onEnd(standIn.close);
    return standIn;
  },
};

test.each(["listener", "stand-in for Tailscale"] as const)("the %s accepts connections on 127.0.0.1 and on no other address of the machine", async (name) => {
  const { port } = await opened[name]();
  const outside = Object.values(networkInterfaces()).flatMap((addresses = []) => addresses.filter(({ internal, family }) => !internal && family === "IPv4").map(({ address }) => address));
  const others = [...(process.platform === "darwin" ? [] : ["127.0.0.2"]), ...outside];
  expect({ loopback: await accepts("127.0.0.1", port), others: await Promise.all(others.map((address) => accepts(address, port))) }).toEqual({ loopback: true, others: others.map(() => false) });
});

test("a request passes from a loopback peer alone", async () => {
  const statusFrom = async (peer: Option.Option<string>) => {
    const checked = checkedAt({ host, prefix })(Effect.succeed(HttpServerResponse.empty({ status: 200 })));
    const from = Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => Effect.provideService(checked, HttpServerRequest.HttpServerRequest, request.modify({ url: `/${prefix}/mcp`, peerAddress: peer })));
    return (await HttpEffect.toWebHandler(from)(new Request(`${issuer}/${prefix}/mcp`, { headers: { host } }))).status;
  };
  expect([await statusFrom(Option.some("127.0.0.1")), await statusFrom(Option.some("100.64.0.7")), await statusFrom(Option.none())]).toEqual([200, 403, 403]);
});

describe("the private prefix", () => {
  const paths = ["/", "/mcp", "/wrong/mcp", `/${prefix}`, `/${prefix}x/mcp`, "/oauth/authorize", "/.well-known/oauth-authorization-server", `/${prefix}/absent`];

  test("is missing or wrong: every path answers 404 without a redirect, also with a wrong Host or Origin", async () => {
    const route = await openRoute();
    for (const path of paths) {
      expect({ path, ...(await seen(call(route, "quick", { path }))) }).toEqual({ path, ...empty(404) });
      if (path.startsWith(`/${prefix}/`)) continue;
      const foreign = { host: "wrong.example", origin: "https://wrong.example" };
      expect({ path, ...(await seen(call(route, "quick", { path, headers: foreign }))) }).toEqual({ path, ...empty(404) });
    }
    expect(route.sides.A.builds).toBe(0);
  });

  test("cannot be left through the proxy: a path with /../ answers 404, and /mcp reaches the tools", async () => {
    const route = await openRoute();
    const standIn = await openStandIn({ port: route.port, prefix, login: "owner@example.com" });
    onEnd(standIn.close);
    const statuses: number[] = [];
    for (const path of ["/mcp", "/../mcp", "/../oauth/authorize", `/../wrong/mcp`]) statuses.push(await (await raw(standIn, "tools/call", { name: "quick", arguments: {} }, { path })).status());
    expect({ statuses, calls: route.sides.A.calls }).toEqual({ statuses: [200, 404, 404, 404], calls: ["quick"] });
  });
});

test("the Host and the Origin of a request each have to be the configured name", async () => {
  const route = await openRoute();
  const status = async (headers: Readonly<Record<string, string>>) => (await seen(call(route, "quick", { headers }))).status;
  expect({
    right: await status({}),
    otherHost: await status({ host: "wrong.example" }),
    longerHost: await status({ host: `${host}.evil.example` }),
    forwardedHost: await status({ host: "wrong.example", "x-forwarded-host": host }),
    sameForwarded: await status({ host: "wrong.example", "x-forwarded-host": "wrong.example" }),
    address: await status({ host: `127.0.0.1:${route.port}` }),
    ownOrigin: await status({ origin: issuer }),
    otherOrigin: await status({ origin: "https://wrong.example" }),
    originOfOtherHost: await status({ host: "wrong.example", origin: "https://wrong.example" }),
    plainOrigin: await status({ origin: `http://${host}` }),
    nullOrigin: await status({ origin: "null" }),
  }).toEqual({ right: 200, otherHost: 403, longerHost: 403, forwardedHost: 403, sameForwarded: 403, address: 403, ownOrigin: 200, otherOrigin: 403, originOfOtherHost: 403, plainOrigin: 403, nullOrigin: 403 });
  expect(route.sides.A.calls).toEqual(["quick", "quick"]);
});

describe("a request that two readers could split differently", () => {
  const quick = { name: "quick", arguments: {} };
  const requestOf = (lines: readonly string[], body: string) => {
    const fields = Object.entries(headersOf("tools/call", quick)).map(([name, value]) => `${name}: ${value}`);
    return `POST /${prefix}/mcp HTTP/1.1\r\n${[...fields, ...lines].join("\r\n")}\r\n\r\n${body}`;
  };
  const body = JSON.stringify(message(1, "tools/call", quick));
  const whole = requestOf([`content-length: ${body.length}`, "connection: close"], body);
  const chunked = "transfer-encoding: chunked";

  const answered = async (text: string) => {
    const route = await openRoute();
    const { socket, state, until } = await dialled(route);
    socket.write(text);
    await until(({ closed }) => closed);
    return { statuses: Array.from(state.text.matchAll(/HTTP\/1\.1 (\d{3})/gu), ([, status]) => Number(status)), calls: route.sides.A.calls };
  };

  test("is refused, while the request hidden in it reaches its tool alone", async () => {
    expect(await answered(whole)).toEqual({ statuses: [200], calls: ["quick"] });
  });

  test.each([
    ["a second Host line", requestOf([`content-length: ${body.length}`, "host: wrong.example"], body)],
    ["a second Host line with the same name", requestOf([`content-length: ${body.length}`, `host: ${host}`], body)],
    ["a length and chunks", requestOf(["content-length: 5", chunked], `0\r\n\r\n${whole}`)],
    ["two lengths", requestOf(["content-length: 0", `content-length: ${whole.length}`], whole)],
    ["a length behind a bare line feed", requestOf([`x: a\ncontent-length: ${whole.length}`], whole)],
    ["a chunk size over 64 bits", requestOf([chunked], `10000000000000000\r\n\r\n${whole}`)],
    ["a chunk size with a bare line feed", requestOf([chunked], `0\n\n${whole}`)],
  ])("gets 400 for %s, and no tool runs", async (_, text) => {
    expect(await answered(text)).toEqual({ statuses: [400], calls: [] });
  });
});

test("a GET with a verified bearer gets 405", async () => {
  const route = await openRoute();
  const answer = await fetch(`http://127.0.0.1:${route.port}/${prefix}/mcp`, { headers: { host, authorization: `Bearer ${tokenOf("A")}` } });
  expect({ status: answer.status, store: answer.headers.get("cache-control") }).toEqual({ status: 405, store: "no-store" });
});

test("a request without a verified bearer gets the 401 challenge and builds no registry", async () => {
  const route = await openRoute();
  const answer = await call(route, "quick", { token: "wrong" });
  expect({ status: answer.status, challenge: answer.headers.get("www-authenticate"), store: answer.headers.get("cache-control"), builds: route.sides.A.builds, registries: route.registrations() }).toEqual({
    status: 401,
    challenge: expect.stringMatching(/^Bearer resource_metadata="/),
    store: "no-store",
    builds: 0,
    registries: [],
  });
});

describe("the log", () => {
  const secrets = [prefix, host, issuer, ...Object.values(registrations).map(({ clientId }) => clientId), tokenOf("A"), "secret-login"];

  test("holds no prefix, Host, issuer, client id, login or token after right and wrong requests", async () => {
    const route = await openRoute();
    const headers = { "tailscale-user-login": "secret-login@example.com" };
    const statuses: number[] = [];
    for (const sent of [{ headers }, { headers, path: "/secret-prefix-wrong/mcp" }, { headers, path: "/mcp" }, { headers: { ...headers, host: "secret-host.wrong" } }, { headers, token: "secret-token-wrong" }]) statuses.push((await rpc(call(route, "quick", sent))).status);
    await route.end("A");
    expect({ statuses, lines: route.logs.filter((line) => [...secrets, "secret-"].some((secret) => line.includes(secret))) }).toEqual({ statuses: [200, 404, 404, 403, 401], lines: [] });
  });

  test("gets one line with the class of the defect from a request that dies, and the client reads 500", async () => {
    const route = await openRoute({ verify: ({ url }) => Effect.die(new TypeError(`No bearer for ${host}/${prefix}${url}`)) });
    expect(await seen(call(route, "quick"))).toEqual(empty(500));
    expect(route.logs).toEqual([expect.stringContaining("TypeError")]);
    expect(route.logs.filter((line) => line.includes("secret-") || line.includes("/mcp"))).toEqual([]);
  });
});

test("a body above 1 MiB gets 413 with the bound and reaches no tool", async () => {
  const route = await openRoute();
  const answer = await post(route, "tools/list", {}, {}, "x".repeat(1_048_577));
  expect({ status: answer.status, store: answer.headers.get("cache-control"), body: await answer.json(), calls: route.sides.A.calls }).toEqual({
    status: 413,
    store: "no-store",
    body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "The request body exceeds 1048576 bytes", data: { limit: 1_048_576 } } },
    calls: [],
  });
});
