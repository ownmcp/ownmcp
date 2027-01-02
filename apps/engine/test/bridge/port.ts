import type { Bridge, Host, Network } from "@ownmcp.dev/bridge-sdk";
import type { Connection } from "@ownmcp.dev/bridge-sdk/connect";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import type { SessionStore } from "@ownmcp.dev/bridge-sdk/session-store";
import { type Cooldown, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Effect, Option, Stream } from "effect";
import { chatBridge, savedSession } from "../../../../fixtures/chat/bridge.ts";
import { type Service, startService } from "../../../../fixtures/chat/service.ts";
import type { BridgeConnections } from "../../src/bridge/host.ts";
import type { Health } from "../../src/bridge/outcomes.ts";

const token = "token-1";

const self = "me";

const networkTo = ({ reach }: Pick<Service, "reach">): Network => ({
  fetch: (input, init) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set("host", url.host);
    return fetch(new Request(reach(url), { method: request.method, headers, signal: request.signal, ...(request.body === null ? {} : { body: request.body }) }));
  },
  webSocket: async (address, { headers = {} } = {}) => {
    const url = new URL(address);
    return new WebSocket(reach(url), { headers: { ...headers, host: url.host } });
  },
});

const storeOver = (session: Map<string, Uint8Array>): SessionStore => ({
  get: (key) => Effect.sync(() => Option.fromUndefinedOr(session.get(key))),
  keys: (prefix) => Effect.sync(() => [...session.keys()].filter((key) => key.startsWith(prefix))),
  transact: (_, merge) =>
    Effect.sync(() => {
      const { set = new Map<string, Uint8Array>(), remove = [], result } = merge(new Map(session));
      for (const [key, value] of set) session.set(key, value);
      for (const key of remove) session.delete(key);
      return result;
    }),
});

export const connected = (service: Pick<Service, "reach">, account: string, network: (inner: Network) => Network = (inner) => inner, bridge: Bridge = chatBridge) => {
  const host: Host = { ...network(networkTo(service)), binding: { account, route: RouteId.make("linked"), generation: 1 }, store: storeOver(new Map(savedSession({ token, person: self }))), directory: "", assets: "" };
  return Effect.orDie(bridge.connect(host, []));
};

export const portOver = (connections: ReadonlyMap<string, Connection>, healths: ReadonlyMap<string, Health> = new Map()) => {
  const full = new Map<string, Cooldown>();
  let open = 0;
  let given = 0;
  const port: BridgeConnections = {
    connection: (account) =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          const connection = connections.get(account);
          if (connection === undefined) return Effect.fail(new SessionUnavailable({ account }));
          open += 1;
          given += 1;
          return Effect.succeed(connection);
        }),
        () => Effect.sync(() => void (open -= 1)),
      ),
    busy: (account) => full.get(account),
    health: (account) => Effect.sync(() => healths.get(account)),
  };
  return { port, open: () => open, given: () => given, fill: (account: string, until: Cooldown) => void full.set(account, until) };
};

export const chatPort = (accounts: ReadonlyArray<string>, network?: (inner: Network) => Network) =>
  Effect.gen(function* () {
    const service = yield* startService({ token });
    const connections = new Map<string, Connection>();
    const healths = new Map<string, Health>();
    for (const account of accounts) {
      const connection = yield* connected(service, account, network);
      connections.set(account, connection);
      yield* connection.events.pipe(
        Stream.runForEach((event) => Effect.sync(() => void (event._tag === "Health" && healths.set(account, event)))),
        Effect.ignore,
        Effect.forkScoped({ startImmediately: true }),
      );
    }
    return { service, ...portOver(connections, healths) };
  });
