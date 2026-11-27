import { afterEach, describe, expect, jest, test } from "bun:test";
import { Client as JulyClient } from "@modelcontextprotocol/client";
import { Client as SessionClient } from "@modelcontextprotocol/sdk/client/index.js";
import { errorMeta, type ToolResultError } from "@ownmcp/contracts/errors";
import { type Catalog, makeCatalog } from "@ownmcp/core/catalog";
import type { Dispatcher, ToolCall } from "@ownmcp/core/dispatcher";
import { type JsonObject, type Meta, requiresUserInteraction, type ToolDefinition } from "@ownmcp/core/tool";
import { Effect, Fiber, Schema, SchemaGetter } from "effect";
import { maxLineBytes } from "./lines.ts";
import { type ByteStreams, errorBurst, errorLength, errorWindow, type Front, maxOpenRequests, serveConnection } from "./server.ts";

type Message = { readonly [key: string]: unknown };

type Wire = {
  readonly start: () => Promise<void>;
  readonly send: (message: Message) => Promise<void>;
  readonly close: () => Promise<void>;
  onmessage?: (message: Message) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  readonly received: Message[];
  readonly sent: Message[];
  readonly arrival: (method: string) => Promise<Message>;
};

const viewUri = "ui://fixture/view";
const viewMime = "text/html;profile=mcp-app";
const viewHtml = "<p>Fixture</p>";
const ToolOutput = Schema.Struct({ tool: Schema.String });

const readTool = (name: string, meta?: Meta): ToolDefinition => ({
  name,
  description: `Reads ${name}.`,
  input: Schema.Struct({}),
  output: ToolOutput,
  annotations: { readOnlyHint: true },
  ...(meta === undefined ? {} : { meta }),
});

const writeTool: ToolDefinition = {
  name: "write",
  title: "Write a value",
  description: "Writes a value.",
  input: Schema.Struct({ value: Schema.String.check(Schema.isMinLength(3)) }),
  output: ToolOutput,
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
  meta: { [requiresUserInteraction]: true },
};

const fixtureTools = [readTool("read"), writeTool, readTool("view", { ui: { resourceUri: viewUri } })];

const denied: ToolResultError = { _tag: "GrantDenied" };

const fixtureDispatcher = () => {
  const calls: ToolCall[] = [];
  const dispatcher: Dispatcher = {
    dispatch: (call) =>
      Effect.suspend(() => {
        calls.push(call);
        return call.input !== null && typeof call.input === "object" && "value" in call.input && call.input.value === "denied"
          ? Effect.fail(denied)
          : Effect.succeed({ tool: call.tool });
      }),
  };
  return { dispatcher, calls };
};

