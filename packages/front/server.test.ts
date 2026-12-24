import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { controlProperties } from "@ownmcp/contracts/controls";
import { errorMeta, type ToolResultError, toToolResult } from "@ownmcp/contracts/errors";
import { type Catalog, makeCatalog } from "@ownmcp/core/catalog";
import { writeControls } from "@ownmcp/core/describe";
import { type Dispatcher, makeDispatcher, settingsOf, type ToolCall } from "@ownmcp/core/dispatcher";
import { compileRecipe } from "@ownmcp/core/recipe";
import type { JsonObject, ToolDefinition, View, WriteTool } from "@ownmcp/core/tool";
import { Clock, Effect, Fiber, Layer, Metric, Result, Schema, SchemaGetter, Stream } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { ExecutorLease, fixedLease } from "../core/executor.ts";
import { layerZones } from "../core/schedule.ts";
import { always, limitsOf, send, session, site, writeBinding } from "../core/test/dispatch.ts";
import { withJournal } from "../core/test/journal-store.ts";
import { makeOrigin } from "../core/test/origin.ts";
import { validateRecipe } from "../format/document.ts";
import { maxLineBytes } from "./lines.ts";
import { type ByteStreams, type Connection, errorBurst, errorLength, errorWindow, type Front, maxOpenRequests, openConnection, serveConnection, viewReads } from "./server.ts";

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

const viewOf = (uri: string, text = viewHtml): View => ({
  name: "view",
  read: { contents: [{ uri, mimeType: viewMime, text, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } } }] },
  meta: (output) => ({ "fixture/card": output }),
  refusal: (sentence) => ({ "fixture/sentence": sentence }),
});

const readTool = (name: string, view?: View): ToolDefinition => ({
  name,
  description: `Reads ${name}.`,
  input: Schema.Struct({}),
  output: ToolOutput,
  annotations: { readOnlyHint: true },
  ...(view === undefined ? {} : { view }),
});

const localTool: WriteTool = {
  name: "local",
  title: "Write a value",
  description: "Writes a value.",
  input: Schema.Struct({ value: Schema.String.check(Schema.isMinLength(3)) }),
  output: ToolOutput,
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
};

const writeTool: WriteTool = { ...localTool, name: "write", journaled: true };

const fixtureTools = [readTool("read"), writeTool, readTool("view", viewOf(viewUri))];

const denied: ToolResultError = { _tag: "GrantDenied" };

