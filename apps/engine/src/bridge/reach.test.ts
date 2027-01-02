import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import net from "node:net";
import tls from "node:tls";
import { NotConnected, RequestRefused } from "@ownmcp.dev/bridge-sdk";
import { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { selfSigned } from "../../../../fixtures/site/certificate.ts";
import { limits } from "./limits.ts";
import { networkOf } from "./network.ts";
import { type Connect, type Lookup, reachOf } from "./reach.ts";

const known = "chat.invented.example";
const unknown = "other.invented.example";
const here = "127.0.0.1";
const silent = "10.255.255.1";
const outside = ["93.184.216.34", "2606:4700::1111", "1.1.1.1"] as const;

type Seen = { readonly method: string; readonly host: string | null; readonly kind: "request" | "socket" };
let seen: Seen[] = [];
let answer: (request: Request) => Response | Promise<Response> | undefined = () => undefined;
let server: ReturnType<typeof Bun.serve>;
const trusted = tls.getCACertificates("default");
const { key, cert } = selfSigned([`DNS:${known}`]);

beforeAll(() => tls.setDefaultCACertificates([...trusted, cert]));
afterAll(() => tls.setDefaultCACertificates(trusted));
beforeEach(() => {
  seen = [];
  answer = () => undefined;
  server = Bun.serve({
    port: 0,
    hostname: here,
    tls: { key, cert },
    fetch: async (request, listening) => {
      const isSocket = request.headers.get("upgrade") !== null;
      seen.push({ method: request.method, host: request.headers.get("host"), kind: isSocket ? "socket" : "request" });
      await request.text();
      if (isSocket && listening.upgrade(request, { data: undefined })) return undefined;
      return answer(request) ?? new Response("ok");
    },
    websocket: { open: (socket) => void socket.send("hello"), message: () => undefined },
  });
});
afterEach(() => server.stop(true));

const to =
  (...answers: readonly (readonly string[])[]): Lookup & { asked: string[] } => {
    const asked: string[] = [];
    return Object.assign(
      (name: string) => {
        asked.push(name);
        return Promise.resolve(answers[Math.min(asked.length, answers.length) - 1] ?? []);
      },
      { asked },
    );
  };
const never: Lookup = () => new Promise(() => undefined);
const at = (name: string, protocol = "https:", port = server.port) => `${protocol}//${name}:${port}`;
const homeOf = (name: string, lookup: Lookup, connect?: Connect) => {
  const address = SiteAddress.make(at(name));
  const requests = [...(["GET", "POST"] as const).map((method) => ({ purpose: "test", method, destination: "site" }) as const), { purpose: "test", method: "GET", destination: at(name, "wss:") } as const];
  return networkOf({ requests }, address, reachOf({ site: { address, isNear: true }, lookup, ...(connect === undefined ? {} : { connect }) }));
};
const outcomeOf = (call: Promise<unknown>) =>
  call.then(
    (value) => value,
    (error: unknown) => (error instanceof RequestRefused ? "refused" : error instanceof NotConnected ? `not connected, ${error.code}` : error instanceof Error && "code" in error ? error.code : String(error)),
  );
const abortedWith = (reason: Error) => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(reason), 50);
  return controller.signal;
};
const textOf = async (call: Promise<Response>) => (await call).text();
const firstMessage = (socket: WebSocket) =>
  new Promise<unknown>((resolve) => {
    socket.addEventListener("message", ({ data }) => (socket.close(), resolve(data)));
    socket.addEventListener("error", () => resolve("failed"));
  });
const hostsOf = async (address: string, options: Parameters<typeof reachOf>[0]) => outcomeOf(reachOf(options)(new URL(address), null).then(({ href }) => new URL(href).hostname));

