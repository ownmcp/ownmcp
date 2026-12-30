import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { errorMeta } from "@ownmcp.dev/contracts/errors";
import { type Catalog, makeCatalog } from "@ownmcp.dev/core/catalog";
import type { Dispatcher, ToolCall } from "@ownmcp.dev/core/dispatcher";
import type { ToolDefinition, View } from "@ownmcp.dev/core/tool";
import { Cause, Context, Effect, Exit, Fiber, Layer, Logger, Metric, Schema, Scope, Stream, Tracer } from "effect";
import { McpSchema, McpServer } from "effect/ai";
import { type ByteStreams, type Connection, type Front, openConnection, registrations } from "./server.ts";

type Message = { readonly [key: string]: unknown };

const identity = { name: "ownmcp-fixture", version: "1.0.0" };
const viewUri = "ui://fixture/view";
const view: View = {
  name: "view",
  read: { contents: [{ uri: viewUri, mimeType: "text/html;profile=mcp-app", text: "<p>Fixture</p>", _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } } }] },
  meta: () => ({}),
  refusal: () => ({}),
};
const Answer = Schema.Struct({ tool: Schema.String });

const readTool = (name: string, description = `Reads ${name}.`): ToolDefinition => ({ name, description, input: Schema.Struct({}), output: Answer, annotations: { readOnlyHint: true } });

