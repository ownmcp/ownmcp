import { afterEach, describe, expect, test } from "bun:test";
import { Client as JulyClient } from "@modelcontextprotocol/client";
import { Client as SessionClient } from "@modelcontextprotocol/sdk/client/index.js";
import { errorMeta, type ToolResultError } from "@ownmcp/contracts/errors";
import { type Catalog, makeCatalog } from "@ownmcp/core/catalog";
import type { Dispatcher, ToolCall } from "@ownmcp/core/dispatcher";
import { type JsonObject, type Meta, requiresUserInteraction, type ToolDefinition } from "@ownmcp/core/tool";
import { Effect, Fiber, Schema, SchemaGetter } from "effect";
import { maxLineBytes } from "./lines.ts";
import { type ByteStreams, type Front, serveConnection } from "./server.ts";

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

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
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
  return { readable, end: () => opened?.close() };
};

const blockedSink = () => {
  let accepted = 0;
  const blocked = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const writable = new WritableStream<Uint8Array>({
    write: () => {
      accepted += 1;
      if (accepted === 1) return;
      blocked.resolve();
      return held.promise;
    },
    abort: () => aborted.resolve(),
  });
  return { writable, blocked: blocked.promise, release: held.resolve, aborted: aborted.promise };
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

  test("ends at the end of input while the output sink takes no more bytes after the initialize response", async () => {
    const sink = blockedSink();
    const source = input(opening);
    const { errors, fiber } = await serve({ readable: source.readable, writable: sink.writable });
    await within(sink.blocked);
    source.end();
    await within(Effect.runPromise(Fiber.await(fiber)));
    sink.release();
    await within(sink.aborted);
    expect(errors).toEqual([]);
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
