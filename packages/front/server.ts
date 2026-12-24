import { controlProperties, splitControls } from "@ownmcp/contracts/controls";
import { invalidInputFor, toToolResult, type ToolResultError } from "@ownmcp/contracts/errors";
import type { Catalog, Tools } from "@ownmcp/core/catalog";
import { describe } from "@ownmcp/core/describe";
import type { Dispatched, Dispatcher } from "@ownmcp/core/dispatcher";
import { isJournaled, type Meta, outputOf, type ToolDefinition, uriOf, type View } from "@ownmcp/core/tool";
import { Cause, Context, Data, Deferred, Effect, Fiber, Layer, Metric, Option, Result, Schema, Scope, Semaphore, Sink, Stdio, Stream } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { lines } from "./lines.ts";
import { viewSentence } from "./sentence.ts";

export type ByteStreams = {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
};

export type Identity = { readonly name: string; readonly version: string; readonly instructions?: string };

export type Front = {
  readonly identity: Identity;
  readonly catalog: Catalog;
  readonly dispatcher: Dispatcher;
  readonly onError?: (error: Error) => void;
  readonly onClient?: (name: Option.Option<string>) => Effect.Effect<void>;
  readonly visible?: (name: string) => Effect.Effect<boolean>;
};

export type Registry = McpServer.McpServer["Service"];

export type Connection = {
  readonly id: string;
  readonly registry: Registry;
  readonly ended: Effect.Effect<void>;
};

export const protocols = [McpProtocol.v2026_07_28] as const;

export const maxOpenRequests = 100;

export const errorBurst = 10;

export const errorWindow = 5_000;

export const errorLength = 1_024;

export const useInterval = 60_000;

export const registrations = Metric.gauge("ownmcp_front_tool_registrations", { description: "Tool registrations held by the MCP registries of live connections." });

export const viewReads = Metric.counter("ownmcp_front_view_reads", { description: "Reads of a view that reached its handler." });

const uiExtension = "io.modelcontextprotocol/ui";

const alwaysHidden = "ui://ownmcp/hidden";

const toError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)));

class WriteFailed extends Data.TaggedError("WriteFailed")<{ readonly error: Error }> {}

const documentOf = (schema: Schema.Top) => {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  return Object.keys(definitions).length === 0 ? root : { ...root, $defs: definitions };
};

const inputSchemaOf = (input: ToolDefinition["input"], journaled: boolean) => {
  const document = documentOf(input);
  const declared = document["properties"];
  const controls = journaled ? { properties: { ...(typeof declared === "object" && declared !== null ? declared : {}), ...controlProperties } } : {};
  return Schema.decodeUnknownEffect(McpSchema.ToolJson)({ type: "object", ...document, ...controls }).pipe(Effect.orDie);
};

const attemptMeta = "ownmcp/attempt";

const observationMeta = "ownmcp/observation";

const attemptOf = (attemptId: string | undefined) => (attemptId === undefined ? {} : { [attemptMeta]: { attemptId } });

const succeeded = (output: Schema.Json, { attemptId, observation }: Omit<Dispatched, "value">, viewed: Meta) => {
  const meta = { ...viewed, ...attemptOf(attemptId), ...(observation === undefined ? {} : { [observationMeta]: observation }) };
  return new McpSchema.CallToolResult({
    content: [{ type: "text", text: JSON.stringify(output) }],
    structuredContent: output,
    ...(Object.keys(meta).length === 0 ? {} : { _meta: meta }),
  });
};

const failed = (error: ToolResultError, attemptId?: string, viewed: Meta = {}) => {
  const { content, _meta, ...result } = toToolResult(error);
  const named = attemptId === undefined ? [] : [{ type: "text" as const, text: `Attempt id: ${attemptId}` }];
  return new McpSchema.CallToolResult({ ...result, content: [...content, ...named], _meta: { ...viewed, ..._meta, ...attemptOf(attemptId) } });
};

type Report = (error: Error) => Effect.Effect<void>;

