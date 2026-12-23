import { type Face, faceHeader } from "@ownmcp/contracts/device-activity";
import { type CatalogError, invalidInput } from "@ownmcp/contracts/errors";
import { Context, Effect, Exit, Layer, Option, Result, Schedule, Schema, Scope } from "effect";
import { Rpc, RpcClient, RpcClientError, RpcGroup, type RpcMessage, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { type ActionName, actions, type Declared, type Input, type Output } from "./registry.ts";

export type Client = { readonly [A in ActionName]: (input: Input<A>) => Effect.Effect<Output<A>, CatalogError> };

const lost: CatalogError = { _tag: "OutcomeUnknown" };

const outsideSchema = new RpcClientError.RpcClientError({ reason: new RpcClientError.RpcClientDefect({ message: "A reply is outside the schema of its method.", cause: undefined }) });

export type Methods = Map<string, string>;

export type Connection = { readonly methods?: Methods; readonly face?: Face | undefined };

class Call extends Context.Service<Call, Scope.Scope>()("ownmcp/actions/Call") {}

const onWire = (rpc: Declared) => Rpc.make(rpc._tag, { payload: rpc.payloadSchema, success: rpc.successSchema, error: rpc.errorSchema }).annotateMerge(rpc.annotations);

type Wire = ReturnType<typeof onWire>;

const wireOf = <Rpcs extends Declared>(group: RpcGroup.RpcGroup<Rpcs>) => RpcGroup.make(...[...group.requests.values()].map(onWire));

const outcomeLost = (group: RpcGroup.RpcGroup<Wire>, methods: Methods, close: Effect.Effect<void>) => (protocol: RpcClient.Protocol["Service"]): RpcClient.Protocol["Service"] => {
  const fits = (message: RpcMessage.ResponseExitEncoded) => {
    const rpc = group.requests.get(methods.get(String(message.requestId)) ?? "");
    return rpc === undefined || Exit.isSuccess(Schema.decodeUnknownExit(protocol.codecFor(Rpc.exitSchema(rpc)), Context.get(rpc.annotations, Rpc.ParseOptions))(message.exit));
  };
  const remember = (request: RpcMessage.RequestEncoded) =>
    Effect.flatMap(
      Effect.serviceOption(Call),
      Option.match({
        onNone: () => Effect.void,
        onSome: (call) => Effect.uninterruptible(Effect.andThen(Effect.sync(() => methods.set(String(request.id), request.tag)), Scope.addFinalizer(call, Effect.sync(() => methods.delete(String(request.id)))))),
      }),
    );
  let lost = false;
  const lose = Effect.andThen(
    Effect.sync(() => {
      lost = true;
    }),
    close,
  );
  return {
    ...protocol,
    run: (clientId, deliver) => protocol.run(clientId, (message) => (message._tag === "Exit" && !fits(message) ? Effect.andThen(lose, deliver({ _tag: "ClientProtocolError", error: outsideSchema })) : deliver(message))),
    send: (clientId, request, transferables) =>
      request._tag === "Request" ? Effect.suspend(() => (lost ? Effect.fail(outsideSchema) : Effect.andThen(remember(request), protocol.send(clientId, request, transferables)))) : protocol.send(clientId, request, transferables),
  };
};

const layerProtocol = (group: RpcGroup.RpcGroup<Wire>, methods: Methods) =>
  Layer.effect(RpcClient.Protocol)(
    Effect.gen(function* () {
      const writer = yield* (yield* Socket.Socket).writer;
      const protocol = yield* RpcClient.makeProtocolSocket({ retryPolicy: Schedule.recurs(0) });
      return outcomeLost(group, methods, Effect.ignore(writer.write(new Socket.CloseEvent())))(protocol);
    }),
  ).pipe(Layer.provide(RpcSerialization.layerNdjson));

const strict = { onExcessProperty: "error" } as const;

const unknownOutcome = (call: Effect.Effect<unknown, CatalogError | RpcClientError.RpcClientError>): Effect.Effect<unknown, CatalogError> =>
  Effect.scoped(Effect.flatMap(Effect.scope, (scope) => Effect.provideService(call, Call, scope))).pipe(
    Effect.catchTag("RpcClientError", () => Effect.fail(lost)),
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
        onSuccess: (payload) => unknownOutcome(client(rpc._tag, payload, { headers })),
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