describe("a name of a bridge", () => {
  test("is looked up once, and the request goes to the address that was checked", async () => {
    const lookup = to([here], [silent]);
    expect({ text: await textOf(homeOf(known, lookup).fetch(at(known))), asked: lookup.asked, seen }).toEqual({ text: "ok", asked: [known], seen: [{ method: "GET", host: `${known}:${server.port}`, kind: "request" }] });
  });

  test("is the name that TLS and the server get, for a socket too", async () => {
    const network = homeOf(known, to([here]));
    const socket = await network.webSocket(at(known, "wss:"));
    expect({ message: await firstMessage(socket), url: socket.url, seen }).toEqual({ message: "hello", url: `${at(known, "wss:")}/`, seen: [{ method: "GET", host: `${known}:${server.port}`, kind: "socket" }] });
  });

  test("stays the address of the answer and of its copy", async () => {
    const response = await homeOf(known, to([here])).fetch(`${at(known)}/a?b=1`);
    const copy = response.clone().clone();
    expect({ urls: [response.url, copy.url], texts: [await response.text(), await copy.text()] }).toEqual({ urls: Array.from({ length: 2 }, () => `${at(known)}/a?b=1`), texts: ["ok", "ok"] });
  });

  test("gives way to an IPv6 address in brackets", async () => {
    expect(await outcomeOf(reachOf({ lookup: to([outside[1]]) })(new URL("https://a.example:8443/b"), null))).toEqual({ href: `https://[${outside[1]}]:8443/b`, serverName: "a.example" });
  });

  test("gets no request if the certificate of the server lacks it", async () => {
    const network = homeOf(unknown, to([here]));
    const socket = await firstMessage(await network.webSocket(at(unknown, "wss:")));
    expect({ socket, request: await outcomeOf(network.fetch(at(unknown))), seen }).toEqual({ socket: "failed", request: "ERR_TLS_CERT_ALTNAME_INVALID", seen: [] });
  });

  test("is checked again at each call", async () => {
    const lookup = to([outside[0]], [here]);
    const reach = reachOf({ lookup });
    const call = () => outcomeOf(reach(new URL("https://a.example/b"), null));
    expect({ first: await call(), second: await call(), asked: lookup.asked.length }).toEqual({ first: { href: `https://${outside[0]}/b`, serverName: "a.example" }, second: "refused", asked: 2 });
  });

  test("is checked again at each redirect", async () => {
    answer = () => new Response(null, { status: 302, headers: { location: "/b" } });
    expect({ end: await outcomeOf(homeOf(known, to([here], ["0.0.0.0"])).fetch(at(known))), sent: seen.length }).toEqual({ end: "refused", sent: 1 });
  });

  test("keeps the reason of a failed lookup", async () => {
    const missing = Object.assign(new Error("no such name"), { code: "ENOTFOUND" });
    expect(await outcomeOf(homeOf(known, () => Promise.reject(missing)).fetch(at(known)))).toBe("not connected, ENOTFOUND");
  });
});

