import type { CatalogError } from "@ownmcp/contracts/errors";
import { Context, Effect, Exit, Layer, Option, Result, Schedule, Schema, Scope } from "effect";
import { Rpc, RpcClient, RpcClientError, type RpcMessage, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { type ActionName, type Actions, actions, type Input, type Output } from "./registry.ts";

export type Client = { readonly [A in ActionName]: (input: Input<A>) => Effect.Effect<Output<A>, CatalogError> };

const lost: CatalogError = { _tag: "OutcomeUnknown" };

const outsideSchema = new RpcClientError.RpcClientError({ reason: new RpcClientError.RpcClientDefect({ message: "A reply is outside the schema of its method.", cause: undefined }) });

export type Methods = Map<string, string>;

class Call extends Context.Service<Call, Scope.Scope>()("ownmcp/actions/Call") {}

const outcomeLost = (methods: Methods) => (protocol: RpcClient.Protocol["Service"]): RpcClient.Protocol["Service"] => {
  const fits = (message: RpcMessage.ResponseExitEncoded) => {
    const rpc = actions.requests.get(methods.get(String(message.requestId)) ?? "");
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
  return {
    ...protocol,
    run: (clientId, deliver) => protocol.run(clientId, (message) => (message._tag === "Exit" && !fits(message) ? deliver({ _tag: "ClientProtocolError", error: outsideSchema }) : deliver(message))),
    send: (clientId, request, transferables) => (request._tag === "Request" ? Effect.andThen(remember(request), protocol.send(clientId, request, transferables)) : protocol.send(clientId, request, transferables)),
  };
};

const layerProtocol = (methods: Methods) =>
  Layer.effect(RpcClient.Protocol)(Effect.map(RpcClient.makeProtocolSocket({ retryPolicy: Schedule.recurs(0) }), outcomeLost(methods))).pipe(Layer.provide(RpcSerialization.layerNdjson));

const strict = { onExcessProperty: "error" } as const;

const unknownOutcome = (call: Effect.Effect<unknown, CatalogError | RpcClientError.RpcClientError>): Effect.Effect<unknown, CatalogError> =>
  Effect.scoped(Effect.flatMap(Effect.scope, (scope) => Effect.provideService(call, Call, scope))).pipe(
    Effect.catchTag("RpcClientError", () => Effect.fail(lost)),
    Effect.catchDefect(() => Effect.fail(lost)),
  );

const makeMethods = Effect.gen(function* () {
  const client = yield* RpcClient.make(actions, { flatten: true });
  const method = (rpc: Actions) => {
    const check = Schema.decodeUnknownResult(Schema.toType(rpc.payloadSchema), strict);
    return (input: unknown): Effect.Effect<unknown, CatalogError> =>
      Result.match(check(input), {
        onFailure: (issue) => Effect.fail<CatalogError>({ _tag: "InputInvalid", message: issue.message }),
        onSuccess: (payload) => unknownOutcome(client(rpc._tag, payload)),
      });
  };
  return new Map<string, (input: unknown) => Effect.Effect<unknown, CatalogError>>([...actions.requests.values()].map((rpc) => [rpc._tag, method(rpc)]));
});

const makeClient = Effect.map(makeMethods, (methods) => Object.fromEntries(methods) as Client);

export type Caller = (name: string, input: unknown) => Effect.Effect<unknown, CatalogError>;

const makeCaller = Effect.map(
  makeMethods,
  (methods): Caller =>
    (name, input) =>
      methods.get(name)?.(input) ?? Effect.fail({ _tag: "InputInvalid", message: `No action is named ${name}.` }),
);

const built = <A>(make: Effect.Effect<A, never, RpcClient.Protocol | Scope.Scope>) => (socket: Socket.Socket, methods: Methods) =>
  Effect.flatMap(Layer.build(Layer.provide(layerProtocol(methods), Layer.succeed(Socket.Socket)(socket))), (context) => Effect.provide(make, context));

export const connect = (socket: Socket.Socket, methods: Methods = new Map()) => built(makeClient)(socket, methods);

export const connectCaller = (socket: Socket.Socket, methods: Methods = new Map()) => built(makeCaller)(socket, methods);
