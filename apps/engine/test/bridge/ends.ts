import { ChatError } from "@ownmcp.dev/bridge-sdk";
import type { Connection } from "@ownmcp.dev/bridge-sdk/connect";
import type { WriteOutcome } from "@ownmcp.dev/bridge-sdk/post";
import { ExecutorLease, type HostedExecutor, type HostWriteFailure, fixedLease, Rejected, ReplyLost, SessionExecutor, Throttled } from "@ownmcp.dev/core/executor";
import { Admitted, type Journal } from "@ownmcp.dev/core/journal";
import { type Dispatcher, makeSession, type Session, type SessionBound, settingsOf, type WriteOperation } from "@ownmcp.dev/core/kernel";
import { DateTime, Deferred, Duration, Effect, Schema, Stream } from "effect";
import { makeSession as makeRecipeSession, type WriteBinding } from "../../../../packages/core/dispatcher.ts";
import { fencedBy, grantedFor, limitsOf, always, send, session, writeBinding } from "../../../../packages/core/test/dispatch.ts";
import { start } from "../../../../packages/core/test/journal-store.ts";
import { makeOrigin, ok } from "../../../../packages/core/test/origin.ts";
import type { Enrolled } from "../../src/accounts.ts";
import type { Provider } from "../../src/offered.ts";
import type { Health } from "../../src/bridge/outcomes.ts";
import { bridgeProvider } from "../../src/bridge/provider.ts";
import { chat, chatWith, postInKnownRoom, room } from "./chat.ts";
import { executorOf } from "./kernel.ts";
import { portOver } from "./port.ts";

export const ends = ["accepted", "the reply to the create is lost", "the reply to the last read is lost", "refused with a proof", "a wait with a proof", "a wait without a proof", "an answer over the ceiling", "no answer before the deadline"] as const;

export type End = (typeof ends)[number];

export const account = session.account;

export const bound: Session = { ...session, authorities: fencedBy(Effect.succeed(grantedFor({ message_send: "write", post_to_room: "write", read_room: "read", list_rooms: "read" }))) };

export const settings = settingsOf(limitsOf(), always);

export const inRoom = (held = account): Enrolled => ({ account: held, integration: chat, connection: 1, paused: false, bindings: [], folder: undefined });

export const dispatcherWith = (provider: Provider, journal: Journal, lease: ExecutorLease["Service"], held: Session = bound) =>
  Effect.flatMap(provider.session("device-1", journal, settings, held), (dispatcherFor) => dispatcherFor(provider, inRoom())).pipe(Effect.provideService(ExecutorLease, lease));

export const browserless = { leaseOf: () => ({ acquire: () => Effect.die(new Error("A bridge takes no browser.")) }) };

const second = 1_000;

const long = "x".repeat(800_000);

const input = { room, text: "Hello" };

export interface Stage {
  end: End;
  creates: number;
  readonly reached: Deferred.Deferred<void>;
}

export interface Written {
  readonly tool: string;
  readonly input: Schema.JsonObject;
  readonly ends: ReadonlyArray<End>;
  readonly open: (journal: Journal, stage: Stage) => Effect.Effect<Dispatcher, SessionBound, Exclude<Effect.Services<ReturnType<typeof makeSession>>, ExecutorLease>>;
}

const created = <A>(stage: Stage, answer: (end: End) => A) =>
  Effect.gen(function* () {
    stage.creates += 1;
    yield* Deferred.succeed(stage.reached, undefined);
    return answer(stage.end);
  });

const chatError = (reason: ChatError.ChatErrorReason) => new ChatError.ChatError({ platform: "invented", op: "fetchMessage", reason });

const bridge: Written = {
  tool: "post_to_room",
  input,
  ends,
  open: (journal, stage) => {
    const healths = new Map<string, Health>();
    const outcomeOf = (request: WriteOutcome["request"]) => (end: End): Effect.Effect<WriteOutcome> => {
      switch (end) {
        case "the reply to the create is lost":
          return Effect.succeed({ _tag: "Unknown", request });
        case "refused with a proof":
          return Effect.succeed({ _tag: "Rejected", request, reason: new ChatError.Forbidden({}) });
        case "a wait with a proof":
          return Effect.succeed({ _tag: "Rejected", request, reason: new ChatError.RateLimited({ retryAfter: Duration.seconds(30) }) });
        case "a wait without a proof":
          healths.set(account, { _tag: "Health", state: "rate_limited", until: DateTime.makeUnsafe(start + 30 * second) });
          return Effect.succeed({ _tag: "Unknown", request });
        case "an answer over the ceiling":
          return Effect.succeed({ _tag: "Submitted", request, reference: long });
        case "no answer before the deadline":
          return Effect.never;
        default:
          return Effect.succeed({ _tag: "Submitted", request });
      }
    };
    const connection: Connection = {
      events: Stream.empty,
      getThread: (thread) => Effect.succeed({ thread, kind: "channel" }),
      post: ({ id }) => Effect.flatten(created(stage, outcomeOf(id))),
      fetchMessage: (thread, id) =>
        stage.end === "the reply to the last read is lost" ? Effect.fail(chatError(new ChatError.PlatformUnavailable({ retry: "retry" }))) : Effect.succeed({ id, thread, timestamp: DateTime.makeUnsafe(start), contentState: "withheld" }),
    };
    const { port } = portOver(new Map([[account, connection]]), healths);
    const provider = bridgeProvider(chatWith([postInKnownRoom]), port);
    return dispatcherWith(provider, journal, provider.leaseOf(browserless, account));
  },
};

