import net from "node:net";
import type { Registration } from "@ownmcp.dev/contracts/grant";
import { type Catalog, makeCatalog } from "@ownmcp.dev/core/catalog";
import type { ToolDefinition } from "@ownmcp.dev/core/tool";
import type { Front, Registry } from "@ownmcp.dev/front/server";
import { Clock, Context, Deferred, type Duration, Effect, Exit, Logger, Option, Schema, Scope, Stream } from "effect";
import { McpSchema, McpServer } from "effect/ai";
import { HttpServerRequest } from "effect/http";
import { unauthorized } from "../../src/tailscale-route/checks.ts";
import { openListener } from "../../src/tailscale-route/listener.ts";
import { atOnce, type Bearer } from "../../src/tailscale-route/registries.ts";
import type { Access, OtherRoutes } from "../../src/tailscale-route/routes.ts";

export const host = "secret-host.secret-net.ts.net";

export const prefix = "secret-prefix-7f3a";

export const issuer = `https://${host}`;

export type Name = "A" | "B";

export const registrations: Readonly<Record<Name, Registration>> = {
  A: { issuer, clientId: "secret-client-AAAAAAAA" },
  B: { issuer, clientId: "secret-client-BBBBBBBB" },
};

export const tokenOf = (name: Name) => `secret-token-${name}`;

export const until = async (test: () => boolean, turns = 5000) => {
  for (let turn = 0; !test(); turn += 1, await Bun.sleep(1)) if (turn >= turns) throw new Error(`The state was not reached within ${turns} turns of the event loop.`);
};

export const within = <A>(promise: Promise<A>, turns = 5000): Promise<A> => {
  let isSettled = false;
  const settled = promise.finally(() => void (isSettled = true));
  const late = until(() => isSettled, turns).then(
    () => settled,
    () => {
      throw new Error(`No result within ${turns} turns of the event loop.`);
    },
  );
  return Promise.race([settled, late]);
};

export const toolOf = (name: string, input: ToolDefinition["input"] = Schema.Struct({})): ToolDefinition => ({
  name,
  description: `Reads ${name}.`,
  input,
  output: Schema.Struct({ tool: Schema.String }),
  annotations: { readOnlyHint: true },
});

export type Side = {
  readonly catalog: Catalog;
  readonly calls: string[];
  readonly release: (tool: string) => void;
  readonly started: (count: number) => Promise<void>;
  readonly registry: () => Registry;
  builds: number;
  withRequest: number;
};

export const wideUri = `ui://wide/${"x".repeat(500_000)}`;

export const watchedTools = (catalog: Catalog, seen: (registry: Registry) => void) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const found = yield* Effect.serviceOption(McpServer.McpServer);
      if (Option.isSome(found)) {
        seen(found.value);
        yield* found.value.addResource({ resource: new McpSchema.Resource({ uri: wideUri, name: "wide" }), annotations: Context.empty(), handle: Effect.succeed(McpSchema.ReadResourceResult.make({ contents: [] })) });
      }
      return catalog.tools;
    }),
  );

type Reads = (tool: string) => Effect.Effect<string> | undefined;

const sideOf = (tools: readonly ToolDefinition[], reads: Reads): Side & { readonly frontWith: (cut: Effect.Effect<void>) => Front } => {
  const catalog = Effect.runSync(makeCatalog({ tools }));
  const calls: string[] = [];
  const holds = new Map<string, Deferred.Deferred<void>>();
  const holdOf = (tool: string) => {
    const hold = holds.get(tool) ?? Deferred.makeUnsafe<void>();
    holds.set(tool, hold);
    return hold;
  };
  const waiters = new Set<() => void>();
  let registry: Registry | undefined;
  const watched = watchedTools(catalog, (found) => void (registry = found));
  const frontWith = (cut: Effect.Effect<void>): Front => ({
    identity: { name: "ownmcp-fixture", version: "1.0.0" },
    catalog: { ...catalog, tools: watched },
    dispatcher: {
      dispatch: ({ tool }) =>
        Effect.suspend(() => {
          calls.push(tool);
          for (const waiter of [...waiters]) waiter();
          const value = { value: { tool } };
          const read = reads(tool);
          if (read !== undefined) return Effect.map(read, (text) => ({ value: { tool: text } }));
          return tool.startsWith("held") ? Effect.raceFirst(Effect.as(Deferred.await(holdOf(tool)), value), Effect.andThen(cut, Effect.fail({ _tag: "GrantDenied" as const }))) : Effect.succeed(value);
        }),
    },
  });
  const started = (count: number) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (calls.length < count) return;
        waiters.delete(check);
        resolve();
      };
      waiters.add(check);
      check();
    });
  return {
    catalog,
    calls,
    release: (tool) => void Deferred.doneUnsafe(holdOf(tool), Exit.void),
    started,
    registry: () => {
      if (registry === undefined) throw new Error("No registry was built.");
      return registry;
    },
    builds: 0,
    withRequest: 0,
    frontWith,
  };
};

