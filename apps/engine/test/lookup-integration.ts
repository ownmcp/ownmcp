import type { BridgeFailure } from "@ownmcp.dev/bridge-sdk/connect";
import { MessageId, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import type { Posted } from "@ownmcp.dev/bridge-sdk/post";
import { type Host, type HostedExecutor, OriginDenied, ReplyLost, SessionExecutor } from "@ownmcp.dev/core/executor";
import { Admitted } from "@ownmcp.dev/core/journal";
import { makeSession, type Operation, type ReadOperation } from "@ownmcp.dev/core/kernel";
import { Clock, DateTime, Effect, Option, Result, Schema } from "effect";
import type { Enrolment } from "../src/engine.ts";
import { type Provider, providerIn } from "../src/offered.ts";
import { readFailureOf } from "../src/bridge/outcomes.ts";
import { reconciled } from "../src/bridge/reconcile.ts";
import { siteRecipeWith } from "./edited-recipe.ts";
import { fixtureLogo, integration, scriptedLease } from "./platform-engine.ts";
import { enrolmentWith } from "./registered-accounts.ts";

export const writing = "send_message";

const Message = Schema.Struct({ request: Schema.String, account: Schema.String, chat: Schema.String, text: Schema.String, id: Schema.String, at: Schema.String });

export type Message = typeof Message.Type;

export const Messages = Schema.fromJsonString(Schema.Array(Message));

const Written = Schema.Struct({ conversation: Schema.String, text: Schema.String });

const Asked = Schema.Struct({ request: Schema.String });

type Ends = "accepted" | "lost" | "dropped";

const postedOf = ({ account, chat, id, at }: Message): Posted => ({ id: MessageId.make(id), thread: { platform: "lookup", account, id: ThreadId.make(chat) }, timestamp: DateTime.makeUnsafe(at), authorId: null, contentState: "normal" });

export const foundOf = ({ request, account, chat, id, at }: Message) => ({ request, id, thread: { platform: "lookup", account, id: chat }, timestamp: at });

export const lookupService = (kept: ReadonlyArray<Message> = []) => {
  const messages = [...kept];
  const counts = { reads: 0, sends: 0 };
  const script: { ends: Ends; sending: Effect.Effect<void>; looking: Effect.Effect<void>; answer?: Effect.Effect<unknown, BridgeFailure> } = { ends: "accepted", sending: Effect.void, looking: Effect.void };
  const found = (request: string) => Effect.sync((): unknown => {
    const message = messages.find((held) => held.request === request);
    return message === undefined ? null : postedOf(message);
  });
  const host: Host = {
    read: ({ operation, input, account, unpaused }) =>
      Effect.gen(function* () {
        const { request } = Schema.decodeUnknownSync(Asked)(input);
        yield* unpaused;
        counts.reads += 1;
        yield* script.looking;
        const answer = reconciled({ request, account }, yield* Effect.result(script.answer ?? found(request)));
        if (answer._tag === "Failed") return yield* readFailureOf(answer.error, { operation, account, now: yield* Clock.currentTimeMillis });
        return answer._tag === "Found" ? answer.value : null;
      }),
    write: ({ operation, input, account }) =>
      Effect.gen(function* () {
        const { claim } = yield* Admitted;
        const { conversation, text } = Schema.decodeUnknownSync(Written)(input);
        const { ends } = script;
        counts.sends += 1;
        yield* script.sending;
        const id = `m-${messages.length + 1}`;
        if (ends !== "dropped") messages.push({ request: claim, account, chat: conversation, text, id, at: `2026-01-02T03:04:0${messages.length}.000Z` });
        return ends === "accepted" ? { id } : yield* new ReplyLost({ operation });
      }),
  };
  return { host, script, messages, reads: () => counts.reads, sends: () => counts.sends };
};

export type LookupService = ReturnType<typeof lookupService>;

const common = (operation: string, effect: "read" | "write") => {
  const names = effect === "read" ? { class: "read", route: "api" } : { class: "message", route: "send" };
  return {
    operation,
    origin: "lookup:site",
    ...names,
    weight: 1,
    plan: [{ role: effect === "read" ? "operation" : "write", operation, ...names, weight: 1, multiplicity: 1, attempts: 1, handoffs: 1, unit: "call" }],
    bounds: { requests: 0, calls: 1, operations: { [operation]: 1 } },
  } as const;
};

const inHost = Effect.flatMap(SessionExecutor, ({ host }) => (host === undefined ? Effect.die(new Error("The session has no host.")) : Effect.succeed(host)));

const posting: Operation = {
  ...common("post", "write"),
  effect: "write",
  output: Schema.Struct({ id: Schema.String }),
  needs: () => ["post"],
  write: (content, handoff) => handoff(Effect.flatMap(inHost, (host) => host.write({ operation: "post", input: content }))),
};

const finding = (request: string): ReadOperation => ({
  ...common("findPost", "read"),
  effect: "read",
  output: Schema.Struct({}),
  read: () => Effect.map(Effect.flatMap(inHost, (host) => host.read({ operation: "findPost", input: { request } })), (value) => ({ value })),
});

export const sendingAgain = (request: string): ReadOperation => ({
  ...common("post", "read"),
  read: () => Effect.map(Effect.flatMap(inHost, (host) => Effect.provideService(host.write({ operation: "post", input: { conversation: "c-1", text: "again" } }), Admitted, { claim: request, account: "" })), (value) => ({ value })),
  effect: "read",
  output: Schema.Struct({}),
});

const session: Provider["session"] = (_, ...opened) =>
  Effect.map(makeSession(...opened), (dispatcherOf) => () =>
    Effect.succeed({
      ...dispatcherOf((tool) => (tool === writing ? Effect.succeed(posting) : Effect.die(new Error(`The lookup integration has no tool ${tool}.`)))),
      lookUp: (tool, lookup) => dispatcherOf(() => Effect.succeed(lookup)).dispatch({ tool, input: {} }),
    }),
  );

const offSite = ({ operation }: { readonly operation: string }) => Effect.fail(new OriginDenied({ operation }));

export const lookupEnrolment = ({ host }: LookupService, lookup: Provider["lookup"] | "none" = ({ tool, attempt }) => (tool === writing ? finding(attempt) : undefined)): Enrolment => {
  const recipe = siteRecipeWith({});
  const executor: HostedExecutor = { prepare: offSite, read: offSite, write: offSite, host };
  const provider = Option.getOrThrow(providerIn({ of: () => Option.some(recipe), logoOf: () => Option.some(fixtureLogo) }, integration));
  Object.assign(provider, { session, ...(lookup === "none" ? {} : { lookup }) });
  return enrolmentWith(scriptedLease(() => Effect.succeed(executor)).lease, new Map([[integration, recipe]]));
};
