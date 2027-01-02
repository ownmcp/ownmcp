import { controlProperties, splitControls } from "@ownmcp.dev/contracts/controls";
import { invalidInputFor, toToolResult, type ToolResultError } from "@ownmcp.dev/contracts/errors";
import { ArrivedCall } from "@ownmcp.dev/core/call-order";
import type { Catalog, Tools } from "@ownmcp.dev/core/catalog";
import { describe } from "@ownmcp.dev/core/describe";
import type { Dispatched, Dispatcher } from "@ownmcp.dev/core/dispatcher";
import { Said, said } from "@ownmcp.dev/core/log";
import { isJournaled, type Meta, outputOf, type ToolDefinition, uriOf, type View } from "@ownmcp.dev/core/tool";
import { Cause, Context, Data, Deferred, Effect, Exit, Fiber, Layer, Metric, Option, Queue, Result, Schema, Scope, Semaphore, Sink, Stdio, Stream } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { type HttpServerError, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { type Asking, type Calls, callsOf, CurrentCall, type Listens, noticeIn, openEndedMethods, type Updates, urisIn } from "./leaving.ts";
import { lines, LineTooLong } from "./lines.ts";
import { viewSentence } from "./sentence.ts";

export type ByteStreams = {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
};

export type Identity = { readonly name: string; readonly version: string; readonly instructions?: string };

export type Added = {
  readonly register: Effect.Effect<void, never, McpServer.McpServer | Scope.Scope>;
  readonly visible: (method: string, target: string) => Effect.Effect<boolean>;
};

export type Front = {
  readonly identity: Identity;
  readonly catalog: Catalog;
  readonly dispatcher: Dispatcher;
  readonly onError?: (error: Error) => void;
  readonly onClient?: (name: Option.Option<string>) => Effect.Effect<void>;
  readonly visible?: (name: string) => Effect.Effect<boolean>;
  readonly isWithdrawn?: (view: View) => boolean;
  readonly added?: Added;
  readonly listens?: Listens;
};

export type Registry = McpServer.McpServer["Service"];

export type Connection = {
  readonly id: string;
  readonly registry: Registry;
  readonly ended: Effect.Effect<void>;
};

export const protocols = [McpProtocol.v2026_07_28] as const;

export const maxOpenRequests = 100;

export const useInterval = 60_000;

export const registrations = Metric.gauge("ownmcp_front_tool_registrations", { description: "Tool registrations held by the MCP registries of live connections." });

export const viewReads = Metric.counter("ownmcp_front_view_reads", { description: "Reads of a view that reached its handler." });

const uiExtension = "io.modelcontextprotocol/ui";

const alwaysHidden = "ui://ownmcp/hidden";

const toError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)));

class WriteFailed extends Data.TaggedError("WriteFailed")<{ readonly error: Error }> {}

const documentOf = (schema: Schema.Top) => {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error", includeAnnotationKey: (key) => key === "x-mcp-header" });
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

const listedTools = new WeakMap<ToolDefinition, McpSchema.Tool>();

const listedOf = (definition: ToolDefinition) =>
  Effect.gen(function* () {
    const known = listedTools.get(definition);
    if (known !== undefined) return known;
    const { name, title, input, annotations, meta } = definition;
    const journaled = isJournaled(definition);
    const output = documentOf(outputOf(definition));
    const tool = new McpSchema.Tool({
      name,
      ...(title === undefined ? {} : { title }),
      description: describe(definition),
      inputSchema: yield* inputSchemaOf(definition.advertised ?? input, journaled),
      outputSchema: journaled ? { type: "object", ...output } : output,
      annotations,
      ...(meta === undefined ? {} : { _meta: meta }),
    });
    listedTools.set(definition, tool);
    return tool;
  });

const progressEvery = "15 seconds";

const Watched = Schema.Struct({ progressToken: McpSchema.ProgressToken });

const withProgress =
  ({ notifications }: Registry) =>
  <A, E, R>(call: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const { requestMetadata } = yield* McpSchema.McpRequestContext;
      const watched = Schema.decodeUnknownOption(Watched)(requestMetadata);
      if (Option.isNone(watched)) return yield* call;
      let progress = 0;
      const told = Effect.suspend(() => notifications["notifications/progress"]({ progressToken: watched.value.progressToken, progress: (progress += 1) }));
      yield* Effect.forkScoped(Effect.forever(Effect.delay(told, progressEvery)));
      return yield* call;
    }).pipe(Effect.scoped);

