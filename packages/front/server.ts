import { type CallToolResult, deserializeMessage, type Implementation, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResponse, type JSONRPCMessage, type JSONRPCRequest, McpServer, type RegisteredTool, type RequestId, serializeMessage, type StandardSchemaWithJSON, type Transport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { toToolResult, type ToolResultError } from "@ownmcp/contracts/errors";
import type { Catalog, Resource, Tools } from "@ownmcp/core/catalog";
import type { Dispatcher } from "@ownmcp/core/dispatcher";
import type { ToolDefinition } from "@ownmcp/core/tool";
import { FrameInvalid } from "@ownmcp/protocol/interface";
import { Deferred, Effect, Schema, Stream } from "effect";
import { lines } from "./lines.ts";

export type ByteStreams = {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
};

export type Front = {
  readonly identity: Implementation;
  readonly catalog: Catalog;
  readonly dispatcher: Dispatcher;
  readonly onError?: (error: Error) => void;
};

const encoder = new TextEncoder();

const toError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)));

const listed = (schema: Schema.Codec<unknown, Schema.Json>): StandardSchemaWithJSON => ({
  "~standard": { ...Schema.toStandardJSONSchemaV1(schema)["~standard"], validate: (value) => ({ value }) },
});

const checked = (schema: Schema.Codec<unknown, Schema.Json>): StandardSchemaWithJSON => Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(schema));

const succeeded = (output: Schema.Json): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output });

const failed = (error: ToolResultError): CallToolResult => {
  const result = toToolResult(error);
  return { ...result, content: [...result.content] };
};

const registerTool = (server: McpServer, dispatcher: Dispatcher, { name, input, output, meta, ...shown }: ToolDefinition): RegisteredTool => {
  const inputJson = Schema.toCodecJson(input);
  const decode = Schema.decodeUnknownEffect(inputJson);
  const encode = Schema.encodeEffect(inputJson);
  return server.registerTool(
    name,
    { ...shown, inputSchema: listed(inputJson), outputSchema: checked(Schema.toCodecJson(output)), ...(meta === undefined ? {} : { _meta: meta }) },
    (args, context) =>
      Effect.runPromise(
        decode(args).pipe(
          Effect.flatMap(encode),
          Effect.mapError((issue): ToolResultError => ({ _tag: "InputInvalid", message: issue.message })),
          Effect.flatMap((json) => dispatcher.dispatch({ tool: name, input: json })),
          Effect.match({ onSuccess: succeeded, onFailure: failed }),
        ),
        { signal: context.mcpReq.signal },
      ),
  );
};

const registerResource = (server: McpServer, { name, uri, mimeType, text }: Resource) =>
  server.registerResource(name, uri, { mimeType }, () => ({ contents: [{ uri, mimeType, text }] }));

export const maxOpenRequests = 100;

const openEnded = new Set(["subscriptions/listen"]);

const isRequestId = (id: unknown): id is RequestId => typeof id === "string" || typeof id === "number";

type Live = { readonly open: boolean };

const liveIds = () => {
  const live = new Map<string, Live>();
  let open = 0;
  let released = Promise.withResolvers<void>();
  const keyOf = (id: RequestId) => JSON.stringify(id);
  const release = (key: string, entry: Live | undefined) => {
    if (entry === undefined || live.get(key) !== entry) return;
    live.delete(key);
    if (!entry.open) return;
    open -= 1;
    released.resolve();
    released = Promise.withResolvers();
  };
  const atMost = async (limit: number) => {
    while (open > limit) await released.promise;
  };
  return {
    admitted: async (request: JSONRPCRequest) => {
      const key = keyOf(request.id);
      if (live.has(key)) return false;
      const entry: Live = { open: !openEnded.has(request.method) };
      if (entry.open) await atMost(maxOpenRequests - 1);
      live.set(key, entry);
      if (entry.open) open += 1;
      return true;
    },
    received: (message: JSONRPCMessage) => {
      if (!isJSONRPCNotification(message) || message.method !== "notifications/cancelled" || !isRequestId(message.params?.requestId)) return;
      const key = keyOf(message.params.requestId);
      release(key, live.get(key));
    },
    sending: (message: JSONRPCMessage) => {
      if (!isJSONRPCResponse(message) || message.id === undefined) return () => undefined;
      const key = keyOf(message.id);
      const entry = live.get(key);
      return () => release(key, entry);
    },
    answered: Effect.promise(() => atMost(0)),
  };
};

const dropped = (request: JSONRPCRequest) => new Error(`Dropped a ${request.method} request with the live id ${JSON.stringify(request.id)}.`);