const syntheticOrigin = "synthetic:invented";

const synthetic: Written = {
  tool: "post_to_room",
  input,
  ends,
  open: (journal, stage) => {
    const operation = "post";
    const answerOf = (request: string) => (end: End): Effect.Effect<Schema.Json, HostWriteFailure> => {
      const wait = { operation, until: start + 30 * second, untilOrigin: "provider" } as const;
      switch (end) {
        case "the reply to the create is lost":
          return Effect.fail(new ReplyLost({ operation }));
        case "refused with a proof":
          return Effect.fail(new Rejected({ operation, error: "RequestDenied" }));
        case "a wait with a proof":
          return Effect.fail(new Throttled({ ...wait, zeroEffect: true }));
        case "a wait without a proof":
          return Effect.fail(new Throttled({ ...wait, zeroEffect: false }));
        case "an answer over the ceiling":
          return Effect.succeed({ request, reference: long });
        case "no answer before the deadline":
          return Effect.never;
        default:
          return Effect.succeed({ request });
      }
    };
    const executor: HostedExecutor = executorOf({
      read: (call) => (call.operation === "fetchMessage" && stage.end === "the reply to the last read is lost" ? Effect.fail(new ReplyLost({ operation: call.operation })) : Effect.succeed({})),
      write: () => Effect.flatMap(Admitted, ({ claim }) => Effect.flatten(created(stage, answerOf(claim)))),
    });
    const role = (name: string, called: string, route: string) => ({ role: name, operation: called, class: "message", route, weight: 1, multiplicity: 1, attempts: 1, handoffs: 1, unit: "call" }) as const;
    const host = Effect.flatMap(SessionExecutor, (gate) => (gate.host === undefined ? Effect.die(new Error("The gate holds no host.")) : Effect.succeed(gate.host)));
    const held: WriteOperation = {
      effect: "write",
      operation,
      origin: syntheticOrigin,
      class: "message",
      route: "send",
      weight: 1,
      output: Schema.Struct({ request: Schema.String, reference: Schema.optionalKey(Schema.String) }),
      plan: [role("write", operation, "send"), role("before", "getThread", "read"), role("after", "fetchMessage", "read")],
      bounds: { requests: 0, calls: 3, operations: { post: 1, getThread: 1, fetchMessage: 1 } },
      needs: () => [operation],
      spent: (performed) => ({ message: [...performed.values()].reduce((total, count) => total + count, 0) }),
      write: (_, handoff) =>
        Effect.gen(function* () {
          yield* Effect.flatMap(host, ({ read }) => read({ operation: "getThread", input: {} }));
          const answer = yield* handoff(Effect.flatMap(host, ({ write }) => write({ operation, input: {} })));
          yield* Effect.flatMap(host, ({ read }) => read({ operation: "fetchMessage", input: {} }));
          return answer;
        }),
    };
    return Effect.map(makeSession(journal, settings, bound), (dispatcherOf) => dispatcherOf(() => Effect.succeed(held))).pipe(Effect.provideService(ExecutorLease, fixedLease(executor)));
  },
};

const wait = (proof: string) => ({ status: 429, headers: { "retry-after": "30", "x-effect": proof }, body: "" });

const recipe: Written = {
  tool: "message_send",
  input: { text: "Hello" },
  ends: ends.filter((end) => end !== "the reply to the last read is lost"),
  open: (journal, stage) => {
    const answerOf = () => {
      switch (stage.end) {
        case "the reply to the create is lost":
          return "lost";
        case "refused with a proof":
          return { status: 403, headers: {}, body: "" };
        case "a wait with a proof":
          return wait("none");
        case "a wait without a proof":
          return wait("unknown");
        case "an answer over the ceiling":
          return ok(JSON.stringify({ text: long }));
        default:
          return ok(JSON.stringify({ text: "sent" }));
      }
    };
    const { executor } = makeOrigin(({ request }) => (request.operation === "message.send" ? answerOf() : ok(request.operation === "csrf.token" ? JSON.stringify("t1") : "c1")));
    const write: typeof executor.write = (request) => Effect.andThen(created(stage, () => undefined), stage.end === "no answer before the deadline" ? Effect.never : executor.write(request));
    const { task } = writeBinding;
    const binding: WriteBinding = {
      ...writeBinding,
      task: { ...task, write: { ...task.write, decode: (reply, given) => (reply.status === 403 ? Effect.fail(new Rejected({ operation: "message.send", error: "RequestDenied" })) : task.write.decode(reply, given)) } },
    };
    return Effect.map(makeRecipeSession(journal, settings, bound), (dispatcherOf) => dispatcherOf<typeof send>({ message_send: binding })).pipe(Effect.provideService(ExecutorLease, fixedLease({ ...executor, write })));
  },
};

export const providers = { recipe, bridge, synthetic };
