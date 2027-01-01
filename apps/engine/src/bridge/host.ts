import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import { type Capabilities, chatOperationEntities, ChatOperation } from "@ownmcp.dev/bridge-sdk/capabilities";
import { type Connection, ThreadInfo } from "@ownmcp.dev/bridge-sdk/connect";
import { Direction, HistoryAnswer, HistoryRequestId, KnownMessage, More } from "@ownmcp.dev/bridge-sdk/history";
import { Coverage, MessageId, PersonId, Position, type ThreadAddress, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { Mention, Message, ReplyTo } from "@ownmcp.dev/bridge-sdk/message";
import { type WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { type Cooldown, type ExecutorFailure, type ExecutorLease, type Host, OriginDenied, ProofFailed, ReplyLost, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Admitted } from "@ownmcp.dev/core/journal";
import { Cause, Clock, Context, Effect, Option, Schema, type Scope } from "effect";
import { deniedBeforeCall, type Health, readFailureOf, writtenOf } from "./outcomes.ts";
import { type Reconciled, reconciled } from "./reconcile.ts";

export type BridgeConnections = {
  readonly connection: (account: string) => Effect.Effect<Connection, SessionUnavailable, Scope.Scope>;
  readonly busy: (account: string) => Cooldown | undefined;
  readonly health: (account: string) => Effect.Effect<Health | undefined>;
};

export const noConnections: BridgeConnections = { connection: (account) => Effect.fail(new SessionUnavailable({ account })), busy: () => undefined, health: () => Effect.succeed(undefined) };

export const BridgeConnections = Context.Reference<BridgeConnections>("ownmcp/engine/BridgeConnections", { defaultValue: () => noConnections });

const chatEffects = { history: "read", fetchMessage: "read", getThread: "read", findPost: "read", post: "write", edit: "write", delete: "write" } as const satisfies Partial<Record<ChatOperation, "read" | "write">>;

type ToolOperation = keyof typeof chatEffects;

const isToolOperation = (operation: string): operation is ToolOperation => Object.hasOwn(chatEffects, operation);

const isChatOperation = Schema.is(ChatOperation);

export const effectIn = ({ descriptor, messaging, operations }: Capabilities, operation: string): "read" | "write" | undefined => {
  if (!isChatOperation(operation)) return operations.find(({ name }) => name === operation)?.effect;
  if (!isToolOperation(operation) || !descriptor.capabilities.includes(operation)) return undefined;
  const effect = chatEffects[operation];
  return effect === "read" || messaging.some(({ capability }) => capability === "messaging.send") ? effect : undefined;
};

export const entitiesIn = ({ operations }: Capabilities, operation: string): ReadonlyArray<string> =>
  isChatOperation(operation) ? chatOperationEntities[operation] : operations.flatMap((own) => (own.effect === "read" && own.name === operation ? own.entities : []));

const inThread = { thread: ThreadId };

const Content = Schema.Struct({ text: Schema.String, mentions: Schema.optionalKey(Schema.Array(Mention)), replyTo: Schema.optionalKey(ReplyTo) });

const Inputs = {
  history: Schema.Struct({ ...inThread, direction: Direction, from: Schema.optionalKey(Schema.Union([Position, KnownMessage])), limit: Schema.Int.check(Schema.isGreaterThan(0)) }),
  fetchMessage: Schema.Struct({ ...inThread, messageId: MessageId }),
  getThread: Schema.Struct(inThread),
  findPost: Schema.Struct({ request: WriteRequestId }),
  post: Schema.Struct({ ...inThread, content: Content }),
  edit: Schema.Struct({ ...inThread, messageId: MessageId, content: Content }),
  delete: Schema.Struct({ ...inThread, messageId: MessageId, authorId: Schema.NullOr(PersonId), isSelf: Schema.NullOr(Schema.Boolean), scope: Schema.Literals(["self", "everyone"]) }),
} as const satisfies Record<ToolOperation, Schema.Top>;

export const ShownHistory = Schema.Struct({ rows: Schema.Array(Message), more: Schema.optionalKey(More), reached: Schema.optionalKey(Position), coverage: Schema.optionalKey(Coverage), later: Schema.optionalKey(Schema.Literal(true)) });

const shownHistory = (answer: HistoryAnswer): typeof ShownHistory.Type => {
  if (answer._tag === "Pending") return { rows: [], later: true };
  const { _tag, ...page } = answer;
  return page;
};

const decoded = <A>(schema: Schema.Codec<A, unknown>, input: Schema.Json) => Schema.decodeUnknownOption(Schema.toCodecJson(schema), { onExcessProperty: "error" })(input);

const jsonOf = <A>(schema: Schema.Codec<A, unknown>) => Schema.encodeUnknownEffect(Schema.toCodecJson(schema));

const isJson = Schema.is(Schema.Json);

const isHistory = Schema.is(HistoryAnswer);

const foundIn = (answer: Reconciled): Effect.Effect<Schema.Json, unknown> => {
  switch (answer._tag) {
    case "Found":
      return Effect.succeed(answer.value);
    case "NotFound":
      return Effect.succeed(null);
    case "Failed":
      return Effect.fail(answer.error);
  }
};

type AddressOf = (thread: ThreadId) => ThreadAddress;

type Reading = (connection: Connection, addressOf: AddressOf, account: string) => Effect.Effect<unknown, unknown> | undefined;

type Writing = (connection: Connection, addressOf: AddressOf, id: WriteRequestId) => Effect.Effect<WriteOutcome> | undefined;

const ownIn = ({ operations = {} }: Connection, operation: string) => (Object.hasOwn(operations, operation) ? operations[operation] : undefined);

const isHeld = (connection: Connection, operation: string, effect: "read" | "write") => (isToolOperation(operation) ? connection[operation] !== undefined : ownIn(connection, operation)?.effect === effect);

const readingOf = (operation: string, input: Schema.Json): Option.Option<Reading> => {
  switch (operation) {
    case "history":
      return Option.map(decoded(Inputs.history, input), ({ thread, ...asked }) => (connection, addressOf) =>
        connection.history?.({ ...asked, id: HistoryRequestId.make(crypto.randomUUID()), thread: addressOf(thread) }).pipe(
          Effect.filterOrFail(isHistory, () => "unreadable"),
          Effect.flatMap((answer) => jsonOf(ShownHistory)(shownHistory(answer))),
        ),
      );
    case "fetchMessage":
      return Option.map(decoded(Inputs.fetchMessage, input), ({ thread, messageId }) => (connection, addressOf) => connection.fetchMessage?.(addressOf(thread), messageId).pipe(Effect.flatMap(jsonOf(Message))));
    case "getThread":
      return Option.map(decoded(Inputs.getThread, input), ({ thread }) => (connection, addressOf) => connection.getThread?.(addressOf(thread)).pipe(Effect.flatMap(jsonOf(ThreadInfo))));
    case "findPost":
      return Option.map(decoded(Inputs.findPost, input), ({ request }) => (connection, _, account) => connection.findPost?.(request).pipe(Effect.result, Effect.flatMap((answer) => foundIn(reconciled({ request, account }, answer)))));
    default:
      return Option.some((connection) => {
        const own = ownIn(connection, operation);
        return own?.effect === "read" ? own.run(input) : undefined;
      });
  }
};

const writingOf = (operation: string, input: Schema.Json): Option.Option<Writing> => {
  switch (operation) {
    case "post":
      return Option.map(decoded(Inputs.post, input), ({ thread, content }) => (connection, addressOf, id) => connection.post?.({ id, thread: addressOf(thread), content }));
    case "edit":
      return Option.map(decoded(Inputs.edit, input), ({ thread, ...asked }) => (connection, addressOf, id) => connection.edit?.({ ...asked, id, thread: addressOf(thread) }));
    case "delete":
      return Option.map(decoded(Inputs.delete, input), ({ thread, ...asked }) => (connection, addressOf, id) => connection.delete?.({ ...asked, id, thread: addressOf(thread) }));
    default:
      return Option.some((connection, _, id) => {
        const own = ownIn(connection, operation);
        return own?.effect === "write" ? own.run(input, id) : undefined;
      });
  }
};

const errorIn = (cause: Cause.Cause<unknown>) => (Cause.hasDies(cause) || Cause.hasInterrupts(cause) ? undefined : Option.getOrUndefined(Cause.findErrorOption(cause)));

export const bridgeHost = ({ capabilities }: Pick<Bridge, "capabilities">, health: BridgeConnections["health"], connection: Connection): Host => {
  const addressIn = (account: string): AddressOf => (id) => ({ platform: capabilities.descriptor.platform, account, id });
  const callable = <A>(operation: string, effect: "read" | "write", call: Option.Option<A>) => (effectIn(capabilities, operation) === effect && isHeld(connection, operation, effect) ? call : Option.none<A>());
  return {
    read: ({ operation, input, account, unpaused }) =>
      Effect.gen(function* () {
        const reading = callable(operation, "read", readingOf(operation, input));
        if (Option.isNone(reading)) return yield* new ProofFailed({ failure: deniedBeforeCall(operation) });
        yield* unpaused;
        return yield* Effect.suspend(() => reading.value(connection, addressIn(account), account) ?? Effect.succeed(undefined)).pipe(
          Effect.filterOrFail(isJson, () => "unreadable"),
          Effect.catchCause((cause) => Effect.flatMap(Clock.currentTimeMillis, (now): Effect.Effect<never, ExecutorFailure> => Effect.fail(readFailureOf(errorIn(cause), { operation, account, now })))),
        );
      }),
    write: ({ operation, input, account, notAfter }) =>
      Effect.gen(function* () {
        const { claim } = yield* Admitted;
        const writing = callable(operation, "write", writingOf(operation, input));
        if (Option.isNone(writing)) return yield* deniedBeforeCall(operation);
        const before = yield* health(account);
        if ((yield* Clock.currentTimeMillis) > notAfter) return yield* new ReplyLost({ operation });
        const outcome = yield* Effect.suspend(() => writing.value(connection, addressIn(account), WriteRequestId.make(claim)) ?? Effect.succeed(undefined)).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
        const after = yield* health(account);
        const now = yield* Clock.currentTimeMillis;
        return yield* Effect.fromResult(writtenOf(outcome, claim, { operation, account, now }, { before, after }));
      }),
  };
};

const offSite = ({ operation }: { readonly operation: string }) => Effect.fail(new OriginDenied({ operation }));

export const bridgeLease = (bridge: Pick<Bridge, "capabilities">, { connection, health }: Pick<BridgeConnections, "connection" | "health">, account: string): ExecutorLease["Service"] => ({
  acquire: () => Effect.map(connection(account), (connected) => ({ prepare: offSite, read: offSite, write: offSite, host: bridgeHost(bridge, health, connected) })),
});