export const errorBurst = 10;

export const errorWindow = 5_000;

export const errorLength = 1_024;

const printable = (character: string) => {
  if (!/[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]/u.test(character)) return character;
  return character < " " ? JSON.stringify(character).slice(1, -1) : `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
};

const cut = (error: Error) => {
  let kept = "";
  let length = 0;
  for (const character of error.message) {
    const part = printable(character);
    length += part.length;
    if (length <= errorLength) kept += part;
  }
  if (length > errorLength) return new Error(`${kept} (cut from ${length} UTF-16 code units)`);
  return kept === error.message ? error : new Error(kept);
};

const limited = (report: (error: Error) => void) => {
  let passed = 0;
  let leftOut = 0;
  let open: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    open = undefined;
    if (leftOut > 0) report(new Error(`Left out ${leftOut} more errors of this connection.`));
    passed = 0;
    leftOut = 0;
  };
  return {
    end: () => {
      clearTimeout(open);
      close();
    },
    report: (error: Error) => {
      open ??= setTimeout(close, errorWindow);
      if (passed === errorBurst) leftOut += 1;
      else {
        passed += 1;
        report(cut(error));
      }
    },
  };
};

const makeInstance = (front: Front, tools: Tools) => {
  const server = new McpServer(front.identity, { capabilities: { tools: { listChanged: true } } });
  for (const resource of front.catalog.resources) registerResource(server, resource);
  const registered = new Map<string, { readonly definition: ToolDefinition; readonly handle: RegisteredTool }>();
  const follow = (next: Tools) => {
    for (const [name, { definition, handle }] of registered) {
      if (next.get(name) === definition) continue;
      handle.remove();
      registered.delete(name);
    }
    for (const [name, definition] of next) {
      if (!registered.has(name)) registered.set(name, { definition, handle: registerTool(server, front.dispatcher, definition) });
    }
  };
  follow(tools);
  return { server, follow };
};

export const serveConnection = (front: Front, streams: ByteStreams): Effect.Effect<void> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { report } = yield* Effect.acquireRelease(
        Effect.sync(() =>
          limited((error) => {
            try {
              front.onError?.(error);
            } catch {
              return;
            }
          }),
        ),
        (errors) => Effect.sync(errors.end),
      );
      const ready = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const instances = new Set<ReturnType<typeof makeInstance>>();
      let tools: Tools = new Map();

      yield* front.catalog.tools.pipe(
        Stream.runForEach((next) =>
          Effect.sync(() => {
            tools = next;
            for (const instance of instances) instance.follow(next);
          }).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(ready);

      const writer = streams.writable.getWriter();
      const requests = liveIds();
      let ending = false;
      const write = (message: JSONRPCMessage) =>
        writer.write(encoder.encode(serializeMessage(message))).catch((error: unknown) => {
          if (ending) return;
          ending = true;
          report(toError(error));
          Deferred.doneUnsafe(closed, Effect.void);
        });
      const transport: Transport = {
        start: async () => undefined,
        send: (message) => write(message).then(requests.sending(message)),
        close: async () => {
          Deferred.doneUnsafe(closed, Effect.void);
          transport.onclose?.();
        },
      };
      const deliver = async (line: string) => {
        try {
          const message = deserializeMessage(line);
          if (isJSONRPCRequest(message)) {
            if (!(await requests.admitted(message))) return report(dropped(message));
          } else requests.received(message);
          transport.onmessage?.(message);
        } catch (error) {
          report(toError(error));
        }
      };

      const served = yield* Effect.acquireRelease(
        Effect.sync(() =>
          serveStdio(
            () => {
              const instance = makeInstance(front, tools);
              instances.add(instance);
              return instance.server;
            },
            { transport, onerror: report },
          ),
        ),
        (served) =>
          Effect.promise(async () => {
            ending = true;
            try {
              writer.abort().catch(() => undefined);
              await served.close();
            } finally {
              writer.releaseLock();
            }
          }),
      );

      yield* lines(Stream.fromReadableStream({ evaluate: () => streams.readable, onError: toError })).pipe(
        Stream.runForEach((line) => Effect.promise(() => deliver(line))),
        Effect.catch((error) => Effect.sync(() => report(error instanceof FrameInvalid ? new Error(error.reason) : error))),
        Effect.andThen(requests.answered),
        Effect.raceFirst(Deferred.await(closed)),
      );
      if (yield* Deferred.isDone(closed)) return;
      yield* Effect.promise(async () => {
        ending = true;
        await served.close();
        await writer.close().catch(() => undefined);
      });
    }),
  );