const within = <A>(promise: Promise<A>, ms = 3000): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No result within ${ms} ms.`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const fibers: Fiber.Fiber<unknown, unknown>[] = [];
const closers: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close().catch(() => undefined)));
  await Promise.all(fibers.splice(0).map((fiber) => Effect.runPromise(Fiber.interrupt(fiber))));
});

const wirePair = () => {
  const toServer = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const writer = toServer.writable.getWriter();
  const reader = toClient.readable.getReader();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const received: Message[] = [];
  const sent: Message[] = [];
  const waiting: { readonly matches: () => boolean; readonly resolve: () => void }[] = [];
  const settle = () => {
    for (const waiter of waiting.filter((candidate) => candidate.matches())) {
      waiting.splice(waiting.indexOf(waiter), 1);
      waiter.resolve();
    }
  };
  const count = (method: string) => received.filter((message) => message.method === method).length;
  const wire = {
    onmessage: undefined as ((message: Message) => void) | undefined,
    onclose: undefined as (() => void) | undefined,
    onerror: undefined as ((error: Error) => void) | undefined,
    start: async () => {
      void (async () => {
        let pending = "";
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          const lines = (pending + decoder.decode(chunk.value, { stream: true })).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines.filter((entry) => entry !== "")) {
            const message: Message = JSON.parse(line);
            received.push(message);
            settle();
            wire.onmessage?.(message);
          }
        }
      })()
        .catch(() => undefined)
        .then(() => wire.onclose?.());
    },
    send: async (message: Message) => {
      sent.push(message);
      await writer.write(encoder.encode(`${JSON.stringify(message)}\n`));
    },
    close: async () => {
      await writer.close().catch(() => undefined);
    },
    sent,
    count,
    reaches: (method: string, times: number) => new Promise<void>((resolve) => {
      waiting.push({ matches: () => count(method) >= times, resolve });
      settle();
    }),
  };
  const server: ByteStreams = { readable: toServer.readable, writable: toClient.writable };
  return { server, wire };
};

const changed = "notifications/tools/list_changed";

const peer = async (front: Front, provide: <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.Effect<A, E, Scope.Scope> = (effect) => effect) => {
  const { server, wire } = wirePair();
  const opened = Promise.withResolvers<Connection>();
  const fiber = Effect.runFork(Effect.scoped(provide(Effect.flatMap(openConnection(front, server), (connection) => Effect.andThen(Effect.sync(() => opened.resolve(connection)), connection.ended)))));
  fibers.push(fiber);
  const connection = await within(opened.promise);
  const client = new Client({ name: "fixture-client", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(wire);
  closers.push(() => client.close());
  const names = async () => (await client.listTools()).tools.map((tool) => tool.name).sort();
  return { client, wire, connection, fiber, names };
};

const gatedDispatcher = () => {
  const calls: ToolCall[] = [];
  const held = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  const dispatcher: Dispatcher = {
    dispatch: (call) =>
      Effect.suspend(() => {
        calls.push(call);
        if (typeof call.input !== "object" || call.input === null || !("value" in call.input) || call.input.value !== "held") return Effect.succeed({ value: { tool: call.tool } });
        admitted.resolve();
        return Effect.as(Effect.promise(() => held.promise), { value: { tool: call.tool } });
      }),
  };
  return { dispatcher, calls, admitted: admitted.promise, release: held.resolve };
};

const catalogOf = (tools: readonly ToolDefinition[]) => Effect.runPromise(makeCatalog({ tools }));

const heldBy = (connection: Connection) => Effect.runPromise(Metric.value(Metric.withAttributes(registrations, { connection: connection.id })));

const heldInSum = () => Effect.runPromise(Metric.value(registrations));

describe("the live catalog of a stdio connection", () => {
  test("tells an idle subscribed peer about a tool added, replaced, removed and added again, ends an admitted call by the definition that admitted it, and keeps the second principal's list its own", async () => {
    const sumBefore = (await heldInSum()).value;
    const first = gatedDispatcher();
    const catalog = await catalogOf([readTool("base")]);
    const watched = await peer({ identity, catalog, dispatcher: first.dispatcher });
    const other = await peer({ identity, catalog: await catalogOf([readTool("own")]), dispatcher: gatedDispatcher().dispatcher });
    await watched.client.listen({ toolsListChanged: true });
    await other.client.listen({ toolsListChanged: true });

    const revision = async (change: Effect.Effect<void>, count: number) => {
      const requests = watched.wire.sent.length;
      await Effect.runPromise(change);
      await within(watched.wire.reaches(changed, count));
      const idle = watched.wire.sent.length === requests;
      const listed = (await watched.client.listTools()).tools.find((tool) => tool.name === "live");
      return { idle, listed: listed?.description };
    };
    const call = (input: Message) =>
      watched.client.callTool({ name: "live", arguments: input }).then(
        (result) => (result.isError === true ? (result._meta as { readonly [errorMeta]?: { readonly class?: string } } | undefined)?.[errorMeta]?.class : result.structuredContent),
        (error: { readonly code?: number }) => error.code,
      );

    const added = await revision(catalog.add(readTool("live", "Before.")), 1);
    const before = await call({});
    const replaced = await revision(catalog.add({ ...readTool("live", "After."), input: Schema.Struct({ value: Schema.String }) }), 2);
    const byNewSchema = await call({});
    const admitted = call({ value: "held" });
    await within(first.admitted);
    const dispatchedBeforeRemoval = first.calls.length;
    const removed = await revision(catalog.remove("live"), 3);
    const retiredName = await call({ value: "x" });
    const dispatchedAfterRetired = first.calls.length;
    first.release();
    const admittedResult = await within(admitted);
    const again = await revision(catalog.add(readTool("live", "Again.")), 4);
    const current = await call({});

    expect({ added, before, replaced, byNewSchema, removed, retiredName, admittedResult, again, current }).toEqual({
      added: { idle: true, listed: "Before." },
      before: { tool: "live" },
      replaced: { idle: true, listed: "After." },
      byNewSchema: "InputInvalid",
      removed: { idle: true, listed: undefined },
      retiredName: -32602,
      admittedResult: { tool: "live" },
      again: { idle: true, listed: "Again." },
      current: { tool: "live" },
    });
    expect({ executionsOfTheRetiredName: dispatchedAfterRetired - dispatchedBeforeRemoval, changes: watched.wire.count(changed) }).toEqual({ executionsOfTheRetiredName: 0, changes: 4 });
    expect({ list: await other.names(), changes: other.wire.count(changed) }).toEqual({ list: ["own"], changes: 0 });
    expect({ watched: (await heldBy(watched.connection)).value, other: (await heldBy(other.connection)).value, sum: (await heldInSum()).value - sumBefore }).toEqual({ watched: 2, other: 1, sum: 3 });
  });
});

class Engine extends Context.Service<Engine, { readonly catalog: Catalog; readonly dispatcher: Dispatcher }>()("test/Engine") {}

describe("two stdio peers at once", () => {
  test("get a registry each under a parent that holds one, and share the engine's catalog, dispatcher, logger and tracer, acquired once", async () => {
    let acquired = 0;
    const calls: ToolCall[] = [];
    const engineLayer = Layer.effect(
      Engine,
      Effect.acquireRelease(
        Effect.gen(function* () {
          acquired += 1;
          const catalog = yield* makeCatalog({ tools: [{ ...readTool("base"), annotations: { readOnlyHint: true }, view }, readTool("boom")] });
          const dispatcher: Dispatcher = {
            dispatch: (call) => Effect.suspend(() => (calls.push(call), call.tool === "boom" ? Effect.die(new Error("The test defect.")) : Effect.succeed({ value: { tool: call.tool } }))),
          };
          return { catalog, dispatcher };
        }),
        () => Effect.void,
      ),
    );
    const scope = await Effect.runPromise(Scope.make());
    closers.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
    const parent = await Effect.runPromise(Layer.makeMemoMap);
    const built = await Effect.runPromise(Layer.buildWithMemoMap(Layer.merge(engineLayer, McpServer.McpServer.layer), parent, scope));
    const { catalog, dispatcher } = Context.get(built, Engine);
    const parentRegistry = Context.get(built, McpServer.McpServer);
    const logged: string[] = [];
    const spans: string[] = [];
    const logger = Logger.make(({ logLevel, cause }) => void logged.push(`${logLevel} ${Cause.pretty(cause)}`));
    const tracer = Tracer.make({
      span: (options) => {
        spans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    const inEngine = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
      effect.pipe(Effect.provideService(Layer.CurrentMemoMap, parent), Effect.provide(Logger.layer([logger])), Effect.withTracer(tracer));
    const front: Front = { identity, catalog, dispatcher };
    const [a, b] = [await peer(front, inEngine), await peer(front, inEngine)];
    for (const { client } of [a, b]) await client.listen({ toolsListChanged: true, resourceSubscriptions: [viewUri] });

    await Effect.runPromise(
      a.connection.registry.addTool({
        tool: new McpSchema.Tool({ name: "marker", inputSchema: { type: "object" } }),
        annotations: Context.empty(),
        handle: () => Effect.succeed(new McpSchema.CallToolResult({ content: [] })),
      }),
    );
    expect({
      registries: { distinct: a.connection.registry !== b.connection.registry, fromParent: [a, b].some(({ connection }) => connection.registry === parentRegistry) },
      lists: [await a.names(), await b.names()],
    }).toEqual({
      registries: { distinct: true, fromParent: false },
      lists: [
        ["base", "boom", "marker"],
        ["base", "boom"],
      ],
    });

    await within(a.wire.reaches(changed, 1));
    await Effect.runPromise(a.connection.registry.notifications["notifications/resources/updated"]({ uri: viewUri }));
    await within(a.wire.reaches("notifications/resources/updated", 1));
    await Effect.runPromise(catalog.add(readTool("shared")));
    await within(Promise.all([a.wire.reaches(changed, 2), b.wire.reaches(changed, 1)]));
    for (const { client } of [a, b]) {
      await client.callTool({ name: "base", arguments: {} });
      await client.callTool({ name: "boom", arguments: {} }).catch(() => undefined);
    }

    expect({ updates: [a, b].map(({ wire }) => wire.count("notifications/resources/updated")), lists: [await a.names(), await b.names()] }).toEqual({
      updates: [1, 0],
      lists: [
        ["base", "boom", "marker", "shared"],
        ["base", "boom", "shared"],
      ],
    });
    expect({
      acquired,
      dispatched: calls.map((call) => call.tool),
      defectsLogged: logged.filter((entry) => entry.startsWith("Error") && entry.includes("The test defect.")).length,
      callSpans: spans.filter((name) => name.startsWith("tools/call")).length,
    }).toEqual({ acquired: 1, dispatched: ["base", "boom", "base", "boom"], defectsLogged: 2, callSpans: 4 });
  });
});

describe("the catalog's revisions on four stdio peers", () => {
  test("reach every live registry once and in order while one follower is held inside the second, list that revision for a peer that opens during it, and leave the registrations of a peer that closes during it at zero", async () => {
    const catalog = await catalogOf([readTool("base")]);
    const front: Front = { identity, catalog, dispatcher: gatedDispatcher().dispatcher };
    const holding = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held: Front = {
      ...front,
      catalog: {
        ...catalog,
        tools: catalog.tools.pipe(Stream.tap((tools) => (tools.has("two") ? Effect.andThen(Effect.sync(holding.resolve), Effect.promise(() => release.promise)) : Effect.void))),
      },
    };
    const watch = async (on: Front) => {
      const opened = await peer(on);
      const lists: string[][] = [];
      const waiting: { readonly count: number; readonly resolve: () => void }[] = [];
      opened.client.setNotificationHandler(changed, () =>
        void opened.names().then((names) => {
          lists.push(names);
          for (const waiter of waiting.filter(({ count }) => lists.length >= count)) waiter.resolve();
        }),
      );
      await opened.client.listen({ toolsListChanged: true });
      const listed = (count: number) => {
        const reached = Promise.withResolvers<void>();
        waiting.push({ count, resolve: reached.resolve });
        if (lists.length >= count) reached.resolve();
        return within(reached.promise);
      };
      return { ...opened, lists, listed };
    };
    const [a, b, c] = [await watch(held), await watch(front), await watch(front)];
    const outside = (await heldInSum()).value - 3;
    const first = ["base", "one"];
    const second = ["base", "one", "two"];
    const third = ["base", "two"];

    await Effect.runPromise(catalog.add(readTool("one")));
    await Promise.all([a, b, c].map((each) => each.listed(1)));

    await Effect.runPromise(catalog.add(readTool("two")));
    await within(holding.promise);
    await b.listed(2);
    const whileHeld = { a: await a.names(), b: await b.names() };
    const d = await watch(front);
    const firstOfD = await d.names();
    await c.client.close();
    await within(Effect.runPromise(Fiber.await(c.fiber)));
    const closedAtRelease = (await heldBy(c.connection)).value;
    release.resolve();
    await a.listed(2);

    await Effect.runPromise(catalog.remove("one"));
    await Promise.all([a.listed(3), b.listed(3), d.listed(1)]);

    expect({ whileHeld, firstOfD, closedAtRelease }).toEqual({ whileHeld: { a: first, b: second }, firstOfD: second, closedAtRelease: 0 });
    expect({ a: a.lists, b: b.lists, d: d.lists }).toEqual({ a: [first, second, third], b: [first, second, third], d: [third] });
    expect({ changes: [a, b, d].map(({ wire }) => wire.count(changed)), closedHeld: (await heldBy(c.connection)).value, live: (await heldInSum()).value - outside }).toEqual({ changes: [3, 3, 1], closedHeld: 0, live: 3 * 3 });
  });
});
