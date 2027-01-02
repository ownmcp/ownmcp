import { type Face, faceHeader } from "@ownmcp.dev/contracts/device-activity";
import { type CatalogError, invalidInput } from "@ownmcp.dev/contracts/errors";
import { Context, Effect, Latch, Layer, Option, Predicate, Result, Schedule, Schema, Scope } from "effect";
import { Rpc, RpcClient, type RpcClientError, RpcGroup, type RpcMessage, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { inItsOwnFiber } from "./own-fiber.ts";
import { type ActionName, actions, type Declared, effectOf, type Input, type Output } from "./registry.ts";

export type Client = { readonly [A in ActionName]: (input: Input<A>) => Effect.Effect<Output<A>, CatalogError> };

const lost: CatalogError = { _tag: "OutcomeUnknown" };

const unreadable: CatalogError = { _tag: "AnswerUnreadable" };

const stopped: CatalogError = { _tag: "EngineStopped" };

export type Methods = Map<string, string>;

export type Connection = { readonly methods?: Methods; readonly face?: Face | undefined };

class Call extends Context.Service<Call, Scope.Scope>()("ownmcp/actions/Call") {}

const onWire = (rpc: Declared) => Rpc.make(rpc._tag, { payload: rpc.payloadSchema, success: rpc.successSchema, error: rpc.errorSchema }).annotateMerge(rpc.annotations);

type Wire = ReturnType<typeof onWire>;

const wireOf = <Rpcs extends Declared>(group: RpcGroup.RpcGroup<Rpcs>) => RpcGroup.make(...[...group.requests.values()].map(onWire));

const strict = { onExcessProperty: "error" } as const;

const tolerant = { onExcessProperty: "ignore" } as const;

const unknownFields = (sent: unknown, known: unknown): ReadonlyArray<string> => {
  if (Array.isArray(sent) && Array.isArray(known)) return sent.flatMap((entry, index) => unknownFields(entry, known[index]));
  if (!Predicate.isObject(sent) || !Predicate.isObject(known)) return [];
  return Object.entries(sent).flatMap(([name, value]) => (Object.hasOwn(known, name) ? unknownFields(value, known[name]) : [name]));
};

const isRead = (rpc: Wire) => effectOf(rpc) === "read";

const unanswered = (rpc: Wire) => (isRead(rpc) ? stopped : lost);

const failedWith = (message: RpcMessage.ResponseExitEncoded, error: CatalogError): RpcMessage.ResponseExitEncoded => ({ ...message, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] } });

const isInterrupted = ({ exit }: RpcMessage.ResponseExitEncoded) => exit._tag === "Failure" && exit.cause.length > 0 && exit.cause.every(({ _tag }) => _tag === "Interrupt");

const readable = (group: RpcGroup.RpcGroup<Wire>, methods: Methods) => (protocol: RpcClient.Protocol["Service"]): RpcClient.Protocol["Service"] => {
  const listening = Latch.makeUnsafe();
  const read = (message: RpcMessage.ResponseExitEncoded): Effect.Effect<RpcMessage.ResponseExitEncoded> => {
    const rpc = group.requests.get(methods.get(String(message.requestId)) ?? "");
    if (rpc === undefined) return Effect.succeed(message);
    if (isInterrupted(message)) return Effect.succeed(failedWith(message, unanswered(rpc)));
    const codec = protocol.codecFor(Rpc.exitSchema(rpc));
    if (Result.isSuccess(Schema.decodeUnknownResult(codec, strict)(message.exit))) return Effect.succeed(message);
    return Result.match(Result.flatMap(Schema.decodeUnknownResult(codec, tolerant)(message.exit), Schema.encodeUnknownResult(codec)), {
      onFailure: () => Effect.as(Effect.logWarning(`This copy of OwnMCP cannot read the answer of ${rpc._tag}.`), failedWith(message, isRead(rpc) ? unreadable : lost)),
      onSuccess: (exit) =>
        Effect.as(Effect.logWarning(`This copy of OwnMCP does not know these fields in the answer of ${rpc._tag}: ${[...new Set(unknownFields(message.exit, exit))].join(", ")}.`), { ...message, exit: exit as RpcMessage.ResponseExitEncoded["exit"] }),
    });
  };
  const remember = (request: RpcMessage.RequestEncoded) =>
    Effect.flatMap(
      Effect.serviceOption(Call),
      Option.match({
        onNone: () => Effect.void,
        onSome: (call) => Effect.uninterruptible(Effect.andThen(Effect.sync(() => methods.set(String(request.id), request.tag)), Scope.addFinalizer(call, Effect.sync(() => methods.delete(String(request.id)))))),
      }),
    );
  return {
    ...protocol,
    run: (clientId, deliver) => Effect.andThen(listening.open, protocol.run(clientId, (message) => (message._tag === "Exit" ? Effect.flatMap(read(message), deliver) : deliver(message)))),
    send: (clientId, request, transferables) => (request._tag === "Request" ? listening.whenOpen(Effect.andThen(remember(request), Effect.suspend(() => protocol.send(clientId, request, transferables)))) : protocol.send(clientId, request, transferables)),
  };
};