const registrationOf = (dispatcher: Dispatcher, report: Report, definition: ToolDefinition) =>
  Effect.gen(function* () {
    const { name, title, input, annotations, meta, revisionRead, view } = definition;
    const invalid = invalidInputFor(revisionRead);
    const journaled = isJournaled(definition);
    const output = outputOf(definition);
    const json = Schema.toCodecJson(input);
    const decode = Schema.decodeUnknownEffect(json, { onExcessProperty: "error" });
    const encode = Schema.encodeEffect(json);
    const outputJson = Schema.toCodecJson(output);
    const fits = Schema.decodeUnknownEffect(outputJson, { onExcessProperty: "error" });
    const unfit = (reason: string, attemptId: string | undefined) => {
      const defect = `The tool ${name} returned a value outside its output schema`;
      return Effect.andThen(
        report(new Error(`${defect}: ${reason}`)),
        annotations.readOnlyHint && attemptId === undefined ? Effect.die(new Error(`${defect}.`)) : Effect.succeed(failed({ _tag: "OutcomeUnknown" }, attemptId)),
      );
    };
    const answered = ({ value, ...meta }: Dispatched) =>
      fits(value).pipe(
        Effect.map(() => succeeded(value, meta, view?.meta(value) ?? {})),
        Effect.catchDefect((defect) => Effect.fail(toError(defect))),
        Effect.catch((error) => unfit(error.message, meta.attemptId)),
      );
    return {
      tool: new McpSchema.Tool({
        name,
        ...(title === undefined ? {} : { title }),
        description: describe(definition),
        inputSchema: yield* inputSchemaOf(definition.advertised ?? input, journaled),
        outputSchema: journaled ? { type: "object", ...documentOf(output) } : documentOf(output),
        annotations,
        ...(meta === undefined ? {} : { _meta: meta }),
      }),
      annotations: Context.empty(),
      handle: (args: unknown) => {
        const call = !journaled
          ? decode(args).pipe(
              Effect.flatMap(encode),
              Effect.mapError(invalid),
              Effect.flatMap((json) => dispatcher.dispatch({ tool: name, input: json })),
            )
          : Result.match(splitControls(args), {
              onFailure: (refusal) => Effect.fail(refusal),
              onSuccess: ({ content, controls }) =>
                decode(content).pipe(
                  Effect.mapError(invalid),
                  Effect.flatMap(() => dispatcher.dispatch({ tool: name, input: { ...content, ...controls } })),
                ),
            });
        return call.pipe(
          Effect.matchEffect({ onFailure: (error) => Effect.succeed(failed(error, undefined, view?.refusal(viewSentence(error)))), onSuccess: answered }),
        );
      },
    };
  });

const follower = (front: Front, id: string, report: Report) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* McpServer.McpServer;
      const retired = new Set<string>();
      const registered = new Map<string, ToolDefinition>();
      const held = Metric.withAttributes(registrations, { connection: id });
      const visible = front.visible ?? (() => Effect.succeed(true));
      const offered = new Set<string>();
      const linked = () => [...registered].flatMap(([name, { view }]) => (view === undefined || retired.has(name) ? [] : [{ name, uri: uriOf(view) }]));
      const shown = (method: string, target: string) => {
        if (method.startsWith("tools/")) return retired.has(target) ? Effect.succeed(false) : visible(target);
        if (method.startsWith("resources/")) return Effect.map(Effect.findFirst(linked().filter(({ uri }) => uri === target), ({ name }) => visible(name)), Option.isSome);
        return Effect.succeed(true);
      };
      yield* Layer.build(McpServer.visibility(({ method, target }) => shown(method, target), { global: true }));
      yield* McpServer.registerResource({ uri: alwaysHidden, name: "hidden", content: Effect.succeed("") });

      const offer = (view: View) =>
        Effect.suspend(() => {
          const uri = uriOf(view);
          if (offered.has(uri)) return Effect.void;
          offered.add(uri);
          const [{ mimeType }] = view.read.contents;
          return McpServer.registerResource({ uri, name: view.name, mimeType, content: Effect.as(Metric.update(viewReads, 1), view.read) });
        });

      const apply = (tools: Tools) =>
        Effect.gen(function* () {
          const before = registered.size;
          const known = new Set(offered);
          const shownBefore = new Set(linked().map(({ uri }) => uri));
          let changed = false;
          for (const [name, definition] of tools) {
            if (registered.get(name) === definition) continue;
            yield* registry.addTool(yield* registrationOf(front.dispatcher, report, definition));
            registered.set(name, definition);
            retired.delete(name);
            if (definition.view !== undefined) yield* offer(definition.view);
            changed = true;
          }
          for (const name of registered.keys()) {
            const retire = !tools.has(name);
            if (retire === retired.has(name)) continue;
            if (retire) retired.add(name);
            else retired.delete(name);
            changed = true;
          }
          yield* Metric.update(held, registered.size);
          yield* Metric.modify(registrations, registered.size - before);
          if (changed) yield* registry.notifications["notifications/tools/list_changed"]({});
          const shownNow = new Set(linked().map(({ uri }) => uri));
          const returned = [...shownNow].some((uri) => known.has(uri) && !shownBefore.has(uri));
          if (returned || !shownBefore.isSubsetOf(shownNow)) yield* registry.notifications["notifications/resources/list_changed"]({});
        });

      yield* Effect.addFinalizer(() => Effect.andThen(Metric.update(held, 0), Metric.modify(registrations, -registered.size)));
      const ready = yield* Deferred.make<void>();
      yield* front.catalog.tools.pipe(
        Stream.runForEach((tools) => Effect.andThen(apply(tools), Deferred.succeed(ready, undefined))),
        Effect.onError((cause) => Deferred.failCause(ready, cause)),
        Effect.forkScoped,
      );
      yield* Deferred.await(ready);
    }),
  );