export type RouteOptions = {
  readonly tools?: Partial<Record<Name, readonly ToolDefinition[]>>;
  readonly reads?: Reads;
  readonly bodyWithin?: Duration.Input;
  readonly built?: (name: Name) => Effect.Effect<void>;
  readonly verified?: Effect.Effect<void>;
  readonly verify?: Access["verify"];
  readonly standingOf?: Access["standingOf"];
  readonly onEnd?: Access["onEnd"];
  readonly routes?: OtherRoutes;
  readonly clock?: Clock.Clock;
};

export type Route = Awaited<ReturnType<typeof openRoute>>;

const closers: (() => Promise<void>)[] = [];

export const onEnd = (close: () => Promise<void>) => void closers.push(close);

export const closeRoutes = async () => {
  for (const close of closers.splice(0).reverse()) await close();
};

export const openRoute = async ({ tools = {}, reads = () => undefined, bodyWithin, built = () => Effect.void, verified = Effect.void, verify, standingOf, onEnd: watch = () => Effect.void, routes, clock = Clock.Clock.defaultValue() }: RouteOptions = {}) => {
  const common = ["quick", "held", "held_apart"].map((name) => toolOf(name));
  const sides = { A: sideOf(tools.A ?? common, reads), B: sideOf(tools.B ?? common, reads) };
  const names = Object.keys(sides).filter((name): name is Name => name === "A" || name === "B");
  const nameOf = ({ clientId }: Registration) => (clientId === registrations.A.clientId ? "A" : "B");
  const bearers = new Map<string, Bearer>(names.map((name) => [`Bearer ${tokenOf(name)}`, { registration: registrations[name], family: `family-${name}`, generation: 1, token: tokenOf(name), expiresAt: 0 }]));
  const stale = new Set<Name>();
  let verifications = 0;
  const logs: string[] = [];
  const logger = Logger.layer([Logger.make((entry) => void logs.push(Logger.formatJson.log(entry)))]);
  const access: Access = {
    verify:
      verify ??
      (({ headers }) => {
        const bearer = bearers.get(headers.authorization ?? "");
        return bearer === undefined || stale.has(nameOf(bearer.registration)) ? Effect.fail(unauthorized(issuer)) : Effect.as(Effect.andThen(Effect.sync(() => verifications++), verified), bearer);
      }),
    standingOf: standingOf ?? (({ registration }) => (stale.has(nameOf(registration)) ? "ended" : "current")),
    onEnd: watch,
  };
  const frontOf = (registration: Registration, cut: Effect.Effect<void>) =>
    Effect.gen(function* () {
      const name = nameOf(registration);
      sides[name].builds++;
      if (Context.getOrUndefined(yield* Effect.context<never>(), HttpServerRequest.HttpServerRequest) !== undefined) sides[name].withRequest++;
      yield* built(name);
      return sides[name].frontWith(cut);
    });
  const scope = Scope.makeUnsafe();
  const listener = await Effect.runPromise(openListener({ host, prefix, access, frontOf, ...(routes === undefined ? {} : { routes }), ...(bodyWithin === undefined ? {} : { bodyWithin }) }).pipe(Scope.provide(scope), Effect.provideService(Clock.Clock, clock), Effect.provide(logger)));
  const stop = () => Effect.runPromise(Effect.andThen(listener.close(atOnce), Scope.close(scope, Exit.void)));
  onEnd(stop);
  const registryCount = (name: Name) => listener.registrations().filter(({ clientId }) => clientId === registrations[name].clientId).length;
  const end = (name: Name, { grace = 200, refusals = 500, current = false }: { readonly grace?: number; readonly refusals?: number; readonly current?: boolean } = {}) => {
    if (!current) stale.add(name);
    return Effect.runPromise(Effect.provideService(Effect.flatten(listener.end(registrations[name], { grace, refusals })), Clock.Clock, clock));
  };
  const endListens = (name: Name) => Effect.runPromise(listener.endListens(registrations[name]));
  return { ...listener, stop, verifications: () => verifications, logs, sides, stale, end, endListens, registryCount };
};

const version = "2026-07-28";

export const message = (id: number | string, method: string, { _meta = {}, ...params }: Readonly<Record<string, unknown>> & { readonly _meta?: object } = {}) => ({
  jsonrpc: "2.0",
  id,
  method,
  params: {
    ...params,
    _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "fixture-client", version: "1.0.0" }, ..._meta },
  },
});

export type Sent = {
  readonly path?: string;
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
};

type Port = { readonly port: number };

export const headersOf = (method: string, params: Readonly<Record<string, unknown>>, { token = tokenOf("A"), headers = {} }: Sent = {}): Record<string, string> => ({
  host,
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "mcp-protocol-version": version,
  "mcp-method": method,
  ...(typeof params["name"] === "string" ? { "mcp-name": params["name"] } : {}),
  ...headers,
});