const wirePair = (): { readonly server: ByteStreams; readonly client: Wire } => {
  const toServer = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const writer = toServer.writable.getWriter();
  const reader = toClient.readable.getReader();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const waiting: { readonly method: string; readonly resolve: (message: Message) => void }[] = [];
  const received: Message[] = [];
  const sent: Message[] = [];
  const accept = (message: Message) => {
    received.push(message);
    for (const waiter of waiting.filter((candidate) => candidate.method === message.method)) {
      waiting.splice(waiting.indexOf(waiter), 1);
      waiter.resolve(message);
    }
    wire.onmessage?.(message);
  };
  const pump = async () => {
    let pending = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const lines = (pending + decoder.decode(chunk.value, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (line !== "") accept(JSON.parse(line));
    }
  };
  const wire: Wire = {
    start: async () => {
      void pump()
        .catch(() => undefined)
        .then(() => wire.onclose?.());
    },
    send: async (message) => {
      sent.push(message);
      await writer.write(encoder.encode(`${JSON.stringify(message)}\n`));
    },
    close: async () => {
      await writer.close().catch(() => undefined);
    },
    received,
    sent,
    arrival: (method) => new Promise((resolve) => waiting.push({ method, resolve })),
  };
  return { server: { readable: toServer.readable, writable: toClient.writable }, client: wire };
};

type Listing = { readonly tools: readonly { readonly name: string; readonly _meta?: object | undefined }[] };
type CallResult = { readonly isError?: boolean | undefined; readonly content: readonly object[]; readonly structuredContent?: unknown; readonly _meta?: unknown };

type Connected = {
  readonly wire: Wire;
  readonly listTools: () => Promise<Listing>;
  readonly callTool: (name: string, input: Message) => Promise<CallResult>;
  readonly readResource: (uri: string) => Promise<{ readonly contents: readonly object[] }>;
  readonly watchTools: () => Promise<void>;
  readonly close: () => Promise<void>;
};

type Era = {
  readonly name: string;
  readonly opening: string;
  readonly opened: object;
  readonly connect: (wire: Wire) => Promise<Connected>;
};

const clientInfo = { name: "fixture-client", version: "1.0.0" };
const identity = { name: "ownmcp-fixture", version: "1.0.0" };

const sessionEra: Era = {
  name: "the session protocol through @modelcontextprotocol/sdk 1.32.1",
  opening: "initialize",
  opened: { protocolVersion: "2025-11-25", serverInfo: identity },
  connect: async (wire) => {
    const client = new SessionClient(clientInfo, { capabilities: {} });
    await client.connect(wire);
    return {
      wire,
      listTools: () => client.listTools(),
      callTool: (name, input) => client.callTool({ name, arguments: input }).then((result) => ({ ...result, content: Array.isArray(result.content) ? result.content : [] })),
      readResource: (uri) => client.readResource({ uri }),
      watchTools: async () => undefined,
      close: () => client.close(),
    };
  },
};

const julyEra: Era = {
  name: "2026-07-28 through @modelcontextprotocol/client 2.4.0",
  opening: "server/discover",
  opened: { supportedVersions: ["2026-07-28"], _meta: { "io.modelcontextprotocol/serverInfo": identity } },
  connect: async (wire) => {
    const client = new JulyClient(clientInfo, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(wire);
    return {
      wire,
      listTools: () => client.listTools(),
      callTool: (name, input) => client.callTool({ name, arguments: input }),
      readResource: (uri) => client.readResource({ uri }),
      watchTools: async () => {
        await client.listen({ toolsListChanged: true });
      },
      close: () => client.close(),
    };
  },
};

const running: Fiber.Fiber<void>[] = [];
const clients: Connected[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all([...clients.splice(0).map((client) => client.close()), ...closers.splice(0).map((close) => close())].map((closing) => closing.catch(() => undefined)));
  await Promise.all(running.splice(0).map((fiber) => Effect.runPromise(Fiber.interrupt(fiber))));
});

const within = <A>(promise: Promise<A>, ms = 1000): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No result within ${ms} ms.`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const host = async (tools: readonly ToolDefinition[] = fixtureTools) => {
  const catalog = await Effect.runPromise(makeCatalog({ tools, resources: [{ uri: viewUri, name: "view", mimeType: viewMime, text: viewHtml }] }));
  const { dispatcher, calls } = fixtureDispatcher();
  return { catalog, calls, open: (era: Era) => open(era, catalog, dispatcher) };
};

const open = async (era: Era, catalog: Catalog, dispatcher: Dispatcher) => {
  const { server, client } = wirePair();
  running.push(Effect.runFork(serveConnection({ identity, catalog, dispatcher }, server)));
  const connected = await era.connect(client);
  clients.push(connected);
  return connected;
};

const names = (listing: Listing) => listing.tools.map((tool) => tool.name).sort();

const listedChange = (connected: Connected) => connected.wire.arrival("notifications/tools/list_changed");

const addedTool = readTool("added");

type MutableTool = {
  name: string;
  description: string;
  input: Schema.Codec<unknown, JsonObject>;
  output: Schema.Codec<unknown, JsonObject>;
  annotations: { readonly readOnlyHint: true };
};

const mutableTool = (): MutableTool => ({ name: "mutable", description: "Reads before.", input: Schema.Struct({}), output: ToolOutput, annotations: { readOnlyHint: true } });

describe.each([sessionEra, julyEra])("the front over $name", (era) => {
  test("answers the opening exchange with its era and the tools capability", async () => {
    const { wire } = await (await host()).open(era);
    const opening = wire.sent.find((message) => message.method === era.opening);
    expect(wire.received.find((message) => message.id === opening?.id)?.result).toMatchObject({
      ...era.opened,
      capabilities: { tools: { listChanged: true }, resources: {} },
    });
  });

  test("lists the tools of the catalog", async () => {
    const connected = await (await host()).open(era);
    expect(names(await connected.listTools())).toEqual(["read", "view", "write"]);
  });

  test("lists a write tool with the four annotations, the interaction flag and its input schema", async () => {
    const connected = await (await host()).open(era);
    const write = (await connected.listTools()).tools.find((tool) => tool.name === "write");
    expect(write).toMatchObject({
      title: "Write a value",
      description: "Writes a value.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      _meta: { [requiresUserInteraction]: true },
      inputSchema: { type: "object", required: ["value"], properties: { value: { type: "string" } } },
      outputSchema: { type: "object", required: ["tool"] },
    });
  });

  test("lists the _meta of a tool that points to its ui:// view", async () => {
    const connected = await (await host()).open(era);
    expect((await connected.listTools()).tools.find((tool) => tool.name === "view")?._meta).toEqual({ ui: { resourceUri: viewUri } });
  });

  test("returns the dispatcher's output as structured content and as text", async () => {
    const fixture = await host();
    const connected = await fixture.open(era);
    const result = await connected.callTool("write", { value: "hello" });
    expect(result.structuredContent).toEqual({ tool: "write" });
    expect(result.content).toEqual([{ type: "text", text: '{"tool":"write"}' }]);
    expect(fixture.calls).toEqual([{ tool: "write", input: { value: "hello" } }]);
  });

  test("reads the ui:// resource", async () => {
    const connected = await (await host()).open(era);
    expect((await connected.readResource(viewUri)).contents).toEqual([{ uri: viewUri, mimeType: viewMime, text: viewHtml }]);
  });

  test("returns a failure of the dispatcher to a client that listed the tool, with its stable code and no structured content", async () => {
    const connected = await (await host()).open(era);
    await connected.listTools();
    const result = await connected.callTool("write", { value: "denied" });
    expect(result).toMatchObject({ isError: true, _meta: { [errorMeta]: { class: "GrantDenied", code: "grant_denied", nextAction: { kind: "ask_the_user" } } } });
    expect(result.structuredContent).toBeUndefined();
  });

  test("refuses an input outside the schema as InputInvalid with zero dispatches", async () => {
    const fixture = await host();
    const connected = await fixture.open(era);
    expect(await connected.callTool("write", { value: "x" })).toMatchObject({
      isError: true,
      _meta: { [errorMeta]: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" } } },
    });
    expect(fixture.calls).toEqual([]);
  });

  test("ends a call of a tool the catalog does not hold in the protocol error with zero dispatches", async () => {
    const fixture = await host();
    const connected = await fixture.open(era);
    await expect(connected.callTool("absent", {})).rejects.toMatchObject({ code: -32602 });
    expect(fixture.calls).toEqual([]);
  });

  test("lists and calls a tool the host adds at run time and tells the client", async () => {
    const fixture = await host();
    const connected = await fixture.open(era);
    await connected.watchTools();
    const change = listedChange(connected);
    await Effect.runPromise(fixture.catalog.add(addedTool));
    await change;
    expect(names(await connected.listTools())).toEqual(["added", "read", "view", "write"]);
    expect((await connected.callTool("added", {})).structuredContent).toEqual({ tool: "added" });
  });

  test("drops a tool the host removes at run time", async () => {
    const fixture = await host();
    const connected = await fixture.open(era);
    await connected.watchTools();
    const change = listedChange(connected);
    await Effect.runPromise(fixture.catalog.remove("read"));
    await change;
    expect(names(await connected.listTools())).toEqual(["view", "write"]);
    await expect(connected.callTool("read", {})).rejects.toMatchObject({ code: -32602 });
    expect(fixture.calls).toEqual([]);
  });

  test("lists the new definition of a tool the host replaces at run time", async () => {
    const fixture = await host();
    const connected = await fixture.open(era);
    await connected.watchTools();
    const change = listedChange(connected);
    await Effect.runPromise(fixture.catalog.add({ ...readTool("read"), description: "Reads it again." }));
    await change;
    expect((await connected.listTools()).tools.find((tool) => tool.name === "read")).toMatchObject({ description: "Reads it again." });
  });

  const addedOnce = async () => {
    const mutable = mutableTool();
    const fixture = await host();
    const connected = await fixture.open(era);
    await connected.watchTools();
    const first = listedChange(connected);
    await Effect.runPromise(fixture.catalog.add(mutable));
    await within(first);
    const addAgain = async () => {
      const second = listedChange(connected);
      await Effect.runPromise(fixture.catalog.add(mutable));
      await within(second);
    };
    return { fixture, connected, mutable, addAgain };
  };

  const listedMutable = async (connected: Connected) => (await connected.listTools()).tools.find((tool) => tool.name === "mutable");

  test("lists the new description of a tool the caller changes in place and adds again", async () => {
    const { connected, mutable, addAgain } = await addedOnce();
    expect(await listedMutable(connected)).toMatchObject({ description: "Reads before." });
    mutable.description = "Reads after.";
    await addAgain();
    expect(await listedMutable(connected)).toMatchObject({ description: "Reads after." });
  });

  test("refuses a call by the new input schema of a tool the caller changes in place and adds again", async () => {
    const { fixture, connected, mutable, addAgain } = await addedOnce();
    mutable.input = Schema.Struct({ value: Schema.String });
    await addAgain();
    expect(await connected.callTool("mutable", {})).toMatchObject({ isError: true, _meta: { [errorMeta]: { class: "InputInvalid", code: "input_invalid" } } });
    expect(fixture.calls).toEqual([]);
  });

  test("tells a second client that sends no request about a tool added for the first", async () => {
    const fixture = await host();
    const idle = await fixture.open(era);
    await idle.watchTools();
    const active = await fixture.open(era);
    const change = listedChange(idle);
    const requestsBefore = idle.wire.sent.length;
    await Effect.runPromise(fixture.catalog.add(addedTool));
    expect(names(await active.listTools())).toContain("added");
    expect(await change).not.toHaveProperty("id");
    expect(idle.wire.sent.length).toBe(requestsBefore);
    expect(names(await idle.listTools())).toContain("added");
  });
});

const oneWay = Schema.String.pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.passthrough(), encode: SchemaGetter.forbiddenEncoding }));

test("refuses an input that decodes but does not encode as InputInvalid with zero dispatches", async () => {
  const fixture = await host([{ ...readTool("oneway"), input: Schema.Struct({ value: oneWay }) }]);
  const connected = await fixture.open(julyEra);
  expect(await connected.callTool("oneway", { value: "x" })).toMatchObject({
    isError: true,
    _meta: { [errorMeta]: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" } } },
  });
  expect(fixture.calls).toEqual([]);
});

const encoder = new TextEncoder();
const frame = (message: Message) => encoder.encode(`${JSON.stringify(message)}\n`);
const opening = [
  frame({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo } }),
  frame({ jsonrpc: "2.0", method: "notifications/initialized" }),
  frame({ jsonrpc: "2.0", id: 2, method: "ping" }),
  frame({ jsonrpc: "2.0", id: 3, method: "ping" }),
];

const input = (chunks: readonly Uint8Array[]) => {
  let opened: ReadableStreamDefaultController<Uint8Array> | undefined;
  const readable = new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) controller.enqueue(chunk);
      opened = controller;
    },
  });
  return { readable, push: (chunk: Uint8Array) => opened?.enqueue(chunk), end: () => opened?.close() };
};

const blockedSink = () => {
  let accepted = 0;
  const blocked = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<boolean>();
  const writable = new WritableStream<Uint8Array>({
    write: () => {
      accepted += 1;
      if (accepted === 1) return;
      blocked.resolve();
      return held.promise;
    },
    close: () => closed.resolve(true),
    abort: () => {
      aborted.resolve();
      closed.resolve(false);
    },
  });
  return { writable, blocked: blocked.promise, release: held.resolve, aborted: aborted.promise, closed: closed.promise, accepted: () => accepted };
};

const serve = async (streams: ByteStreams) => {
  const { catalog } = await host();
  const errors: Error[] = [];
  const reported = Promise.withResolvers<Error>();
  const onError = (error: Error) => {
    errors.push(error);
    reported.resolve(error);
  };
  const front: Front = { identity, catalog, dispatcher: fixtureDispatcher().dispatcher, onError };
  const fiber = Effect.runFork(serveConnection(front, streams));
  running.push(fiber);
  return { errors, reported: reported.promise, fiber };
};

describe("the end of a connection", () => {
  test("ends on interruption while the output sink takes no more bytes after the initialize response", async () => {
    const sink = blockedSink();
    const { errors, fiber } = await serve({ readable: input(opening).readable, writable: sink.writable });
    await within(sink.blocked);
    await within(Effect.runPromise(Fiber.interrupt(fiber)));
    sink.release();
    await within(sink.aborted);
    expect(errors).toEqual([]);
  });

  test("at the end of input waits until the sink takes every response, then closes the sink", async () => {
    const sink = blockedSink();
    const source = input(opening);
    const { errors, fiber } = await serve({ readable: source.readable, writable: sink.writable });
    await within(sink.blocked);
    source.end();
    sink.release();
    await within(Effect.runPromise(Fiber.await(fiber)));
    expect({ accepted: sink.accepted(), closed: await within(sink.closed), errors }).toEqual({ accepted: 3, closed: true, errors: [] });
  });

  type Source = ReturnType<typeof input>;
  type Finish = (source: Source, fiber: Fiber.Fiber<void>) => Effect.Effect<unknown>;
  const ended: Finish = (source, fiber) => Effect.andThen(Effect.sync(source.end), Fiber.await(fiber));
  const interrupted: Finish = (_, fiber) => Fiber.interrupt(fiber);
  test.each([
    ["a normal end", ended],
    ["an interruption", interrupted],
  ] satisfies [string, Finish][])("leaves the writable unlocked after %s", async (_, finish) => {
    const written = Promise.withResolvers<void>();
    const writable = new WritableStream<Uint8Array>({ write: () => written.resolve() });
    const source = input(opening.slice(0, 1));
    const { fiber } = await serve({ readable: source.readable, writable });
    await within(written.promise);
    await within(Effect.runPromise(finish(source, fiber)));
    expect(writable.locked).toBe(false);
  });

  test("reports a failing sink once and ends the connection while the input stays open", async () => {
    const writable = new WritableStream<Uint8Array>({ write: () => Promise.reject(new Error("The sink failed.")) });
    const { errors, fiber } = await serve({ readable: input(opening).readable, writable });
    await within(Effect.runPromise(Fiber.await(fiber)));
    expect(errors.map((error) => error.message)).toEqual(["The sink failed."]);
    expect(writable.locked).toBe(false);
  });

  test("ends the connection after a failed write when the error callback throws", async () => {
    const writable = new WritableStream<Uint8Array>({ write: () => Promise.reject(new Error("The sink failed.")) });
    const { catalog } = await host();
    const onError = () => {
      throw new Error("The callback failed.");
    };
    const fiber = Effect.runFork(serveConnection({ identity, catalog, dispatcher: fixtureDispatcher().dispatcher, onError }, { readable: input(opening).readable, writable }));
    running.push(fiber);
    expect(await within(Effect.runPromise(Fiber.await(fiber)))).toMatchObject({ _tag: "Success" });
    expect(writable.locked).toBe(false);
  });

  test("reports a frame longer than the limit once and ends the connection while the input stays open", async () => {
    const { errors, fiber } = await serve({ readable: input([new Uint8Array(maxLineBytes + 1).fill(0x20)]).readable, writable: new WritableStream() });
    await within(Effect.runPromise(Fiber.await(fiber)));
    expect(errors.map((error) => error.message)).toEqual([`A frame is longer than ${maxLineBytes} bytes.`]);
  });
});

const gatedHost = async (names: readonly string[] = ["first", "second", "never"]) => {
  const tools = names.map((name) => readTool(name));
  const catalog = await Effect.runPromise(makeCatalog({ tools, resources: [] }));
  const signals = () => new Map(names.map((name) => [name, Promise.withResolvers<void>()]));
  const gates = signals();
  const started = signals();
  const interrupted = signals();
  const events: string[] = [];
  const errors: string[] = [];
  const dispatcher: Dispatcher = {
    dispatch: (call) =>
      Effect.sync(() => {
        events.push(`dispatched ${call.tool}`);
        started.get(call.tool)?.resolve();
      }).pipe(
        Effect.andThen(Effect.promise(() => gates.get(call.tool)?.promise ?? Promise.resolve())),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            events.push(`interrupted ${call.tool}`);
            interrupted.get(call.tool)?.resolve();
          }),
        ),
        Effect.as({ tool: call.tool }),
      ),
  };
  const reported = Promise.withResolvers<void>();
  const onError = (error: Error) => {
    errors.push(error.message);
    reported.resolve();
  };
  const of = (promises: Map<string, PromiseWithResolvers<void>>, tool: string) => promises.get(tool)?.promise ?? Promise.reject(new Error(`No tool ${tool}.`));
  return {
    front: { identity, catalog, dispatcher, onError } satisfies Front,
    catalog,
    started: (tool: string) => of(started, tool),
    interrupted: (tool: string) => of(interrupted, tool),
    release: (tool: string) => gates.get(tool)?.resolve(),
    dispatched: () => events.filter((event) => event.startsWith("dispatched ")).map((event) => event.slice("dispatched ".length)),
    events: () => [...events],
    errors: () => [...errors],
    reported: reported.promise,
  };
};

const toolOf = (message: Message) => {
  const result = message.result;
  return typeof result === "object" && result !== null && "structuredContent" in result ? result.structuredContent : undefined;
};

const recordingSink = (heldWrite?: number) => {
  const decoder = new TextDecoder();
  const closed = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  const waiting: { readonly tool: string; readonly resolve: () => void }[] = [];
  const messages: Message[] = [];
  let pending = "";
  let writes = 0;
  const writable = new WritableStream<Uint8Array>({
    write: async (chunk) => {
      writes += 1;
      if (writes === heldWrite) {
        blocked.resolve();
        await held.promise;
      }
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines.filter((entry) => entry !== "")) {
        const message: Message = JSON.parse(line);
        messages.push(message);
        for (const waiter of waiting) if (Bun.deepEquals(toolOf(message), { tool: waiter.tool })) waiter.resolve();
      }
    },
    close: () => closed.resolve(),
  });
  const answered = (tool: string) => new Promise<void>((resolve) => waiting.push({ tool, resolve }));
  return {
    writable,
    closed: closed.promise,
    blocked: blocked.promise,
    release: held.resolve,
    answered,
    answers: (id: number) => messages.filter((message) => message.id === id).map((message) => toolOf(message) ?? message.error),
  };
};

const call = (id: number, name: string) => frame({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });

const cancel = (requestId: number) => frame({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "The test cancels it." } });

describe("the open requests of a connection", () => {
  const served = async (chunks: readonly Uint8Array[], options: { readonly heldWrite?: number; readonly names?: readonly string[] } = {}) => {
    const host = await gatedHost(options.names);
    const sink = recordingSink(options.heldWrite);
    const source = input([...opening.slice(0, 2), ...chunks]);
    const fiber = Effect.runFork(serveConnection(host.front, { readable: source.readable, writable: sink.writable }));
    running.push(fiber);
    return { ...host, sink, source, ended: () => Effect.runPromise(Fiber.await(fiber)) };
  };

  test("hold the output open until the response of a call that was open at the end of input", async () => {
    const { started, release, sink, source } = await served([call(2, "first")]);
    source.end();
    await within(started("first"));
    release("first");
    await within(sink.closed);
    expect(sink.answers(2)).toEqual([{ tool: "first" }]);
  });

  type Order = (steps: { readonly answer: () => Promise<void>; readonly end: () => void }) => Promise<void>;
  test.each([
    [
      "before",
      async ({ answer, end }) => {
        await answer();
        end();
      },
    ],
    [
      "after",
      async ({ answer, end }) => {
        end();
        await answer();
      },
    ],
  ] satisfies [string, Order][])("drop a second call with a live id without a response, report it once and answer the first, its result arriving %s the end of input", async (_, order) => {
    const { started, release, dispatched, errors, reported, sink, source } = await served([call(2, "first"), call(2, "second")]);
    await within(Promise.all([started("first"), reported]));
    await order({
      answer: async () => {
        release("first");
        await within(sink.answered("first"));
      },
      end: source.end,
    });
    await within(sink.closed);
    expect({ answers: sink.answers(2), dispatched: dispatched(), errors: errors() }).toEqual({
      answers: [{ tool: "first" }],
      dispatched: ["first"],
      errors: ["Dropped a tools/call request with the live id 2."],
    });
  });

  test("accept an id again once its response went out", async () => {
    const { started, release, sink, source } = await served([call(2, "first")]);
    await within(started("first"));
    release("first");
    await within(sink.answered("first"));
    source.push(call(2, "second"));
    await within(started("second"));
    source.end();
    release("second");
    await within(sink.closed);
    expect(sink.answers(2)).toEqual([{ tool: "first" }, { tool: "second" }]);
  });

  const duplicate = "Dropped a tools/call request with the live id 2.";
  const burst = Array.from({ length: errorBurst }, () => duplicate);

  test("report 10 errors of a connection and, at its end, how many more it left out", async () => {
    const more = 11_990;
    const { started, release, errors, sink, source, ended } = await served([call(2, "first"), ...Array.from({ length: errorBurst + more }, () => call(2, "second")), call(3, "second")]);
    await within(started("second"), 5000);
    source.end();
    release("first");
    release("second");
    await within(ended());
    expect({ answers: sink.answers(2), errors: errors() }).toEqual({ answers: [{ tool: "first" }], errors: [...burst, `Left out ${more} more errors of this connection.`] });
  });

  test("leave out a line that is no JSON-RPC message past the 10 errors like any other error", async () => {
    const { errors, source, ended } = await served(Array.from({ length: errorBurst + 5 }, () => encoder.encode("no message\n")));
    source.end();
    await within(ended());
    expect({ reported: errors().length, last: errors().at(-1) }).toEqual({ reported: errorBurst + 1, last: "Left out 5 more errors of this connection." });
  });

  test("report, 5 s after the first error and with no further one, how many errors it left out, and report errors again from then on", async () => {
    jest.useFakeTimers();
    try {
      const { started, release, errors, source, ended } = await served([call(2, "first"), ...Array.from({ length: errorBurst + 2 }, () => call(2, "second")), call(3, "second")]);
      await started("second");
      jest.advanceTimersByTime(errorWindow - 1);
      const before = errors();
      jest.advanceTimersByTime(1);
      const atItsEnd = errors();
      source.push(call(2, "second"));
      source.end();
      release("first");
      release("second");
      await ended();
      const leftOut = "Left out 2 more errors of this connection.";
      expect({ before, atItsEnd, after: errors() }).toEqual({ before: burst, atItsEnd: [...burst, leftOut], after: [...burst, leftOut, duplicate] });
    } finally {
      jest.useRealTimers();
    }
  });

  test("leave no timer behind at the end of a connection that reported an error", async () => {
    jest.useFakeTimers();
    try {
      const { errors, source, ended } = await served([encoder.encode("no message\n")]);
      source.end();
      await ended();
      expect({ errors: errors().length, timers: jest.getTimerCount() }).toEqual({ errors: 1, timers: 0 });
    } finally {
      jest.useRealTimers();
    }
  });

  const dropped = (method: string, id: string | number) => `Dropped a ${method} request with the live id ${JSON.stringify(id)}.`;
  const longId = "i".repeat(2 * errorLength);
  const straddling = `${dropped("tools/call", "").indexOf('"') % 2 === 0 ? "" : "i"}${"\u{1f600}".repeat(errorLength)}`;
  const filled = (room: number) => "m".repeat(errorLength - "Dropped a ".length - room);

  test.each([
    ["at 1,024 UTF-16 code units", "tools/call", longId, dropped("tools/call", longId), errorLength],
    ["one code unit earlier where the 1,024th is the first half of a character", "tools/call", straddling, dropped("tools/call", straddling), errorLength - 1],
    ["before the escape of a control character that has 2 code units of room", `${filled(2)}\u0085`, 2, dropped(`${filled(2)}\\u0085`, 2), errorLength - 2],
    ["before the escape of half a surrogate pair that has 1 code unit of room", `${filled(1)}\ud800`, 2, dropped(`${filled(1)}\\ud800`, 2), errorLength - 1],
  ])("cut the text of an error %s and report its length", async (_, method, id, text, end) => {
    const request = (method: string, name: string) => frame({ jsonrpc: "2.0", id, method, params: { name, arguments: {} } });
    const { started, release, errors, source, ended } = await served([request("tools/call", "first"), request(method, "second"), call(3, "second")]);
    await within(started("second"));
    source.end();
    release("first");
    release("second");
    await within(ended());
    expect(errors()).toEqual([`${text.slice(0, end)} (cut from ${text.length} UTF-16 code units)`]);
  });

  test("report an error whose text holds a line break, a line separator and half of a surrogate pair as one line", async () => {
    const forged = frame({ jsonrpc: "2.0", id: 2, method: "tools/call\n2026-11-27T00:00:00.000Z Started.\u2028\udc00", params: { name: "second", arguments: {} } });
    const { started, release, errors, source, ended } = await served([call(2, "first"), forged, call(3, "second")]);
    await within(started("second"));
    source.end();
    release("first");
    release("second");
    await within(ended());
    expect(errors()).toEqual(["Dropped a tools/call\\n2026-11-27T00:00:00.000Z Started.\\u2028\\udc00 request with the live id 2."]);
  });

  test("change nothing for a cancellation that arrives after the response of its call", async () => {
    const { started, release, sink, source } = await served([call(2, "first"), call(3, "second")]);
    await within(Promise.all([started("first"), started("second")]));
    release("first");
    await within(sink.answered("first"));
    source.push(cancel(2));
    source.end();
    release("second");
    await within(sink.closed);
    expect({ second: sink.answers(2), third: sink.answers(3) }).toEqual({ second: [{ tool: "first" }], third: [{ tool: "second" }] });
  });

  test("do not wait for a call that the client cancelled", async () => {
    const { started, sink, source } = await served([call(2, "never")]);
    await within(started("never"));
    source.push(cancel(2));
    source.end();
    await within(sink.closed);
    expect(sink.answers(2)).toEqual([]);
  });

  test("dispatch a new call and deliver a cancellation to a running call while a response waits for the client", async () => {
    const { started, interrupted, release, sink, source } = await served([call(2, "never"), call(3, "first")], { heldWrite: 2 });
    await within(Promise.all([started("never"), started("first")]));
    release("first");
    await within(sink.blocked);
    source.push(call(4, "second"));
    source.push(cancel(2));
    await within(Promise.all([started("second"), interrupted("never")]));
    sink.release();
    release("second");
    source.end();
    await within(sink.closed);
    expect({ cancelled: sink.answers(2), first: sink.answers(3), second: sink.answers(4) }).toEqual({ cancelled: [], first: [{ tool: "first" }], second: [{ tool: "second" }] });
  });

  test(`dispatch no call past ${maxOpenRequests} open ones, and hold the messages behind it, until the response of one of them is written`, async () => {
    const names = Array.from({ length: maxOpenRequests + 1 }, (_, index) => `open-${index}`);
    const { started, interrupted, release, events, sink, source } = await served(
      names.slice(0, maxOpenRequests).map((name, index) => call(10 + index, name)),
      { names, heldWrite: 2 },
    );
    await within(Promise.all(names.slice(0, maxOpenRequests).map(started)));
    const extra = names[maxOpenRequests] ?? "";
    const behind = () => events().filter((event) => event === `dispatched ${extra}` || event === "interrupted open-0");
    source.push(call(10 + maxOpenRequests, extra));
    source.push(cancel(10));
    await Bun.sleep(100);
    const open = behind();
    release("open-1");
    await within(sink.blocked);
    await Bun.sleep(100);
    const unwritten = behind();
    sink.release();
    await within(Promise.all([sink.answered("open-1"), started(extra), interrupted("open-0")]));
    expect({ open, unwritten, written: behind().sort() }).toEqual({ open: [], unwritten: [], written: [`dispatched ${extra}`, "interrupted open-0"] });
  });

  test("keep a call open whose id the client reused after a cancellation while the response of the first call waited for the client", async () => {
    const { started, release, sink, source } = await served([call(2, "first")], { heldWrite: 2 });
    await within(started("first"));
    release("first");
    await within(sink.blocked);
    source.push(cancel(2));
    source.push(call(2, "second"));
    await within(started("second"));
    sink.release();
    await within(sink.answered("first"));
    source.end();
    release("second");
    await within(sink.closed);
    expect(sink.answers(2)).toEqual([{ tool: "first" }, { tool: "second" }]);
  });
});

describe("the live listen of a client in the 2026-07-28 era", () => {
  const listening = async (names?: readonly string[]) => {
    const host = await gatedHost(names);
    const { server, client: wire } = wirePair();
    running.push(Effect.runFork(serveConnection(host.front, server)));
    const client = new JulyClient(clientInfo, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(wire);
    closers.push(() => client.close());
    const changed = Promise.withResolvers<void>();
    client.setNotificationHandler("notifications/tools/list_changed", () => changed.resolve());
    const subscription = await client.listen({ toolsListChanged: true });
    const listen = wire.sent.find((message) => message.method === "subscriptions/listen");
    return { ...host, wire, client, subscription, listen, changed: changed.promise };
  };

  const state = (promise: Promise<unknown>) => Promise.race([promise.then(() => "settled"), Promise.resolve("pending")]);

  test("drops a request that reuses its id, keeps the subscription open and still delivers a list change", async () => {
    const { wire, client, subscription, listen, catalog, changed, errors } = await listening();
    await client.listTools();
    const listing = wire.sent.findLast((message) => message.method === "tools/list");
    await wire.send({ ...listing, id: listen?.id });
    await client.listTools();
    await Effect.runPromise(catalog.add(readTool("added")));
    await within(changed);
    expect({ closed: await state(subscription.closed), errors: errors() }).toEqual({
      closed: "pending",
      errors: [`Dropped a tools/list request with the live id ${JSON.stringify(listen?.id)}.`],
    });
  });

  test("drops a listen that reuses the id of an open call and answers the call", async () => {
    const { wire, client, listen, started, release, errors } = await listening();
    const answer = client.callTool({ name: "never", arguments: {} });
    await within(started("never"));
    const pending = wire.sent.findLast((message) => message.method === "tools/call");
    await wire.send({ ...listen, id: pending?.id });
    await client.listTools();
    release("never");
    expect({
      answer: (await within(answer)).structuredContent,
      acknowledged: wire.received.filter((message) => message.method === "notifications/subscriptions/acknowledged").length,
      errors: errors(),
    }).toEqual({ answer: { tool: "never" }, acknowledged: 1, errors: [`Dropped a subscriptions/listen request with the live id ${JSON.stringify(pending?.id)}.`] });
  });
});
