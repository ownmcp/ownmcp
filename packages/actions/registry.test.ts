import { describe, expect, test } from "bun:test";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Context, Deferred, Effect, Fiber, Layer, Option, Ref, Schema } from "effect";
import { OpenRpc, type Rpc, RpcClient, type RpcGroup, RpcServer } from "effect/rpc";
import { actionCommands } from "./cli.ts";
import { action, actions, attemptShow, audienceOf, clientGrant, CommandPath, collisionsOf, effectOf, entriesOf, group, layerRunningWrites, mcpNameOf, mcpOf, wholeWrite } from "./registry.ts";

const Pair = Schema.Struct({ first: Schema.Number, second: Schema.Number });

const inProcess = <Rpcs extends Rpc.Any>(rpcs: RpcGroup.RpcGroup<Rpcs>) =>
  Effect.gen(function* () {
    const onRequest = yield* wholeWrite(rpcs);
    const { client, write } = yield* RpcClient.makeNoSerialization(rpcs, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
    const server = yield* RpcServer.makeNoSerialization(rpcs, { onFromServer: write });
    return client;
  });

const pairs = group(
  action("pair set", { description: "Writes both numbers of the pair, one after the other.", effect: "write", mcp: "none", payload: Pair, success: Pair, error: CatalogError }),
  action("pair show", { description: "Returns the pair.", effect: "read", mcp: "none", payload: Schema.Struct({}), success: Pair, error: CatalogError }),
);

describe("a write whose caller stopped", () => {
  test("is applied whole by a handler that writes in two steps, and the next read finds both numbers", async () => {
    const seen = await Effect.gen(function* () {
      const pair = yield* Ref.make({ first: 0, second: 0 });
      const halfway = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      const handlers = pairs.toLayer({
        "pair set": ({ first, second }) =>
          Ref.update(pair, (held) => ({ ...held, first })).pipe(
            Effect.andThen(Deferred.succeed(halfway, undefined)),
            Effect.andThen(Deferred.await(gate)),
            Effect.andThen(Ref.updateAndGet(pair, (held) => ({ ...held, second }))),
            Effect.onExit(() => Deferred.succeed(finished, undefined)),
          ),
        "pair show": () => Ref.get(pair),
      });
      const client = yield* inProcess(pairs).pipe(Effect.provide(Layer.merge(handlers, layerRunningWrites)));
      const write = yield* Effect.forkChild(client["pair set"]({ first: 1, second: 1 }));
      yield* Deferred.await(halfway);
      yield* Fiber.interrupt(write);
      yield* client["pair show"]({});
      yield* Deferred.succeed(gate, undefined);
      yield* Deferred.await(finished);
      return yield* client["pair show"]({});
    }).pipe(Effect.scoped, Effect.runPromise);
    expect(seen).toEqual({ first: 1, second: 1 });
  });
});

describe("an action name", () => {
  const options = { description: "Returns the records.", effect: "read", mcp: "none", payload: Schema.Struct({}), success: Schema.Struct({}), error: CatalogError } as const;

  test("of three words under app records keeps all three words as its command path and in its MCP name", () => {
    const exported = action("app records export", options);
    expect([Context.get(exported.annotations, CommandPath), mcpNameOf(exported)]).toEqual([["app", "records", "export"], "ownmcp_app_records_export"]);
  });
});

describe("the grant and attempt actions", () => {
  test("answer as ownmcp_client_grant, a write, and ownmcp_attempt_show, a read, beside every other action without a collision", () => {
    expect({
      grant: [Context.get(clientGrant.annotations, CommandPath), mcpNameOf(clientGrant), effectOf(clientGrant)],
      attempt: [Context.get(attemptShow.annotations, CommandPath), mcpNameOf(attemptShow), effectOf(attemptShow)],
      collisions: collisionsOf([...actions.requests.values()]).map(({ reason }) => reason),
    }).toEqual({
      grant: [["client", "grant"], "ownmcp_client_grant", "write"],
      attempt: [["attempt", "show"], "ownmcp_attempt_show", "read"],
      collisions: [],
    });
  });
});

describe("the audience of each action", () => {
  test("F6: names who calls each action and the entries it answers on", () => {
    const owner = { audience: "owner", entries: ["ipc", "cli"] } as const;
    const ipc = { audience: "owner", entries: ["ipc"] } as const;
    const desktop = { audience: "owner", entries: ["ipc", "cli", "mcpDesktopControl"] } as const;
    const client = { audience: "client", entries: ["ipc", "cli", "mcp"] } as const;
    expect(Object.fromEntries([...actions.requests.values()].map((rpc) => [rpc._tag, { audience: audienceOf(rpc), entries: entriesOf(rpc) }]))).toEqual({
      schema: desktop,
      "status show": desktop,
      "settings show": desktop,
      "settings set": desktop,
      "client list": desktop,
      "client group": owner,
      "client access": owner,
      "client grant": owner,
      "client remove": owner,
      "client detect": owner,
      "client setup": owner,
      "client connect": owner,
      "client undo": owner,
      "account list": desktop,
      "account pause": desktop,
      "account resume": desktop,
      "account disconnect": desktop,
      "account connect": desktop,
      "account delete-data": owner,
      "account files": ipc,
      "account open-folder": ipc,
      "account delete": ipc,
      "capture delete": owner,
      "integration list": desktop,
      "integration refresh": owner,
      "integration actions": owner,
      "attempt show": client,
      "attempt list": client,
      "attempt check": client,
      "tool call": owner,
      "catalog list": ipc,
      "catalog call": ipc,
      "schedule show": desktop,
      "schedule set": desktop,
      "schedule off": desktop,
      "limit show": desktop,
      "limit set": desktop,
      "settings export": owner,
      "settings import": owner,
      "activity list": desktop,
      "activity device": owner,
      "activity writes": owner,
      "storage show": desktop,
      "storage check": owner,
      "storage reclaim": desktop,
      "storage renew": owner,
      "tailscale show": owner,
      "tailscale route": owner,
      "event read": client,
      "feed snapshot": client,
    });
  });

  test("no action that records a website or shows a recording is in reach of an assistant", () => {
    const reached = [...actions.requests.values()].filter((action) => mcpOf(action) !== "none").map((action) => Context.get(action.annotations, CommandPath).join(" "));
    expect(reached.filter((name) => /^(?:author|capture|recording)\b/u.test(name))).toEqual([]);
  });

  test("no description that an assistant reads names the command that starts a new file", () => {
    const read = [...actions.requests.values()].filter((action) => mcpOf(action) !== "none").map((action) => [mcpNameOf(action), Context.getOption(action.annotations, OpenRpc.Description)] as const);
    expect(read.filter(([, description]) => Option.isNone(description) || /storage[ _]renew/u.test(description.value)).map(([name]) => name)).toEqual([]);
  });

  test("F9: the command line holds a command for every action outside catalog list and catalog call", () => {
    expect(actionCommands(actions, () => Effect.void).map(({ name }) => name)).toEqual(["schema", "status", "settings", "client", "account", "capture", "integration", "attempt", "tool", "schedule", "limit", "activity", "storage", "tailscale", "event", "feed"]);
  });
});