const layerProtocol = (group: RpcGroup.RpcGroup<Wire>, methods: Methods) =>
  Layer.effect(RpcClient.Protocol)(Effect.map(RpcClient.makeProtocolSocket({ pingTimeout: "30 seconds", retryPolicy: Schedule.recurs(0) }), readable(group, methods))).pipe(Layer.provide(RpcSerialization.layerNdjson));

const answered = (rpc: Wire, call: Effect.Effect<unknown, CatalogError | RpcClientError.RpcClientError>): Effect.Effect<unknown, CatalogError> =>
  Effect.scoped(Effect.flatMap(Effect.scope, (scope) => inItsOwnFiber(Effect.provideService(call, Call, scope)))).pipe(
    Effect.catchTag("RpcClientError", () => Effect.fail(unanswered(rpc))),
    Effect.catchDefect(() => Effect.fail(lost)),
  );

const makeMethods = (group: RpcGroup.RpcGroup<Wire>, face: Face | undefined) =>
  Effect.gen(function* () {
  const client = yield* RpcClient.make(group, { flatten: true });
  const headers = face === undefined ? {} : { [faceHeader]: face };
  const method = (rpc: Wire) => {
    const check = Schema.decodeUnknownResult(Schema.toType(rpc.payloadSchema), strict);
    return (input: unknown): Effect.Effect<unknown, CatalogError> =>
      Result.match(check(input), {
        onFailure: (issue) => Effect.fail(invalidInput(issue)),
        onSuccess: (payload) => answered(rpc, client(rpc._tag, payload, { headers })),
      });
  };
  return new Map<string, (input: unknown) => Effect.Effect<unknown, CatalogError>>([...group.requests.values()].map((rpc) => [rpc._tag, method(rpc)]));
});

const makeClient = (face: Face | undefined) => Effect.map(makeMethods(wireOf(actions), face), (methods) => Object.fromEntries(methods) as Client);

export type Caller = (name: string, input: unknown) => Effect.Effect<unknown, CatalogError>;

const makeCaller = (group: RpcGroup.RpcGroup<Wire>) => (face: Face | undefined) =>
  Effect.map(
  makeMethods(group, face),
  (methods): Caller =>
    (name, input) =>
      methods.get(name)?.(input) ?? Effect.fail({ _tag: "InputInvalid", details: [{ origin: "core", text: "No action has this name." }, { origin: "caller", text: name }], paths: [] }),
);

const built = <A>(group: RpcGroup.RpcGroup<Wire>, make: (face: Face | undefined) => Effect.Effect<A, never, RpcClient.Protocol | Scope.Scope>) => (socket: Socket.Socket, { methods = new Map(), face }: Connection) =>
  Effect.flatMap(Layer.build(Layer.provide(layerProtocol(group, methods), Layer.succeed(Socket.Socket)(socket))), (context) => Effect.provide(make(face), context));

export const connect = (socket: Socket.Socket, connection: Connection = {}) => built(wireOf(actions), makeClient)(socket, connection);

export const connectCaller = <Rpcs extends Declared>(group: RpcGroup.RpcGroup<Rpcs>) => (socket: Socket.Socket, connection: Connection = {}) => built(wireOf(group), makeCaller(wireOf(group)))(socket, connection);