describe("an error of a connection", () => {
  const wordsOf = (error: unknown) => (error instanceof Error ? [error.message, error.stack, ...Object.getOwnPropertyNames(error).map((name) => String(Reflect.get(error, name)))].join("\n") : String(error));
  const plain = (port: number) => {
    const address = SiteAddress.make(at(known, "http:", port));
    const requests = [{ purpose: "test", method: "GET", destination: "site" }, { purpose: "test", method: "GET", destination: at(known, "ws:", port) }] as const;
    return { address, network: networkOf({ requests }, address, reachOf({ site: { address, isNear: true }, lookup: to([here]) })) };
  };
  const answering = async (reply: string | undefined, work: (port: number) => Promise<void>) => {
    const listener = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => (reply === undefined ? socket.destroy() : socket.end(reply)));
    });
    await new Promise<void>((resolve) => listener.listen(0, here, resolve));
    const address = listener.address();
    try {
      await work(typeof address === "object" && address !== null ? address.port : 0);
    } finally {
      listener.close();
    }
  };

  test("has its code, and neither the address nor the query", () =>
    answering(undefined, async (port) => {
      const { address, network } = plain(port);
      const error = await network.fetch(`${address}/a?key=invented`).catch((cause: unknown) => cause);
      expect({ error, code: Object(error).code, words: wordsOf(error) }).toEqual({ error: expect.any(TypeError), code: "ECONNRESET", words: expect.not.stringMatching(/127\.0\.0\.1|invented/u) });
    }));

  test("has neither of them while the answer is read", () =>
    answering("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nabc", async (port) => {
      const { address, network } = plain(port);
      const response = await network.fetch(`${address}/a?key=invented`);
      const copy = response.clone();
      const errors = await Promise.all([response.text(), copy.json()].map((read) => read.catch((cause: unknown) => cause)));
      expect(errors.map((error) => ({ error, words: wordsOf(error) }))).toEqual(errors.map(() => ({ error: expect.any(TypeError), words: expect.not.stringMatching(/127\.0\.0\.1|invented/u) })));
    }));

  test.each(["follow", "error"] as const)("has neither of them when the body of a redirect breaks, with %s", (redirect) =>
    answering("HTTP/1.1 302 Found\r\nLocation: /b\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\nabc", async (port) => {
      const { address, network } = plain(port);
      const ended = await network.fetch(`${address}/a?key=invented`, { redirect }).then((response) => response.text()).catch((cause: unknown) => cause);
      expect({ ended, words: wordsOf(ended) }).toEqual({ ended: expect.any(TypeError), words: expect.not.stringMatching(/127\.0\.0\.1|invented/u) });
    }));

  test.each(["#part", "#"])("has the origin alone for the address of a socket that ends with %s", async (end) => {
    const { address, network } = plain(1);
    const error = await network.webSocket(`${address.replace("http", "ws")}/a?key=hidden${end}`).catch((cause: unknown) => cause);
    expect({ error, words: wordsOf(error) }).toEqual({ error: expect.any(RequestRefused), words: expect.not.stringContaining("hidden") });
  });

  test("has neither of them in a socket", () =>
    answering(undefined, async (port) => {
      const { address, network } = plain(port);
      const socket = await network.webSocket(`${address.replace("http", "ws")}/a?key=invented`);
      const event = await new Promise<Event>((resolve) => socket.addEventListener("error", resolve));
      expect({ code: Object(event).error.code, words: `${Object(event).message}\n${wordsOf(Object(event).error)}` }).toEqual({ code: "ECONNRESET", words: expect.not.stringMatching(/127\.0\.0\.1|invented/u) });
    }));

  test("leaves the error of an answer that is no JSON, of the body of the bridge and of its signal alone", async () => {
    const network = homeOf(known, to([here]));
    const own = new Error("its own words");
    const body = new ReadableStream({ pull: () => Promise.reject(own) });
    const stop = Object.assign(new Error("stopped by the bridge"), { code: "stopped" });
    answer = () => new Promise(() => undefined);
    const stopped = network.fetch(at(known), { signal: AbortSignal.any([AbortSignal.timeout(5_000), abortedWith(stop)]) });
    expect(await stopped.catch((cause: unknown) => cause)).toBe(stop);
    answer = () => undefined;
    expect([await (await network.fetch(at(known))).json().catch((cause: unknown) => cause), await network.fetch(at(known), { method: "POST", body }).catch((cause: unknown) => cause)]).toEqual([expect.any(SyntaxError), own]);
  });
});

describe("a write", () => {
  const places = (["http:", "https:"] as const).flatMap((protocol) => (["DELETE", "PUT", "PATCH", "POST"] as const).map((method) => [method, protocol] as const));
  test.each(places)("with %s over %s reaches the server once if a used connection drops before the answer", async (method, protocol) => {
    let writes = 0;
    const serve = (socket: net.Socket) =>
      void socket
        .on("error", () => undefined)
        .on("data", (data) => {
          if (data.toString("latin1").startsWith("GET")) return void socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
          writes += 1;
          return writes === 1 ? void socket.destroy() : void socket.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
        });
    const listener = protocol === "http:" ? net.createServer(serve) : tls.createServer({ key, cert }, serve);
    await new Promise<void>((resolve) => listener.listen(0, here, resolve));
    const listening = listener.address();
    const address = SiteAddress.make(at(known, protocol, typeof listening === "object" && listening !== null ? listening.port : 0));
    const network = networkOf({ requests: (["GET", method] as const).map((each) => ({ purpose: "test", method: each, destination: "site" })) }, address, reachOf({ site: { address, isNear: true }, lookup: to([here]) }));
    try {
      await textOf(network.fetch(address));
      await Bun.sleep(20);
      expect({ end: await outcomeOf(network.fetch(`${address}/a`, { method, ...(method === "DELETE" ? {} : { body: "{}" }) })), writes }).toEqual({ end: "ECONNRESET", writes: 1 });
    } finally {
      listener.close();
    }
  });
});