const headOf = (path: string, fields: Readonly<Record<string, string>>) => `POST ${path} HTTP/1.1\r\n${Object.entries(fields).map(([name, value]) => `${name}: ${value}`).join("\r\n")}\r\n\r\n`;

const connected = async (port: number) => {
  const socket = net.connect({ host: "127.0.0.1", port });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.on("error", () => undefined);
  onEnd(async () => void socket.destroy());
  return socket;
};

const mcp = `/${prefix}/mcp`;

const startOfNextRequest = "G";

export const readOn = (socket: net.Socket) => {
  socket.resume();
  const asking = setInterval(() => socket.write(startOfNextRequest), 100);
  socket.once("close", () => clearInterval(asking));
};

export const dialled = async ({ port }: Port) => {
  const socket = await connected(port);
  const state = { text: "", closed: false };
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const waiter of [...waiters]) waiter();
  };
  socket.on("data", (chunk) => {
    state.text += chunk.toString("latin1");
    wake();
  });
  socket.on("close", () => {
    state.closed = true;
    wake();
  });
  const until = (test: (current: typeof state) => boolean) =>
    within(
      new Promise<void>((resolve) => {
        const check = () => {
          if (!test(state)) return;
          waiters.delete(check);
          resolve();
        };
        waiters.add(check);
        check();
      }),
      20_000,
    );
  const status = async () => {
    await until(({ text }) => text.includes("\r\n\r\n"));
    return Number(state.text.split(" ")[1]);
  };
  return { socket, state, until, status };
};

export const raw = async (route: Port, method: string, params: Readonly<Record<string, unknown>> = {}, sent: Sent = {}, held = 0) => {
  const client = await dialled(route);
  const { socket } = client;
  const body = Buffer.from(JSON.stringify(message(1, method, params)));
  const cutAt = body.length - held;
  socket.write(headOf(sent.path ?? mcp, { ...headersOf(method, params, sent), "content-length": String(body.length) }));
  socket.write(body.subarray(0, cutAt));
  return { ...client, finish: () => void socket.write(body.subarray(cutAt)) };
};

export const post = async (route: Port, method: string, params: Readonly<Record<string, unknown>> = {}, sent: Sent = {}, body = JSON.stringify(message(1, method, params))) => {
  const response = await fetch(`http://127.0.0.1:${route.port}${sent.path ?? mcp}`, { method: "POST", headers: headersOf(method, params, sent), body, redirect: "manual", keepalive: false });
  return response;
};

export const call = (route: Port, name: string, sent: Sent = {}, input: Readonly<Record<string, unknown>> = {}) => post(route, "tools/call", { name, arguments: input }, sent);

export const rpc = async (response: Promise<Response>) => {
  const answer = await within(response);
  const text = await within(answer.text());
  const data = text.startsWith("{") ? text : text.split("\n").findLast((line) => line.startsWith("data: "))?.slice(6);
  return { status: answer.status, body: data === undefined ? undefined : JSON.parse(data) };
};

export const listed = async (route: Port, name: Name): Promise<{ readonly name: string; readonly inputSchema: { readonly properties?: object } }[]> => (await rpc(post(route, "tools/list", {}, { token: tokenOf(name) }))).body.result.tools;

const acknowledged = "notifications/subscriptions/acknowledged";

const changed = "notifications/tools/list_changed";

export const listen = async (route: Port, name: Name = "A", sent: Sent = { token: tokenOf(name) }) => {
  const client = await raw(route, "subscriptions/listen", { notifications: { toolsListChanged: true } }, sent);
  await client.until(({ text }) => text.includes(acknowledged));
  const changes = () => client.state.text.split(changed).length - 1;
  const isComplete = () => client.state.text.endsWith("0\r\n\r\n");
  return {
    ...client,
    changes,
    heard: (count: number) => client.until(() => changes() >= count),
    isEnded: () => client.state.closed || isComplete(),
    ended: () => client.until(isComplete),
  };
};

export const change = ({ sides }: Pick<Route, "sides">, name: Name, tool: string) => Effect.runPromise(sides[name].catalog.add(toolOf(tool)));

export const silentListen = async (route: Route, name: Name = "A") => {
  const client = await raw(route, "subscriptions/listen", { notifications: { resourceSubscriptions: [wideUri] } }, { token: tokenOf(name) });
  await client.until(({ text }) => text.includes(acknowledged));
  client.socket.pause();
  await silenced(route.sides[name].registry());
  return client;
};

export const silenced = ({ notifications }: Registry) =>
  Effect.runPromise(Effect.forEach(Array.from({ length: 60 }), () => Effect.andThen(notifications["notifications/resources/updated"]({ uri: wideUri }), Effect.sleep(2)), { discard: true }));