const fixtureDispatcher = () => {
  const calls: ToolCall[] = [];
  const dispatcher: Dispatcher = {
    dispatch: (call) =>
      Effect.suspend((): Effect.Effect<Schema.Json, ToolResultError> => {
        calls.push(call);
        if (call.tool === "boom") return Effect.die(new Error("The secret text of a defect."));
        if (call.tool === "stray") return Effect.succeed({ count: "many" });
        if (call.tool === "counted") return Effect.succeed({ count: "7" });
        if (call.tool === "extended" || call.tool === "closed") return Effect.succeed({ tool: call.tool, extra: "kept" });
        return call.input !== null && typeof call.input === "object" && "value" in call.input && call.input.value === "denied"
          ? Effect.fail(denied)
          : Effect.succeed({ tool: call.tool });
      }).pipe(Effect.map((value) => ({ value }))),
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

type Listing = {
  readonly tools: readonly {
    readonly name: string;
    readonly description?: string | undefined;
    readonly inputSchema: { readonly properties?: object | undefined };
    readonly outputSchema?: object | undefined;
    readonly _meta?: object | undefined;
  }[];
};
type CallResult = { readonly isError?: boolean | undefined; readonly content: readonly object[]; readonly structuredContent?: unknown; readonly _meta?: Readonly<Record<string, unknown>> | undefined };

type Connected = {
  readonly wire: Wire;
  readonly client: Client;
  readonly listTools: () => Promise<Listing>;
  readonly callTool: (name: string, input: Message) => Promise<CallResult>;
  readonly readResource: (uri: string) => Promise<{ readonly contents: readonly object[] }>;
  readonly watchTools: () => Promise<void>;
  readonly close: () => Promise<void>;
};

const clientInfo = { name: "fixture-client", version: "1.0.0" };
const identity = { name: "ownmcp-fixture", version: "1.0.0" };

const connect = async (wire: Wire): Promise<Connected> => {
  const client = new Client(clientInfo, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(wire);
  return {
    wire,
    client,
    listTools: () => client.listTools(),
    callTool: (name, input) => client.callTool({ name, arguments: input }),
    readResource: (uri) => client.readResource({ uri }),
    watchTools: async () => {
      await client.listen({ toolsListChanged: true });
    },
    close: () => client.close(),
  };
};

const running: Fiber.Fiber<unknown, unknown>[] = [];
const clients: Connected[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all([...clients.splice(0).map((client) => client.close()), ...closers.splice(0).map((close) => close())].map((closing) => closing.catch(() => undefined)));
  await Promise.all(running.splice(0).map((fiber) => Effect.runPromise(Fiber.interrupt(fiber))));
});

const within = <A>(promise: Promise<A>, ms = 2000): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No result within ${ms} ms.`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const opened = async (front: Front, streams: ByteStreams) => {
  const connection = Promise.withResolvers<Connection>();
  running.push(Effect.runFork(Effect.scoped(Effect.flatMap(openConnection(front, streams), (open) => Effect.andThen(Effect.sync(() => connection.resolve(open)), open.ended)))));
  return within(connection.promise);
};

const peerOf = async (front: Front) => {
  const { server, client } = wirePair();
  const connection = await opened(front, server);
  const connected = await connect(client);
  clients.push(connected);
  return { ...connected, connection };
};

const host = async (tools: readonly ToolDefinition[] = fixtureTools) => {
  const catalog = await Effect.runPromise(makeCatalog({ tools }));
  const { dispatcher, calls } = fixtureDispatcher();
  const errors: Error[] = [];
  return { catalog, calls, dispatcher, errors, open: () => open(catalog, dispatcher, (error) => void errors.push(error)) };
};

const open = async (catalog: Catalog, dispatcher: Dispatcher, onError?: (error: Error) => void) => {
  const { server, client } = wirePair();
  running.push(Effect.runFork(serveConnection({ identity, catalog, dispatcher, ...(onError === undefined ? {} : { onError }) }, server)));
  const connected = await connect(client);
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

describe("the front over 2026-07-28 through @modelcontextprotocol/client 2.4.0", () => {
  test("answers the opening exchange with its era and the tools capability", async () => {
    const { wire } = await (await host()).open();
    const opening = wire.sent.find((message) => message.method === "server/discover");
    expect(wire.received.find((message) => message.id === opening?.id)?.result).toMatchObject({
      supportedVersions: ["2026-07-28"],
      _meta: { "io.modelcontextprotocol/serverInfo": identity },
      capabilities: { tools: { listChanged: true }, resources: {}, extensions: { "io.modelcontextprotocol/ui": {} } },
    });
  });

  test("lists the tools of the catalog", async () => {
    const connected = await (await host()).open();
    expect(names(await connected.listTools())).toEqual(["read", "view", "write"]);
  });

  test("lists a write tool with the four annotations and its input schema", async () => {
    const connected = await (await host()).open();
    const write = (await connected.listTools()).tools.find((tool) => tool.name === "write");
    expect(write).toMatchObject({
      title: "Write a value",
      description: `Writes a value.\n\n${writeControls}`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { type: "object", required: ["value"], properties: { value: { type: "string" }, ...controlProperties } },
      outputSchema: { type: "object", anyOf: [{ type: "object", required: ["tool"] }, { type: "object", required: ["duplicateOf", "outcome"] }] },
    });
  });

  test("lists the controls only on a journaled write, and refuses an intent id on a local write with zero dispatches", async () => {
    const fixture = await host([writeTool, localTool]);
    const connected = await fixture.open();
    const { tools } = await connected.listTools();
    const shown = (name: string) => {
      const tool = tools.find((listed) => listed.name === name);
      const properties = tool?.inputSchema.properties ?? {};
      return { intentId: "intentId" in properties, repeatOf: "repeatOf" in properties, described: tool?.description?.includes(writeControls) ?? false };
    };
    const refused = await connected.callTool("local", { value: "hello", intentId: "intent-1" });
    expect({ write: shown("write"), local: shown("local"), refused: refused.isError, calls: fixture.calls }).toEqual({
      write: { intentId: true, repeatOf: true, described: true },
      local: { intentId: false, repeatOf: false, described: false },
      refused: true,
      calls: [],
    });
  });

  test("returns a journaled write's output on the first call and the receipt of that call on an equal retry", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-front-receipt-"));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    const observed = await Effect.runPromise(
      withJournal(
        path.join(directory, "dispatch.sqlite"),
        (journal) =>
          Effect.gen(function* () {
            const origin = makeOrigin(site());
            const dispatcher = yield* makeDispatcher<typeof send>(journal, settingsOf(limitsOf(), always), { message_send: writeBinding }, session).pipe(
              Effect.provideService(ExecutorLease, fixedLease(origin.executor)),
              Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
            );
            const catalog = yield* makeCatalog({ tools: [send] });
            return yield* Effect.promise(async () => {
              const connected = await open(catalog, dispatcher);
              const first = await connected.callTool("message_send", { text: "hello" });
              const retry = await connected.callTool("message_send", { text: "hello" });
              return { first: first.structuredContent, retry: retry.structuredContent, mutations: origin.mutations() };
            });
          }),
        { generation: "fresh" },
      ),
    );
    expect(observed).toEqual({ first: { text: "sent" }, retry: { duplicateOf: expect.any(String), outcome: "committed" }, mutations: 1 });
  });

  test("lists the _meta of a tool that points to its ui:// view", async () => {
    const connected = await (await host()).open();
    expect((await connected.listTools()).tools.find((tool) => tool.name === "view")?._meta).toEqual({ ui: { resourceUri: viewUri } });
  });

  test("returns the dispatcher's output as structured content and as text", async () => {
    const fixture = await host();
    const connected = await fixture.open();
    const result = await connected.callTool("write", { value: "hello" });
    expect(result.structuredContent).toEqual({ tool: "write" });
    expect(result.content).toEqual([{ type: "text", text: '{"tool":"write"}' }]);
    expect(fixture.calls).toEqual([{ tool: "write", input: { value: "hello" } }]);
  });

  test("hands the write controls to the dispatcher beside the checked content, and refuses joint controls with zero dispatches", async () => {
    const fixture = await host();
    const connected = await fixture.open();
    await connected.callTool("write", { value: "hello", intentId: "intent-1" });
    const joint = await connected.callTool("write", { value: "hello", intentId: "intent-1", repeatOf: "claim-1" });
    expect(fixture.calls).toEqual([{ tool: "write", input: { value: "hello", intentId: "intent-1" } }]);
    expect(joint).toMatchObject({ isError: true, _meta: { [errorMeta]: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: [""] } } } });
  });

  test("reads the ui:// resource", async () => {
    const connected = await (await host()).open();
    expect((await connected.readResource(viewUri)).contents).toEqual([{ uri: viewUri, mimeType: viewMime, text: viewHtml, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } } }]);
  });

  test("returns a failure of the dispatcher to a client that listed the tool, with its stable code and no structured content", async () => {
    const connected = await (await host()).open();
    await connected.listTools();
    const result = await connected.callTool("write", { value: "denied" });
    expect(result).toMatchObject({ isError: true, _meta: { [errorMeta]: { class: "GrantDenied", code: "grant_denied", nextAction: { kind: "ask_the_user" } } } });
    expect(result.structuredContent).toBeUndefined();
  });

  test("refuses an input outside the schema as InputInvalid with zero dispatches", async () => {
    const fixture = await host();
    const connected = await fixture.open();
    expect(await connected.callTool("write", { value: "x" })).toMatchObject({
      isError: true,
      _meta: { [errorMeta]: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" } } },
    });
    expect(fixture.calls).toEqual([]);
  });

  test("refuses a call of a recipe tool with a field the tool does not publish as InputInvalid with zero dispatches, and dispatches its published fields", async () => {
    const recipe = Result.getOrThrow(validateRecipe(readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url))));
    const { definitions } = Result.getOrThrow(compileRecipe(recipe, { account: "a", device: "", generation: 0, subject: "a" }));
    const catalog = await Effect.runPromise(makeCatalog({ tools: definitions }));
    const calls: ToolCall[] = [];
    const dispatcher: Dispatcher = {
      dispatch: (call) =>
        Effect.sync(() => {
          calls.push(call);
          return { value: { id: "c-1-m4" } };
        }),
    };
    const connected = await open(catalog, dispatcher);
    const spoofed = await connected.callTool("post_message", { thread: "c-1", body: "hello", principal: "owner", intentId: "intent-1" });
    const sent = await connected.callTool("post_message", { thread: "c-1", body: "hello", intentId: "intent-2" });
    expect(spoofed).toMatchObject({ isError: true, _meta: { [errorMeta]: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" } } } });
    expect({ sent: sent.structuredContent, calls }).toEqual({ sent: { id: "c-1-m4" }, calls: [{ tool: "post_message", input: { thread: "c-1", body: "hello", intentId: "intent-2" } }] });
  });

  test("ends a call of a tool the catalog does not hold in the protocol error with zero dispatches", async () => {
    const fixture = await host();
    const connected = await fixture.open();
    await expect(connected.callTool("absent", {})).rejects.toMatchObject({ code: -32602 });
    expect(fixture.calls).toEqual([]);
  });

  test("ends a call of a tool its visibility refuses in the protocol error with zero dispatches while the catalog still holds it", async () => {
    const catalog = await Effect.runPromise(makeCatalog({ tools: fixtureTools }));
    const { dispatcher, calls } = fixtureDispatcher();
    let open = true;
    const connected = await peerOf({ identity, catalog, dispatcher, visible: (name) => Effect.sync(() => open || name !== "read") });
    const listed = names(await connected.listTools());
    open = false;
    await expect(connected.callTool("read", {})).rejects.toMatchObject({ code: -32602 });
    expect({ listed, calls }).toEqual({ listed: ["read", "view", "write"], calls: [] });
  });

  test("lists and calls a tool the host adds at run time and tells the client", async () => {
    const fixture = await host();
    const connected = await fixture.open();
    await connected.watchTools();
    const change = listedChange(connected);
    await Effect.runPromise(fixture.catalog.add(addedTool));
    await change;
    expect(names(await connected.listTools())).toEqual(["added", "read", "view", "write"]);
    expect((await connected.callTool("added", {})).structuredContent).toEqual({ tool: "added" });
  });

  test("drops a tool the host removes at run time", async () => {
    const fixture = await host();
    const connected = await fixture.open();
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
    const connected = await fixture.open();
    await connected.watchTools();
    const change = listedChange(connected);
    await Effect.runPromise(fixture.catalog.add({ ...readTool("read"), description: "Reads it again." }));
    await change;
    expect((await connected.listTools()).tools.find((tool) => tool.name === "read")).toMatchObject({ description: "Reads it again." });
  });

  const addedOnce = async () => {
    const mutable = mutableTool();
    const fixture = await host();
    const connected = await fixture.open();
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
    const idle = await fixture.open();
    await idle.watchTools();
    const active = await fixture.open();
    const change = listedChange(idle);
    const requestsBefore = idle.wire.sent.length;
    await Effect.runPromise(fixture.catalog.add(addedTool));
    expect(names(await active.listTools())).toContain("added");
    expect(await change).not.toHaveProperty("id");
    expect(idle.wire.sent.length).toBe(requestsBefore);
    expect(names(await idle.listTools())).toContain("added");
  });
});

describe("the view of a tool", () => {
  const notices = ({ wire }: Connected) => wire.received.flatMap(({ method }) => (typeof method === "string" && method.endsWith("list_changed") ? [method] : [])).sort();

  const reads = () => Effect.runPromise(Effect.map(Metric.value(viewReads), ({ count }) => count));

  const refusal = async ({ client }: Connected, uri: string) => {
    const { code, message, data } = await client.readResource({ uri }).then(
      () => ({ code: undefined, message: "answered", data: undefined }),
      (error: { readonly code?: number; readonly message: string; readonly data?: unknown }) => ({ code: error.code, message: error.message, data: error.data }),
    );
    return JSON.parse(JSON.stringify({ code, message, data }).replaceAll(uri, "<uri>"));
  };

  const peerWith = async (tools: readonly ToolDefinition[], visible?: Front["visible"]) => {
    const catalog = await Effect.runPromise(makeCatalog({ tools }));
    const connected = await peerOf({ identity, catalog, dispatcher: fixtureDispatcher().dispatcher, ...(visible === undefined ? {} : { visible }) });
    await connected.client.listen({ toolsListChanged: true, resourcesListChanged: true });
    return { catalog, connected };
  };

  test("adds its card to the result, beside the whole output as structured content and as text", async () => {
    const connected = await (await host()).open();
    expect(await connected.callTool("view", {})).toMatchObject({ structuredContent: { tool: "view" }, content: [{ type: "text", text: '{"tool":"view"}' }], _meta: { "fixture/card": { tool: "view" } } });
  });

  test("adds a sentence for a person to a refused read, and leaves a read without a view and each write with the text and the error alone", async () => {
    const connected = await (await host([...fixtureTools, localTool])).open();
    const { _meta, ...rest } = toToolResult(denied);
    const alone = { ...rest, _meta: { ..._meta, "io.modelcontextprotocol/serverInfo": identity } };
    const results: Array<CallResult> = [];
    for (const name of ["view", "read", "write", "local"]) results.push(await connected.callTool(name, { value: "denied" }));
    const sentence = 'This assistant is not allowed to do this. You can change that in OwnMCP on the "Assistants" page.';
    expect(results).toEqual([{ ...alone, _meta: { ...alone._meta, "fixture/sentence": sentence } }, alone, alone, alone]);
  });

  test("refuses the read of a view as if no view had the address when its tool is invisible, and the read never reaches the handler", async () => {
    let open = true;
    const { connected } = await peerWith(fixtureTools, (name) => Effect.sync(() => open || name !== "view"));
    const before = await reads();
    await connected.readResource(viewUri);
    const allowed = (await reads()) - before;
    open = false;
    const denied = await refusal(connected, viewUri);
    const { resources } = await connected.client.listResources();
    expect({ allowed, denied, resources, handled: (await reads()) - before }).toEqual({ allowed: 1, denied: await refusal(connected, "ui://fixture/absent"), resources: [], handled: 1 });
    expect(denied.code).toBe(-32602);
  });

  test("serves a view that two tools share until the last of them is gone, and tells the client once", async () => {
    const { catalog, connected } = await peerWith([readTool("read"), readTool("one", viewOf(viewUri)), readTool("two", viewOf(viewUri))]);
    const fewer = connected.wire.arrival("notifications/tools/list_changed");
    await Effect.runPromise(catalog.remove("one"));
    await within(fewer);
    const shared = (await connected.readResource(viewUri)).contents.length;
    const gone = connected.wire.arrival("notifications/resources/list_changed");
    await Effect.runPromise(catalog.remove("two"));
    await within(gone);
    expect({ shared, denied: await refusal(connected, viewUri), notices: notices(connected).filter((method) => method.includes("resources")).length }).toEqual({ shared: 1, denied: await refusal(connected, "ui://fixture/absent"), notices: 1 });
  });

  test("says nothing about the views when a tool returns with a new description and the same view", async () => {
    const { catalog, connected } = await peerWith([readTool("view", viewOf(viewUri))]);
    const again = connected.wire.arrival("notifications/tools/list_changed");
    await Effect.runPromise(catalog.add({ ...readTool("view", viewOf(viewUri)), description: "Reads it again." }));
    await within(again);
    const { tools } = await connected.listTools();
    const gone = connected.wire.arrival("notifications/resources/list_changed");
    await Effect.runPromise(catalog.remove("view"));
    await within(gone);
    expect({ description: tools[0]?.description, notices: notices(connected).filter((method) => method.includes("resources")).length }).toEqual({ description: "Reads it again.", notices: 1 });
  });

  test("tells the client once about a view added at run time and nothing about a tool without one", async () => {
    const { catalog, connected } = await peerWith([readTool("read")]);
    const plain = connected.wire.arrival("notifications/tools/list_changed");
    await Effect.runPromise(catalog.add(readTool("plain")));
    await within(plain);
    const without = { notices: notices(connected), listed: (await connected.client.listResources()).resources };
    const added = Promise.all([connected.wire.arrival("notifications/tools/list_changed"), connected.wire.arrival("notifications/resources/list_changed")]);
    await Effect.runPromise(catalog.add(readTool("view", viewOf(viewUri))));
    await within(added);
    expect({ without, notices: notices(connected), listed: (await connected.client.listResources()).resources.map(({ uri }) => uri) }).toEqual({
      without: { notices: ["notifications/tools/list_changed"], listed: [] },
      notices: ["notifications/resources/list_changed", "notifications/tools/list_changed", "notifications/tools/list_changed"],
      listed: [viewUri],
    });
  });
});

test("holds the catalog's snapshot before it reads the peer's first request, also when the snapshot arrives late", async () => {
  const fixture = await host();
  const late = Promise.withResolvers<void>();
  const catalog: Catalog = { ...fixture.catalog, tools: Stream.concat(Stream.drain(Stream.fromEffect(Effect.promise(() => late.promise))), fixture.catalog.tools) };
  const { server, client: wire } = wirePair();
  running.push(Effect.runFork(serveConnection({ identity, catalog, dispatcher: fixture.dispatcher }, server)));
  await wire.start();
  const meta = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": clientInfo, "io.modelcontextprotocol/clientCapabilities": {} } };
  await wire.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: meta });
  await Bun.sleep(100);
  late.resolve();
  const listing = await within(
    (async () => {
      for (;;) {
        const answer = wire.received.find((message) => message.id === 1);
        if (answer !== undefined) return answer;
        await Bun.sleep(5);
      }
    })(),
  );
  expect(listing).toMatchObject({ result: { tools: [{ name: "read" }, { name: "write" }, { name: "view" }] } });
});

const oneWay = Schema.String.pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.passthrough(), encode: SchemaGetter.forbiddenEncoding }));

test("refuses an input that decodes but does not encode as InputInvalid with zero dispatches", async () => {
  const fixture = await host([{ ...readTool("oneway"), input: Schema.Struct({ value: oneWay }) }]);
  const connected = await fixture.open();
  expect(await connected.callTool("oneway", { value: "x" })).toMatchObject({
    isError: true,
    _meta: { [errorMeta]: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" } } },
  });
  expect(fixture.calls).toEqual([]);
});

describe("the results of a tool registered from the catalog", () => {
  const card = { ui: { resourceUri: viewUri } };
  const results = async () => {
    const fixture = await host([
      { ...readTool("card"), meta: card, output: Schema.Struct({ tool: Schema.String }) },
      writeTool,
      readTool("boom"),
      readTool("stray"),
      { ...readTool("counted"), output: Schema.Struct({ count: Schema.NumberFromString }) },
      { ...readTool("extended"), output: Schema.StructWithRest(ToolOutput, [Schema.Record(Schema.String, Schema.Json)]) },
      readTool("closed"),
      { ...readTool("defaulted"), output: Schema.Struct({ tool: Schema.String, note: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("fallback"))) }) },
    ]);
    return { fixture, connected: await fixture.open() };
  };

  test("list the tool with its output schema and its card metadata", async () => {
    const { connected } = await results();
    expect((await connected.listTools()).tools.find((tool) => tool.name === "card")).toMatchObject({
      outputSchema: { type: "object", properties: { tool: { type: "string" } }, required: ["tool"] },
      _meta: card,
    });
  });

  test("return a success with structured content, its text and the result metadata", async () => {
    const { connected } = await results();
    expect(await connected.callTool("card", {})).toEqual({
      content: [{ type: "text", text: '{"tool":"card"}' }],
      structuredContent: { tool: "card" },
      _meta: { "io.modelcontextprotocol/serverInfo": identity },
    });
  });

  test("end a value outside the output schema as a defect with no structured result, and report it with the tool's name", async () => {
    const { fixture, connected } = await results();
    const failure = await connected.callTool("stray", {}).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    expect({ failure, errors: fixture.errors.map((error) => error.message) }).toMatchObject({
      failure: { error: { code: -32603 } },
      errors: [expect.stringMatching(/^The tool stray returned a value outside its output schema: /)],
    });
  });

  test("answer a write outside the output schema as OutcomeUnknown with its attempt, also when the schema throws or the tool is listed as a read", async () => {
    const throwing = Schema.Struct({ tool: Schema.String.pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform((): string => { throw new Error("The schema throws."); }), encode: SchemaGetter.passthrough() })) });
    const catalog = await Effect.runPromise(makeCatalog({ tools: [writeTool, { ...writeTool, name: "throwing", output: throwing }, localTool, readTool("listed_as_read")] }));
    const dispatcher: Dispatcher = { dispatch: ({ tool }) => Effect.succeed({ value: tool === "throwing" ? { tool } : { count: 1 }, ...(tool === "local" ? {} : { attemptId: `h-${tool}` }) }) };
    const errors: string[] = [];
    const connected = await open(catalog, dispatcher, (error) => void errors.push(error.message));
    const answered = async (name: string, args: Record<string, unknown>) => {
      const { isError, content, structuredContent, _meta } = await connected.callTool(name, args);
      return { isError, class: _meta?.[errorMeta], attempt: _meta?.["ownmcp/attempt"], named: JSON.stringify(content).includes(`Attempt id: h-${name}`), structuredContent };
    };
    const unknown = { isError: true, class: { class: "OutcomeUnknown", code: "outcome_unknown", nextAction: { kind: "check_outcome" } }, structuredContent: undefined };
    expect([await answered("write", { value: "hello" }), await answered("throwing", { value: "hello" }), await answered("local", { value: "hello" }), await answered("listed_as_read", {})]).toEqual([
      { ...unknown, attempt: { attemptId: "h-write" }, named: true },
      { ...unknown, attempt: { attemptId: "h-throwing" }, named: true },
      { ...unknown, attempt: undefined, named: false },
      { ...unknown, attempt: { attemptId: "h-listed_as_read" }, named: true },
    ]);
    expect(errors.map((error) => error.split(":")[0])).toEqual(["write", "throwing", "local", "listed_as_read"].map((name) => `The tool ${name} returned a value outside its output schema`));
  });

  test("return a transformed field of the output in its encoded form", async () => {
    const { connected } = await results();
    expect(await connected.callTool("counted", {})).toMatchObject({ content: [{ type: "text", text: '{"count":"7"}' }], structuredContent: { count: "7" } });
  });

  test("end an extra member in a closed output as a defect with no structured result", async () => {
    const { fixture, connected } = await results();
    const failure = await connected.callTool("closed", {}).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    const listed = (await connected.listTools()).tools.find((tool) => tool.name === "closed");
    expect({ failure, errors: fixture.errors.map((error) => error.message), listed }).toMatchObject({
      failure: { error: { code: -32603 } },
      errors: [expect.stringMatching(/^The tool closed returned a value outside its output schema: /)],
      listed: { outputSchema: { additionalProperties: false } },
    });
  });

  test("return a value that fits the output schema as the dispatcher gave it", async () => {
    const { connected } = await results();
    const extended = await connected.callTool("extended", {});
    const defaulted = await connected.callTool("defaulted", {});
    expect([extended.structuredContent, defaulted.structuredContent]).toEqual([{ tool: "extended", extra: "kept" }, { tool: "defaulted" }]);
  });

  test("return a declared failure of the catalog with its code and next action", async () => {
    const { connected } = await results();
    const result = await connected.callTool("write", { value: "denied" });
    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "GrantDenied (grant_denied): OwnMCP refused this call: the account or tool does not exist on this device, or the user has not allowed it for you. In the OwnMCP app, the Accounts page adds an account, and the page of this assistant under Assistants allows it.\nEngine advice: Ask the user to act at the device, then call again." }],
      _meta: { "io.modelcontextprotocol/serverInfo": identity, [errorMeta]: { class: "GrantDenied", code: "grant_denied", nextAction: { kind: "ask_the_user" } } },
    });
  });

  test("return an invalid input as the catalog's InputInvalid with zero dispatches", async () => {
    const { fixture, connected } = await results();
    expect(await connected.callTool("write", { value: 7 })).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(/^InputInvalid \(input_invalid\): The input is invalid\.\nEngine diagnostic: ".+"\nEngine advice: Correct the input, then call again\.$/u) }],
      _meta: { [errorMeta]: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" } } },
    });
    expect(fixture.calls).toEqual([]);
  });

  test("end a defect in the internal error, which names nothing of its message", async () => {
    const { connected } = await results();
    const failure = await connected.callTool("boom", {}).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    expect(failure).toMatchObject({ error: { code: -32603 } });
    expect(JSON.stringify(failure)).not.toContain("secret");
  });
});

const encoder = new TextEncoder();
const frame = (message: Message) => encoder.encode(`${JSON.stringify(message)}\n`);
const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": clientInfo,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const request = (id: string | number, method: string, params: Message = {}) => frame({ jsonrpc: "2.0", id, method, params: { ...params, _meta: requestMeta } });
const opening = [request(1, "server/discover"), request(2, "ping"), request(3, "ping")];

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
  test("ends on interruption while the output sink takes no more bytes after the discovery response", async () => {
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
});

const gatedHost = async (names: readonly string[] = ["first", "second", "never"]) => {
  const tools = names.map((name) => readTool(name));
  const catalog = await Effect.runPromise(makeCatalog({ tools }));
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
        Effect.as({ value: { tool: call.tool } }),
      ),
  };
  const reports: (() => void)[] = [];
  const onError = (error: Error) => {
    errors.push(error.message);
    for (const report of reports.splice(0)) report();
  };
  const reported = () => new Promise<void>((resolve) => reports.push(resolve));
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
    reported,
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
    messages,
    answers: (id: number | string) => messages.filter((message) => message.id === id).map((message) => toolOf(message) ?? message.error),
  };
};

const call = (id: number | string, name: string) => request(id, "tools/call", { name, arguments: {} });

const cancel = (requestId: number) => frame({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "The test cancels it." } });

const served = async (chunks: readonly Uint8Array[], options: { readonly heldWrite?: number; readonly names?: readonly string[] } = {}) => {
  const fixture = await gatedHost(options.names);
  const sink = recordingSink(options.heldWrite);
  const source = input([opening[0] ?? new Uint8Array(), ...chunks]);
  const fiber = Effect.runFork(serveConnection(fixture.front, { readable: source.readable, writable: sink.writable }));
  running.push(fiber);
  return { ...fixture, sink, source, ended: () => Effect.runPromise(Fiber.await(fiber)) };
};

describe("the bytes of a connection", () => {
  test("answer a line that is no JSON-RPC message with the parse error and serve the next line", async () => {
    const { started, release, sink, source } = await served([encoder.encode("no message\n"), call(2, "first")]);
    await within(started("first"));
    release("first");
    source.end();
    await within(sink.closed);
    expect({ parseErrors: sink.messages.filter((message) => message.id === null).map((message) => message.error), call: sink.answers(2) }).toEqual({
      parseErrors: [{ code: -32700, message: "Parse error" }],
      call: [{ tool: "first" }],
    });
  });

  test("run no tool for an unfinished last line", async () => {
    const unfinished = call(2, "first");
    const { dispatched, sink, source } = await served([unfinished.subarray(0, -1)]);
    source.end();
    await within(sink.closed);
    expect({ dispatched: dispatched(), answers: sink.answers(2) }).toEqual({ dispatched: [], answers: [] });
  });

  test("report a line longer than the limit once, dispatch none of it and end the connection while the input stays open", async () => {
    const line = new Uint8Array(maxLineBytes + 1).fill(0x20);
    const head = call(2, "first");
    line.set(head.subarray(0, -1));
    const { dispatched, errors, ended } = await served([line]);
    await within(ended());
    expect({ errors: errors(), dispatched: dispatched() }).toEqual({ errors: [`A line is longer than ${maxLineBytes} bytes.`], dispatched: [] });
  });
});

describe("the open requests of a connection", () => {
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
    const fixture = await gatedHost();
    const reported = fixture.reported();
    const sink = recordingSink();
    const source = input([opening[0] ?? new Uint8Array(), call(2, "first"), call(2, "second")]);
    running.push(Effect.runFork(serveConnection(fixture.front, { readable: source.readable, writable: sink.writable })));
    await within(Promise.all([fixture.started("first"), reported]));
    await order({
      answer: async () => {
        fixture.release("first");
        await within(sink.answered("first"));
      },
      end: source.end,
    });
    await within(sink.closed);
    expect({ answers: sink.answers(2), dispatched: fixture.dispatched(), errors: fixture.errors() }).toEqual({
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
    await within(started("second"), 10_000);
    source.end();
    release("first");
    release("second");
    await within(ended(), 10_000);
    expect({ answers: sink.answers(2), errors: errors() }).toEqual({ answers: [{ tool: "first" }], errors: [...burst, `Left out ${more} more errors of this connection.`] });
  });

  test("report, 5 s after the first error on the connection's clock and with no further one, how many errors it left out, and report errors again from then on", async () => {
    const fixture = await gatedHost();
    const sink = recordingSink();
    const source = input([opening[0] ?? new Uint8Array(), call(2, "first"), ...Array.from({ length: errorBurst + 2 }, () => call(2, "second")), call(3, "second")]);
    const leftOut = "Left out 2 more errors of this connection.";
    const seen = await within(
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const clock = yield* TestClock.make();
            yield* Effect.forkScoped(Effect.provideService(serveConnection(fixture.front, { readable: source.readable, writable: sink.writable }), Clock.Clock, clock));
            yield* Effect.promise(() => fixture.started("second"));
            yield* clock.adjust(errorWindow - 1);
            const before = fixture.errors();
            const closed = fixture.reported();
            yield* clock.adjust(1);
            yield* Effect.promise(() => closed);
            const atItsEnd = fixture.errors();
            const again = fixture.reported();
            source.push(call(2, "second"));
            yield* Effect.promise(() => again);
            const after = fixture.errors();
            source.end();
            fixture.release("first");
            fixture.release("second");
            return { before, atItsEnd, after };
          }),
        ),
      ),
    );
    expect(seen).toEqual({ before: burst, atItsEnd: [...burst, leftOut], after: [...burst, leftOut, duplicate] });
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
    const fixture = await gatedHost();
    const reported = fixture.reported();
    const sink = recordingSink();
    const source = input([opening[0] ?? new Uint8Array(), request(id, "tools/call", { name: "first", arguments: {} }), request(id, method, { name: "second", arguments: {} })]);
    running.push(Effect.runFork(serveConnection(fixture.front, { readable: source.readable, writable: sink.writable })));
    await within(Promise.all([fixture.started("first"), reported]));
    source.end();
    fixture.release("first");
    await within(sink.closed);
    expect(fixture.errors()).toEqual([`${text.slice(0, end)} (cut from ${text.length} UTF-16 code units)`]);
  });

  test("report an error whose text holds a line break, a line separator and half of a surrogate pair as one line", async () => {
    const fixture = await gatedHost();
    const reported = fixture.reported();
    const sink = recordingSink();
    const forged = request(2, "tools/call\n2026-11-27T00:00:00.000Z Started. \udc00", { name: "second", arguments: {} });
    const source = input([opening[0] ?? new Uint8Array(), call(2, "first"), forged]);
    running.push(Effect.runFork(serveConnection(fixture.front, { readable: source.readable, writable: sink.writable })));
    await within(Promise.all([fixture.started("first"), reported]));
    source.end();
    fixture.release("first");
    await within(sink.closed);
    expect(fixture.errors()).toEqual(["Dropped a tools/call\\n2026-11-27T00:00:00.000Z Started.\\u2028\\udc00 request with the live id 2."]);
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

  test(`dispatch no call past ${maxOpenRequests} open ones, and hold the messages behind it, until the response of one of them is written, while a second peer finishes its call`, async () => {
    const names = Array.from({ length: maxOpenRequests + 1 }, (_, index) => `open-${index}`);
    const { started, interrupted, release, events, sink, source, front } = await served(
      names.slice(0, maxOpenRequests).map((name, index) => call(10 + index, name)),
      { names, heldWrite: 2 },
    );
    await within(Promise.all(names.slice(0, maxOpenRequests).map(started)));
    const extra = names[maxOpenRequests] ?? "";
    const behind = () => events().filter((event) => event === `dispatched ${extra}` || event === "interrupted open-0");
    source.push(call(10 + maxOpenRequests, extra));
    source.push(cancel(10));
    const second = await peerOf({ ...front, dispatcher: fixtureDispatcher().dispatcher });
    const secondPeer = (await second.callTool("open-5", {})).structuredContent;
    const open = behind();
    release("open-1");
    await within(sink.blocked);
    const unwritten = await Promise.race([started(extra).then(behind), Bun.sleep(200).then(behind)]);
    sink.release();
    await within(Promise.all([sink.answered("open-1"), started(extra), interrupted("open-0")]));
    expect({ secondPeer, open, unwritten, written: behind().sort() }).toEqual({ secondPeer: { tool: "open-5" }, open: [], unwritten: [], written: [`dispatched ${extra}`, "interrupted open-0"] });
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
    const fixture = await gatedHost(names);
    const { server, client: wire } = wirePair();
    running.push(Effect.runFork(serveConnection(fixture.front, server)));
    const client = new Client(clientInfo, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(wire);
    closers.push(() => client.close());
    const changed = Promise.withResolvers<void>();
    client.setNotificationHandler("notifications/tools/list_changed", () => changed.resolve());
    const subscription = await client.listen({ toolsListChanged: true });
    const listen = wire.sent.find((message) => message.method === "subscriptions/listen");
    return { ...fixture, wire, client, subscription, listen, changed: changed.promise };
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