const inCall =
  (calls: Calls | undefined) =>
  <E, R>(work: Effect.Effect<McpSchema.CallToolResult, E, R>) =>
    Effect.gen(function* () {
      const { requestMetadata } = yield* McpSchema.McpRequestContext;
      const asked = calls?.callIn(requestMetadata);
      if (asked === undefined) return yield* work;
      return yield* work.pipe(
        Effect.provideService(CurrentCall, asked.call),
        Effect.provideService(ArrivedCall, asked.arrived),
        Effect.map(asked.answered),
        Effect.onError(() => Effect.sync(asked.left)),
      );
    });

const registrationOf = (registry: Registry, dispatcher: Dispatcher, report: Report, calls: Calls | undefined, definition: ToolDefinition) =>
  Effect.gen(function* () {
    const { name, input, annotations, revisionRead, view } = definition;
    const invalid = invalidInputFor(revisionRead);
    const journaled = isJournaled(definition);
    const json = Schema.toCodecJson(input);
    const decode = Schema.decodeUnknownEffect(json, { onExcessProperty: "error" });
    const encode = Schema.encodeEffect(json);
    const outputJson = Schema.toCodecJson(outputOf(definition));
    const fits = Schema.decodeUnknownEffect(outputJson, { onExcessProperty: "error" });
    const outside = said`The tool ${definition} returned a value outside its output schema`;
    const unfit = (error: Said, attemptId: string | undefined) =>
      Effect.andThen(report(error), annotations.readOnlyHint && attemptId === undefined ? Effect.die(said`${outside}.`) : Effect.succeed(failed({ _tag: "OutcomeUnknown" }, attemptId)));
    const answered = ({ value, ...meta }: Dispatched) =>
      fits(value).pipe(
        Effect.map(() => succeeded(value, meta, view?.meta(value) ?? {})),
        Effect.mapError((error) => said`${outside}: ${Said.misfit(error.issue)}`),
        Effect.catchDefect((defect) => Effect.fail(said`${outside}: the schema or the view failed`.because(defect))),
        Effect.catch((error) => unfit(error, meta.attemptId)),
      );
    return {
      tool: yield* listedOf(definition),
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
          withProgress(registry),
          inCall(calls),
        );
      },
    };
  });