describe("a variable that a library sets", () => {
  const withVariable = async <A>(names: readonly string[], value: string, work: () => Promise<A>) => {
    const before = names.map((name) => [name, process.env[name]] as const);
    for (const name of names) process.env[name] = value;
    try {
      return await work();
    } finally {
      for (const [name, held] of before)
        if (held === undefined) delete process.env[name];
        else process.env[name] = held;
    }
  };

  test("leaves the check of the certificate on", async () => {
    const network = homeOf(unknown, to([here]));
    const ends = await withVariable(["NODE_TLS_REJECT_UNAUTHORIZED"], "0", async () => ({ request: await outcomeOf(network.fetch(at(unknown))), socket: await firstMessage(await network.webSocket(at(unknown, "wss:"))) }));
    expect({ ...ends, seen }).toEqual({ request: "ERR_TLS_CERT_ALTNAME_INVALID", socket: "failed", seen: [] });
  });

  test("sends nothing through a proxy", async () => {
    let connections = 0;
    const proxy = net.createServer((socket) => {
      connections += 1;
      socket.on("error", () => undefined).destroy();
    });
    await new Promise<void>((resolve) => proxy.listen(0, here, resolve));
    const listening = proxy.address();
    const network = homeOf(known, to([here]));
    try {
      const names = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"].flatMap((name) => [name, name.toLowerCase()]);
      const ends = await withVariable(names, `http://${here}:${typeof listening === "object" && listening !== null ? listening.port : 0}`, async () => ({ request: await outcomeOf(textOf(network.fetch(at(known)))), socket: await firstMessage(await network.webSocket(at(known, "wss:"))) }));
      expect({ ...ends, connections }).toEqual({ request: "ok", socket: "hello", connections: 0 });
    } finally {
      proxy.close();
    }
  });
});

describe("an address at home", () => {
  test.each([
    ["alone", [here], "refused"],
    ["beside a public one", [here, outside[0]], outside[0]],
    ["behind a public one", [outside[0], here], outside[0]],
    ["that no program may use", ["0.0.0.0", "fe80::1%1"], "refused"],
  ] as const)("%s is never taken without a confirmation", async (_, answers, expected) => {
    const connect = () => {
      throw new Error("no connection was due");
    };
    expect(await hostsOf("https://a.example", { lookup: to(answers), connect })).toBe(expected);
  });

  test.each(["https://127.0.0.1", "https://[::1]", "https://[::ffff:10.0.0.1]", "https://192.168.1.1", "https://localhost"])("is refused as %s with the resolver of the system", async (address) => {
    expect(await hostsOf(address, {})).toBe("refused");
  });

  const site = SiteAddress.make("https://home.example");
  const plain = SiteAddress.make("http://home.example");

  test.each([
    ["https://a.example", undefined, [here], true],
    ["https://a.example", undefined, [here, "0.0.0.0"], true],
    ["https://a.example", undefined, [here, outside[0]], false],
    ["http://home.example", plain, [outside[0]], false],
    ["http://home.example", plain, [here], false],
  ] as const)("is told for %s at %p with the answer %p: %p", async (address, place, answers, isTold) => {
    let told = 0;
    await hostsOf(address, { site: place === undefined ? undefined : { address: place, isNear: true }, lookup: to(answers), connect: () => new net.Socket(), waitMillis: 100, onLocal: () => (told += 1) });
    expect(told > 0).toBe(isTold);
  });

  const publicly = [outside[0]];
  const nearby = ["192.168.1.2"];
  const cells: readonly (readonly [string, SiteAddress, boolean, boolean, boolean])[] = [
    ["https://home.example/a", site, false, true, false],
    ["wss://home.example/a", site, false, true, false],
    ["http://home.example/a", plain, false, false, false],
    ["ws://home.example/a", plain, false, false, false],
    ["https://home.example/a", site, true, true, true],
    ["wss://home.example/a", site, true, true, true],
    ["http://home.example/a", plain, true, false, true],
    ["ws://home.example/a", plain, true, false, true],
    ["https://else.example/a", site, true, true, false],
    ["https://home.example:8443/a", site, true, true, false],
    ["http://home.example/a", site, true, false, false],
    ["http://else.example/a", plain, true, false, false],
  ];
  test.each(cells)("%s beside %s, confirmed: %p, takes a public one: %p, one at home: %p", async (address, place, isNear, takesPublic, takesNear) => {
    const takes = async (answers: readonly string[]) => (await hostsOf(address, { site: { address: place, isNear }, lookup: to(answers) })) !== "refused";
    expect({ public: await takes(publicly), near: await takes(nearby), never: await takes(["0.0.0.0"]) }).toEqual({ public: takesPublic, near: takesNear, never: false });
  });
});

