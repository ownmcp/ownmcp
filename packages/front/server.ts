import { type CallToolResult, deserializeMessage, type Implementation, McpServer, type RegisteredTool, serializeMessage, type StandardSchemaWithJSON, type Transport } from "@modelcontextprotocol/server";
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
      const report = (error: Error) => {
        try {
          front.onError?.(error);
        } catch {
          return;
        }
      };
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
      let ending = false;
      const transport: Transport = {
        start: async () => undefined,
        send: (message) =>
          writer.write(encoder.encode(serializeMessage(message))).catch((error: unknown) => {
            if (ending) return;
            ending = true;
            report(toError(error));
            Deferred.doneUnsafe(closed, Effect.void);
          }),
        close: async () => {
          Deferred.doneUnsafe(closed, Effect.void);
          transport.onclose?.();
        },
      };
      const deliver = (line: string) => {
        try {
          transport.onmessage?.(deserializeMessage(line));
        } catch (error) {
          report(toError(error));
        }
      };

      yield* Effect.acquireRelease(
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
        Stream.runForEach((line) => Effect.sync(() => deliver(line))),
        Effect.catch((error) => Effect.sync(() => report(error instanceof FrameInvalid ? new Error(error.reason) : error))),
        Effect.raceFirst(Deferred.await(closed)),
      );
    }),
  );