const follower = (front: Front, id: string, report: Report, calls: Calls | undefined) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* McpServer.McpServer;
      const retired = new Set<string>();
      const registered = new Map<string, ToolDefinition>();
      const held = Metric.withAttributes(registrations, { connection: id });
      const visible = front.visible ?? (() => Effect.succeed(true));
      const offered = new Set<string>();
      const readable = new Map<string, Map<string, View>>();
      const isWithdrawn = front.isWithdrawn ?? (() => false);
      const readableBy = (target: string) =>
        [...readable].flatMap(([name, views]) => {
          const view = views.get(target);
          return view === undefined || isWithdrawn(view) ? [] : [name];
        });
      const linked = () => [...registered].flatMap(([name, { view }]) => (view === undefined || retired.has(name) ? [] : [{ name, uri: uriOf(view) }]));
      const shown = (method: string, target: string) => {
        if (method.startsWith("tools/")) return retired.has(target) ? Effect.succeed(false) : visible(target);
        if (!method.startsWith("resources/")) return Effect.succeed(true);
        const names = method === "resources/read" ? readableBy(target) : linked().flatMap(({ name, uri }) => (uri === target ? [name] : []));
        return names.length === 0 && front.added !== undefined ? front.added.visible(method, target) : Effect.map(Effect.findFirst(names, visible), Option.isSome);
      };
      yield* Layer.build(McpServer.visibility(({ method, target }) => shown(method, target), { global: true }));
      yield* McpServer.registerResource({ uri: alwaysHidden, name: "hidden", content: Effect.succeed("") });
      if (front.added !== undefined) yield* front.added.register;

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
            if (definition.view !== undefined) readable.set(name, new Map(readable.get(name)).set(uriOf(definition.view), definition.view));
            if (registered.get(name) === definition) continue;
            yield* registry.addTool(yield* registrationOf(registry, front.dispatcher, report, calls, definition));
            registered.set(name, definition);
            retired.delete(name);
            if (definition.view !== undefined) yield* offer(definition.view);
            changed = true;
          }
          for (const name of registered.keys()) {
            const retire = !tools.has(name);
            if (retire === retired.has(name)) continue;
            if (retire) {
              retired.add(name);
              readable.delete(name);
            } else retired.delete(name);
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

type Listening = { readonly scope: Scope.Closeable; updates: Updates | undefined };

type Live = { readonly finite: boolean; readonly asking: Asking | undefined; readonly listening: Listening | undefined };

const keyOf = (id: typeof RequestId.Type) => JSON.stringify(id);

type Opening = { readonly listens: Listens; readonly scope: Scope.Scope; readonly refused: (message: string) => Effect.Effect<void>; readonly passed: (line: Uint8Array) => Effect.Effect<unknown> };

const admission = (report: Report, calls: Calls, used: (name: Option.Option<string>) => Effect.Effect<void>, opening: Opening | undefined) =>
  Effect.gen(function* () {
    const slots = yield* Semaphore.make(maxOpenRequests);
    const live = new Map<string, Live>();
    const release = (key: string, entry: Live | undefined) =>
      Effect.suspend(() => {
        if (entry === undefined || live.get(key) !== entry) return Effect.void;
        live.delete(key);
        entry.asking?.answered();
        return Effect.andThen(entry.finite ? slots.release(1) : Effect.void, entry.listening === undefined ? Effect.void : Scope.close(entry.listening.scope, Exit.void));
      });
    const listening = (id: typeof RequestId.Type, line: Uint8Array, uris: ReadonlyArray<string>, { listens, scope, refused, passed }: Opening) =>
      Effect.gen(function* () {
        const own: Listening = { scope: yield* Scope.fork(scope), updates: undefined };
        const key = keyOf(id);
        const entry: Live = { finite: false, asking: undefined, listening: own };
        live.set(key, entry);
        const opened = Effect.gen(function* () {
          const answer = yield* Scope.provide(listens({ subscription: String(id), uris }), own.scope);
          if (live.get(key) !== entry) return;
          if (Result.isFailure(answer)) {
            const { message, data } = answer.failure;
            return yield* refused(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: invalidParams, message, data } })}\n`);
          }
          own.updates = answer.success;
          yield* passed(line);
        });
        yield* Effect.forkIn(opened, scope);
      });
    const passed = Result.succeed;
    const admit = (line: Uint8Array): Effect.Effect<Result.Result<Uint8Array, void>> =>
      Option.match(envelopeOf(line), {
        onNone: () => Effect.succeed(passed(line)),
        onSome: ({ id, method, params }) => {
          if (method === "notifications/cancelled" && params?.requestId !== undefined) {
            const key = keyOf(params.requestId);
            const entry = live.get(key);
            entry?.asking?.cancelled();
            return Effect.as(release(key, entry), passed(line));
          }
          if (method === undefined || id === undefined || id === null) return Effect.succeed(passed(line));
          const key = keyOf(id);
          if (live.has(key)) return Effect.as(report(said`Dropped a request with a live id.`), Result.failVoid);
          const text = decoder.decode(line);
          const uris = opening === undefined || !openEndedMethods.has(method) ? [] : urisIn(text);
          if (opening !== undefined && uris.length > 0) return Effect.as(Effect.andThen(used(nameOf(params)), listening(id, line, uris, opening)), Result.failVoid);
          const asking = calls.ask(text);
          const entry: Live = { finite: !openEndedMethods.has(method), asking, listening: undefined };
          return (entry.finite ? slots.take(1) : Effect.void).pipe(Effect.andThen(Effect.sync(() => live.set(key, entry))), Effect.andThen(used(nameOf(params))), Effect.as(passed(asking === undefined ? line : encoder.encode(asking.line))));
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
    const calling = () => [...live.values()].some(({ finite }) => finite);
    const updatesOf = (subscription: typeof RequestId.Type) => live.get(keyOf(subscription))?.listening?.updates;
    const ended = (subscription: typeof RequestId.Type) => Effect.suspend(() => release(keyOf(subscription), live.get(keyOf(subscription))));
    return { admit, answered, calling, updatesOf, ended };
  });

const serverOf = (front: Front, id: string, report: Report, calls?: Calls) => ({ ...front.identity, protocols, extensions: { [uiExtension]: {} }, registrations: follower(front, id, report, calls) });

const reportOf = (front: Front): Report => (error) => Effect.ignore(Effect.try(() => front.onError?.(error)));

const clientsOf = (front: Front) => {
  let reported: { readonly name: Option.Option<string>; readonly at: number } | undefined;
  const onClient = front.onClient ?? (() => Effect.void);
  return (name: Option.Option<string>) =>
    Effect.suspend(() => {
      const at = Date.now();
      const known = Option.orElse(name, () => reported?.name ?? Option.none());
      if (reported !== undefined && Option.getOrUndefined(known) === Option.getOrUndefined(reported.name) && at - reported.at < useInterval) return Effect.void;
      reported = { name: known, at };
      return onClient(name);
    });
};

const connectionLayer = (front: Front, stdio: Stdio.Stdio, id: string, report: Report, calls: Calls) =>
  Layer.fresh(McpServer.layerStdio(serverOf(front, id, report, calls))).pipe(Layer.provide(Layer.succeed(Stdio.Stdio, stdio)));

export const openConnection = (front: Front, streams: ByteStreams): Effect.Effect<Connection, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const id = crypto.randomUUID();
    const report = reportOf(front);
    const calls = callsOf();
    yield* Effect.addFinalizer(() => Effect.sync(calls.dropped));
    const admitted = yield* Queue.unbounded<Uint8Array>();
    const opening: Opening | undefined = front.listens === undefined ? undefined : { listens: front.listens, scope, refused: (message) => write(message), passed: (line) => Queue.offer(admitted, line) };
    const { admit, answered, calling, updatesOf, ended: listenEnded } = yield* admission(report, calls, clientsOf(front), opening);
    const ended = yield* Deferred.make<void>();
    const writer = yield* Effect.acquireRelease(
      Effect.sync(() => streams.writable.getWriter()),
      (writer) => Effect.sync(() => writer.releaseLock()),
    );
    let broken = false;
    let inputEnded = false;
    const end = Deferred.succeed(ended, undefined);
    const write = (chunk: Uint8Array | string): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (broken) return Effect.void;
        const message = typeof chunk === "string" ? chunk : decoder.decode(chunk);
        const notice = opening === undefined ? undefined : noticeIn(message);
        const updates = notice === undefined ? undefined : updatesOf(notice.subscription);
        const owned = notice?._tag === "Updated" && updates?.owns(notice.uri) === true ? { update: updates.taken(notice.uri) } : undefined;
        if (owned !== undefined && owned.update === undefined) return Effect.void;
        const taken = calls.taken(message, owned?.update);
        if (taken === undefined) return Effect.void;
        const noticed = notice?._tag === "Cancelled" ? listenEnded(notice.subscription) : notice?._tag === "Acknowledged" ? (updates?.acknowledged ?? Effect.void) : Effect.void;
        return Effect.tryPromise({ try: () => writer.write(taken.bytes), catch: (cause) => new WriteFailed({ error: toError(cause) }) }).pipe(
          Effect.andThen(answered(taken.text)),
          Effect.andThen(noticed),
          Effect.catch(({ error }) =>
            Effect.suspend(() => {
              broken = true;
              return Effect.andThen(inputEnded && !calling() ? Effect.void : report(error), end);
            }),
          ),
        );
      });
    const asked = lines(Stream.fromReadableStream({ evaluate: () => streams.readable, onError: toError })).pipe(
      Stream.filterMapEffect(admit),
      Stream.catch((error) => Stream.fromEffectDrain(report(error instanceof LineTooLong ? said`A line is longer than ${error.limit} bytes.` : error))),
      Stream.ensuring(Effect.sync(() => (inputEnded = true))),
    );
    const stdin = opening === undefined ? asked : Stream.merge(asked, Stream.fromQueue(admitted), { haltStrategy: "left" });
    const stdio = Stdio.make({ args: Effect.succeed([]), stdin, stdout: () => Sink.forEach(write), stderr: () => Sink.drain });
    const registry = yield* Deferred.make<Registry>();
    const server = yield* Effect.forkIn(
      Layer.buildWithScope(connectionLayer(front, stdio, id, report, calls), scope).pipe(
        Effect.flatMap((context) => Deferred.succeed(registry, Context.get(context, McpServer.McpServer))),
        Effect.andThen(Effect.never),
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : report(toError(Cause.squash(cause))))),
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

export type HttpFace = Effect.Effect<HttpServerResponse.HttpServerResponse, HttpServerError.HttpServerError, Scope.Scope | HttpServerRequest.HttpServerRequest>;

export const mcpPath = "/mcp" as const;

export const withoutStore = HttpServerResponse.setHeader("cache-control", "no-store");

const invalidParams = -32602;

const httpOptionsOf = (front: Front, allowedOrigins: ReadonlyArray<string>) => ({ ...serverOf(front, crypto.randomUUID(), reportOf(front)), path: mcpPath, allowedOrigins });

export type HttpLayer = (options: ReturnType<typeof httpOptionsOf>) => Layer.Layer<McpServer.McpServer, Cause.IllegalArgumentError, HttpRouter.HttpRouter>;

const checkedMetadata = (handler: HttpFace, used: (name: Option.Option<string>) => Effect.Effect<void>, scope: Scope.Scope): HttpFace =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const envelope = request.method === "POST" ? envelopeOf(yield* request.text) : Option.none();
    if (Option.isNone(envelope)) return yield* handler;
    const { id, method, params } = envelope.value;
    if (method === undefined || id === undefined || id === null) return yield* handler;
    yield* Effect.forkIn(used(nameOf(params)), scope);
    const metadata = yield* Effect.exit(McpProtocol.v2026_07_28.runtime.profileFromRequestMetadata(params?._meta));
    const response = yield* handler;
    if (Exit.isSuccess(metadata) || response.status !== 200) return response;
    return HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id, error: { code: invalidParams, message: "The metadata of the request is invalid" } }, { status: 400 });
  });

export const openHttp = (front: Front, allowedOrigins: ReadonlyArray<string> = [], layerHttp: HttpLayer = McpServer.layerHttp): Effect.Effect<HttpFace, never, Scope.Scope> =>
  Effect.gen(function* () {
    const handler = yield* Effect.orDie(HttpRouter.toHttpEffect(Layer.fresh(layerHttp(httpOptionsOf(front, allowedOrigins)))));
    return Effect.map(checkedMetadata(handler, clientsOf(front), yield* Effect.scope), withoutStore);
  });

export const refusedRequest = (request: string, refusal: Refusal) => ({ jsonrpc: "2.0", id: Option.getOrUndefined(envelopeOf(request))?.id ?? null, error: { code: invalidParams, ...refusal } });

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
                : Effect.promise(() => writer.write(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id, error: method === "server/discover" ? methodNotFound : { code: invalidParams, ...refusal } })}\n`)).catch(() => undefined)),
          }),
        ),
        Effect.ignore,
      );
    }),
  );

export const serveConnection = (front: Front, streams: ByteStreams): Effect.Effect<void> =>
  Effect.scoped(Effect.flatMap(openConnection(front, streams), (connection) => connection.ended));