describe("several addresses of a name", () => {
  const tried: string[] = [];
  const open: net.Socket[] = [];
  beforeEach(() => {
    tried.length = 0;
    open.length = 0;
  });
  const connectBut =
    (closed: () => readonly string[] = () => []): Connect =>
    ({ host, port }) => {
      tried.push(host);
      const socket = host === silent ? new net.Socket() : closed().includes(host) ? net.connect({ host: here, port: 1 }) : net.connect({ host: here, port });
      open.push(socket);
      return socket;
    };

  test("the next one is tried 250 ms after a silent one, and one request goes out", async () => {
    const start = performance.now();
    const text = await textOf(homeOf(known, to([silent, here]), connectBut()).fetch(at(known), { method: "POST", body: "a", signal: AbortSignal.timeout(2_000) }).catch(() => new Response("nothing")));
    const millis = performance.now() - start;
    expect({ text, seen: seen.map(({ method }) => method), isSoon: millis > 200 && millis < 2_000, tried }).toEqual({ text: "ok", seen: ["POST"], isSoon: true, tried: [silent, here] });
  });

  test("the next one is tried at once after a refusal", async () => {
    const connect = connectBut(() => [outside[0]]);
    const start = performance.now();
    const host = await hostsOf(at("a.example"), { lookup: to([outside[0], outside[2]]), connect });
    expect({ host, tried, isAtOnce: performance.now() - start < 200 }).toEqual({ host: outside[2], tried: [outside[0], outside[2]], isAtOnce: true });
  });

  test("none that opens ends the call with the reason of the first", async () => {
    const connect = connectBut(() => outside);
    const reach = reachOf({ lookup: to([outside[0], outside[2]]), connect });
    expect(await outcomeOf(networkOf({ requests: [{ purpose: "test", method: "GET", destination: "https://a.example" }] }, undefined, reach).fetch("https://a.example"))).toBe("not connected, ECONNREFUSED");
    expect(await reach(new URL("https://a.example"), null).catch(String)).toBe("Error: No address of the name opened a connection.");
  });

  test("the last winner is tried first, and loses its place once it is gone", async () => {
    let gone: readonly string[] = [outside[0]];
    const reach = reachOf({ lookup: to([outside[0], outside[2]]), connect: connectBut(() => gone) });
    const call = async () => {
      tried.length = 0;
      const { href } = await reach(new URL(at("a.example")), null);
      return { to: new URL(href).hostname, first: tried[0] };
    };
    const first = await call();
    gone = [];
    const second = await call();
    gone = [outside[2]];
    expect({ first, second, third: await call(), fourth: await call() }).toEqual({
      first: { to: outside[2], first: outside[0] },
      second: { to: outside[2], first: outside[2] },
      third: { to: outside[0], first: outside[2] },
      fourth: { to: outside[0], first: outside[0] },
    });
  });

  test("a winner that the new answer lacks is left out", async () => {
    const reach = reachOf({ lookup: to([outside[0], outside[2]], ["8.8.8.8", outside[2]]), connect: connectBut() });
    const hosts = [await reach(new URL(at("a.example")), null), await reach(new URL(at("a.example")), null)].map(({ href }) => new URL(href).hostname);
    expect(hosts).toEqual([outside[0], "8.8.8.8"]);
  });

  test("no connection of the choice stays open", async () => {
    await hostsOf(at("a.example"), { lookup: to([silent, outside[0], outside[2]]), connect: connectBut() });
    expect(open.map(({ destroyed }) => destroyed)).toEqual(open.map(() => true));
  });
});

describe("a name server that stays silent", () => {
  test("holds 40 calls for one name no longer than their signal, with one lookup", async () => {
    let asked = 0;
    const network = homeOf(known, (name) => ((asked += 1), never(name)));
    const start = performance.now();
    const ends = await Promise.all(Array.from({ length: 40 }, () => outcomeOf(network.fetch(at(known), { signal: AbortSignal.timeout(300) }))));
    expect({ ends: [...new Set(ends.map(String))], asked, isSoon: performance.now() - start < 2_000 }).toEqual({ ends: ["23"], asked: 1, isSoon: true });
  });

  test("ends a call by itself, and the next call asks again", async () => {
    let asked = 0;
    const reach = reachOf({ lookup: (name) => ((asked += 1), never(name)), waitMillis: 50 });
    const call = () => outcomeOf(networkOf({ requests: [{ purpose: "test", method: "GET", destination: "https://a.example" }] }, undefined, reach).fetch("https://a.example", { signal: AbortSignal.timeout(2_000) }));
    expect({ first: await call(), second: await call(), asked, limit: limits.lookupMillis }).toEqual({ first: "not connected, TimeoutError", second: "not connected, TimeoutError", asked: 2, limit: 10_000 });
  });
});