const RequestId = Schema.Union([Schema.String, Schema.Number]);

const Envelope = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(Schema.NullOr(RequestId)),
    method: Schema.optionalKey(Schema.String),
    params: Schema.optionalKey(Schema.Struct({ requestId: Schema.optionalKey(RequestId), clientInfo: Schema.optionalKey(Schema.Unknown), _meta: Schema.optionalKey(Schema.Unknown) })),
  }),
);

const Named = Schema.Struct({ name: Schema.String });

const Meta = Schema.Struct({ "io.modelcontextprotocol/clientInfo": Named });

const nameOf = (params: { readonly clientInfo?: unknown; readonly _meta?: unknown } | undefined) =>
  Option.orElse(
    Option.map(Schema.decodeUnknownOption(Meta)(params?._meta), (meta) => meta["io.modelcontextprotocol/clientInfo"].name),
    () => Option.map(Schema.decodeUnknownOption(Named)(params?.clientInfo), ({ name }) => name),
  );

const decoder = new TextDecoder();

const encoder = new TextEncoder();

const envelopeOf = (bytes: Uint8Array | string) => Schema.decodeUnknownOption(Envelope)(typeof bytes === "string" ? bytes : decoder.decode(bytes));

const keyOf = (id: typeof RequestId.Type) => JSON.stringify(id);

const openEnded = new Set(["subscriptions/listen"]);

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

const diagnostics = (onError: Front["onError"]) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    let passed = 0;
    let leftOut = 0;
    let open = false;
    const deliver = (error: Error) => Effect.ignore(Effect.try(() => onError?.(error)));
    const close = Effect.suspend(() => {
      const count = leftOut;
      open = false;
      passed = 0;
      leftOut = 0;
      return count > 0 ? deliver(new Error(`Left out ${count} more errors of this connection.`)) : Effect.void;
    });
    yield* Effect.addFinalizer(() => close);
    return (error: Error) =>
      Effect.suspend(() => {
        const window = open ? Effect.void : Effect.asVoid(Effect.forkIn(Effect.andThen(Effect.sleep(errorWindow), close), scope));
        open = true;
        if (passed === errorBurst) {
          leftOut += 1;
          return window;
        }
        passed += 1;
        return Effect.andThen(window, deliver(cut(error)));
      });
  });

const admission = (report: Report, used: (name: Option.Option<string>) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const slots = yield* Semaphore.make(maxOpenRequests);
    const live = new Map<string, { readonly finite: boolean }>();
    const release = (key: string, entry: { readonly finite: boolean } | undefined) =>
      Effect.suspend(() => {
        if (entry === undefined || live.get(key) !== entry) return Effect.void;
        live.delete(key);
        return entry.finite ? slots.release(1) : Effect.void;
      });
    const passed = Result.succeed;
    const admit = (line: Uint8Array): Effect.Effect<Result.Result<Uint8Array, void>> =>
      Option.match(envelopeOf(line), {
        onNone: () => Effect.succeed(passed(line)),
        onSome: ({ id, method, params }) => {
          if (method === "notifications/cancelled" && params?.requestId !== undefined) {
            const key = keyOf(params.requestId);
            return Effect.as(release(key, live.get(key)), passed(line));
          }
          if (method === undefined || id === undefined || id === null) return Effect.succeed(passed(line));
          const key = keyOf(id);
          if (live.has(key)) return Effect.as(report(new Error(`Dropped a ${method} request with the live id ${key}.`)), Result.failVoid);
          const entry = { finite: !openEnded.has(method) };
          return (entry.finite ? slots.take(1) : Effect.void).pipe(Effect.andThen(Effect.sync(() => live.set(key, entry))), Effect.andThen(used(nameOf(params))), Effect.as(passed(line)));
        },
      });
    const answered = (chunk: Uint8Array | string) =>
      Option.match(envelopeOf(chunk), {
        onNone: () => Effect.void,
        onSome: ({ id, method }) => {
          if (method !== undefined || id === undefined || id === null) return Effect.void;
          const key = keyOf(id);
          return release(key, live.get(key));
        },
      });
    return { admit, answered };
  });

const connectionLayer = (front: Front, stdio: Stdio.Stdio, id: string, report: Report) =>
  Layer.fresh(McpServer.layerStdio({ ...front.identity, protocols, extensions: { [uiExtension]: {} }, registrations: follower(front, id, report) })).pipe(Layer.provide(Layer.succeed(Stdio.Stdio, stdio)));

export const openConnection = (front: Front, streams: ByteStreams): Effect.Effect<Connection, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const id = crypto.randomUUID();
    const report = yield* diagnostics(front.onError);
    let reported: { readonly name: Option.Option<string>; readonly at: number } | undefined;
    const onClient = front.onClient ?? (() => Effect.void);
    const { admit, answered } = yield* admission(report, (name) =>
      Effect.suspend(() => {
        const at = Date.now();
        const known = Option.orElse(name, () => reported?.name ?? Option.none());
        if (reported !== undefined && Option.getOrUndefined(known) === Option.getOrUndefined(reported.name) && at - reported.at < useInterval) return Effect.void;
        reported = { name: known, at };
        return onClient(name);
      }),
    );
    const ended = yield* Deferred.make<void>();
    const writer = yield* Effect.acquireRelease(
      Effect.sync(() => streams.writable.getWriter()),
      (writer) => Effect.sync(() => writer.releaseLock()),
    );
    let broken = false;
    const end = Deferred.succeed(ended, undefined);
    const write = (chunk: Uint8Array | string) =>
      Effect.suspend(() => {
        if (broken) return Effect.void;
        return Effect.tryPromise({ try: () => writer.write(typeof chunk === "string" ? encoder.encode(chunk) : chunk), catch: (cause) => new WriteFailed({ error: toError(cause) }) }).pipe(
          Effect.andThen(answered(chunk)),
          Effect.catch(({ error }) =>
            Effect.suspend(() => {
              broken = true;
              return Effect.andThen(report(error), end);
            }),
          ),
        );
      });
    const stdin = lines(Stream.fromReadableStream({ evaluate: () => streams.readable, onError: toError })).pipe(
      Stream.filterMapEffect(admit),
      Stream.catch((error) => Stream.fromEffectDrain(report(error))),
    );
    const stdio = Stdio.make({ args: Effect.succeed([]), stdin, stdout: () => Sink.forEach(write), stderr: () => Sink.drain });
    const registry = yield* Deferred.make<Registry>();
    const server = yield* Effect.forkIn(
      Layer.buildWithScope(connectionLayer(front, stdio, id, report), scope).pipe(
        Effect.flatMap((context) => Deferred.succeed(registry, Context.get(context, McpServer.McpServer))),
        Effect.andThen(Effect.never),
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : report(new Error(Cause.pretty(cause))))),
      ),
      scope,
    );
    yield* Effect.forkIn(Effect.andThen(Fiber.await(server), end), scope);
    const built = yield* Effect.raceFirst(Deferred.await(registry), Effect.andThen(Deferred.await(ended), Effect.die(new Error("The connection ended before its registry was built."))));
    yield* Effect.addFinalizer(() => Effect.sync(() => void writer.abort().catch(() => undefined)));
    return {
      id,
      registry: built,
      ended: Effect.andThen(
        Deferred.await(ended),
        Effect.suspend(() => (broken ? Effect.void : Effect.ignore(Effect.tryPromise(() => writer.close())))),
      ),
    };
  });

export type Refusal = { readonly message: string; readonly data?: { readonly code: string; readonly nextAction: { readonly kind: string } } };

const methodNotFound = { code: -32601, message: "Method not found" };

export const refuseConnection = (streams: ByteStreams, refusal: Refusal): Effect.Effect<void> =>
  Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* Effect.acquireRelease(
        Effect.sync(() => streams.writable.getWriter()),
        (writer) => Effect.promise(() => writer.close().catch(() => undefined)),
      );
      yield* lines(Stream.fromReadableStream({ evaluate: () => streams.readable, onError: toError })).pipe(
        Stream.runForEach((line) =>
          Option.match(envelopeOf(line), {
            onNone: () => Effect.void,
            onSome: ({ id, method }) =>
              method === undefined || id === undefined || id === null
                ? Effect.void
                : Effect.promise(() => writer.write(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id, error: method === "server/discover" ? methodNotFound : { code: -32602, ...refusal } })}\n`)).catch(() => undefined)),
          }),
        ),
        Effect.ignore,
      );
    }),
  );

export const serveConnection = (front: Front, streams: ByteStreams): Effect.Effect<void> =>
  Effect.scoped(Effect.flatMap(openConnection(front, streams), (connection) => connection.ended));
