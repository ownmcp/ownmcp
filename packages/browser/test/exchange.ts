import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { ceilings, makeDispatcher, type ReadBinding, settingsOf, type WhileOpen, type WriteBinding } from "@ownmcp.dev/core/dispatcher";
import { AccountPaused, type ExecutorFailure, fixedLease, ExecutorLease, type Identity, type ProbeRole, type SessionChanged, type SessionReply, type SessionRequest, type SessionUnavailable, UpstreamChanged } from "@ownmcp.dev/core/executor";
import type { ReadTool, WriteTool } from "@ownmcp.dev/core/tool";
import type { RequestOutcome } from "@ownmcp.dev/protocol/companion";
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, PubSub, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { layerZones } from "../../core/schedule.ts";
import { always, limitsOf, session } from "../../core/test/dispatch.ts";
import { runAt, withJournal } from "../../core/test/journal-store.ts";
import { type BrowserFailure, NoAnswer } from "../errors.ts";
import { type AccountExecutor, bindAppChrome } from "../executor.ts";
import { type ExtensionCall, type ExtensionPort, type ExtensionProbe, openExtensionLine, type PortLost } from "../extension-executor.ts";
import type { PageOutcome, PageRequest } from "../page.ts";
import type { Event, Generation } from "../supervisor.ts";
import { account, probeAt, type Recipe } from "./chrome.ts";
import { pageDouble } from "./page-double.ts";

export const origin = "http://127.0.0.1:8787";

type Moved = { readonly moved: { readonly to: string; readonly from?: string; readonly session?: string } };

type Held = { readonly until: Effect.Effect<void>; readonly then: PageOutcome };

type Replaced = { readonly replaced: PageOutcome };

type Lost = "pipeLost" | "evaluationLost" | "neverHandedOver";

export type Answer = PageOutcome | Moved | Held | Replaced | Lost | "stalled" | { readonly extension: RequestOutcome };

const fetched: ReadonlySet<string> = new Set(["reply", "redirected", "failed", "timeout", "ceiling"]);

export type Route = "own" | "everyday";

export const routes: ReadonlyArray<Route> = ["own", "everyday"];

const outcomeOf = (answer: PageOutcome, document: string): RequestOutcome => {
  switch (answer.kind) {
    case "reply":
      return { kind: "reply", document, status: answer.status, headers: answer.headers, body: new TextEncoder().encode(answer.body).toBase64() };
    case "ready":
      return { kind: "ready", document };
    case "ceiling":
      return { kind: "bodyTooLarge" };
    case "cookie":
      return { kind: "cookieMissing", cookie: answer.name, header: answer.header };
    case "header":
      return { kind: "headerRefused", header: answer.header };
    case "failed":
      return { kind: "failed" };
    default:
      return { kind: answer.kind };
  }
};

export const doubled = (answers: ReadonlyArray<Answer>) =>
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<Event>();
    const stalled = yield* Deferred.make<void>();
    const queue = [...answers];
    const sent: Array<PageRequest> = [];
    let fetches = 0;
    let observing = 0;
    let loaderId = "l";
    const answered = (request: PageRequest): Effect.Effect<PageOutcome | Lost | { readonly extension: RequestOutcome }> => {
      sent.push(request);
      const next = queue.shift();
      if (typeof next === "object" && "replaced" in next) loaderId = "m";
      const answer = typeof next === "object" && "replaced" in next ? next.replaced : next;
      if (answer === undefined) return Effect.die(new Error(`The double holds no answer for ${request.method} ${request.url}.`));
      if (answer === "stalled") return Effect.andThen(Deferred.succeed(stalled, undefined), Effect.never);
      if (typeof answer === "string" || "extension" in answer) return Effect.succeed(answer);
      if ("until" in answer) return Effect.andThen(Deferred.succeed(stalled, undefined), Effect.as(answer.until, answer.then));
      if ("moved" in answer) {
        fetches += 1;
        const { to, from = request.url, session = "s" } = answer.moved;
        const event: Event = { method: "Network.requestWillBeSent", sessionId: session, params: { request: { url: to }, redirectResponse: { url: from, status: 302 } } };
        return Effect.as(PubSub.publish(events, event), { kind: "redirected" });
      }
      if (fetched.has(answer.kind)) fetches += 1;
      return Effect.succeed(answer);
    };
    const evaluated = (request: PageRequest): Effect.Effect<unknown, BrowserFailure> =>
      Effect.flatMap(answered(request), (answer): Effect.Effect<unknown, BrowserFailure> => {
        if (answer === "evaluationLost") return Effect.succeed({ result: {}, exceptionDetails: { text: "lost" } });
        if (typeof answer === "string") return Effect.fail(new NoAnswer({ method: "Runtime.evaluate" }));
        return Effect.succeed({ result: { value: answer } });
      });
    const generation = pageDouble({ origin, events, evaluated, loaderId: () => loaderId, observed: () => void (observing += 1) });
    const calls: Array<ExtensionCall> = [];
    const port: ExtensionPort = {
      ended: Effect.never,
      request: (call) => {
        calls.push(call);
        const { document: _, body, notAfter, ...rest } = call;
        return Effect.flatMap(answered({ ...rest, body: body === undefined ? undefined : new TextDecoder().decode(Uint8Array.fromBase64(body)), notAfter }), (answer): Effect.Effect<RequestOutcome, PortLost> => {
          if (typeof answer === "string") return Effect.fail({ _tag: "PortLost", handedOver: answer !== "neverHandedOver" });
          return Effect.succeed("extension" in answer ? answer.extension : outcomeOf(answer, loaderId));
        });
      },
    };
    return { generation, port, sent, calls, fetches: () => fetches, observing: () => observing, stalled: Deferred.await(stalled) };
  });

export type Double = Effect.Success<ReturnType<typeof doubled>>;

const subjectA: Identity = { _tag: "Subject", subject: "a" };

export const boundOn = (generation: Generation, proof: ProbeRole, identity: Identity = subjectA) => bindAppChrome({ generation, current: Effect.succeed(Option.some(generation)), target: "t", targetType: "page", account, identity, origin, proof });

export const pickedOn = ({ port }: Pick<Double, "port">, proof: ProbeRole, limits: Pick<ExtensionProbe, "bodyCeiling" | "timeLimit"> = {}) =>
  Effect.map(openExtensionLine(port), (line) => line.bind({ account, identity: subjectA, origin, proof, picked: { document: "l", reply: { status: 200, headers: {}, body: JSON.stringify({ account: { id: "a", name: "Ada" } }) } }, ...limits }));

export const withoutPick = (executor: AccountExecutor, proof: ProbeRole) => Effect.as(Effect.orDie(executor.read(proof.request())), executor);

export const executorOver = (route: Route, double: Double, proof: ProbeRole): Effect.Effect<AccountExecutor, SessionChanged | SessionUnavailable> =>
  route === "own" ? boundOn(double.generation, proof) : Effect.flatMap(pickedOn(double, proof), (executor) => withoutPick(executor, proof));

export const reply = (status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): PageOutcome => ({ kind: "reply", status, headers, body: typeof body === "string" ? body : JSON.stringify(body) });

export const signedInA = reply(200, { account: { id: "a", name: "Ada" } });

export const conversation: SessionRequest = { account, operation: "message.list", method: "GET", url: `${origin}/api/conversations/c-1/messages`, subject: { reply: ["account", "id"] } };

export const bare: SessionRequest = { account, operation: "message.list", method: "GET", url: `${origin}/api/conversations/c-1/messages` };

export const checkpointed = (recipe: Recipe): Recipe => ({ ...recipe, auth: { ...recipe.auth, checkpoint: [{ text: "Verify it is you" }] } });

export const located = (recipe: Recipe): Recipe => ({ ...recipe, auth: { ...recipe.auth, checkpoint: [{ location: "/checkpoint/" }] } });

export const challenge = `${origin}/checkpoint/challenge/token-7`;

export const classOf = (failure: ExecutorFailure | undefined) => {
  if (failure?._tag !== "ProofFailed") return { failure: failure?._tag };
  const wrapped = failure.failure;
  switch (wrapped._tag) {
    case "Rejected":
      return { proof: wrapped._tag, error: wrapped.error, ...(wrapped.cooldown === undefined ? {} : { until: wrapped.cooldown.until }) };
    case "Throttled":
      return { proof: wrapped._tag, until: wrapped.until };
    case "UpstreamChanged":
      return wrapped.derived === undefined ? { proof: wrapped._tag } : { proof: wrapped._tag, derived: wrapped.derived };
    case "Redirected":
    case "ReplyLost":
      return { proof: wrapped._tag };
  }
};

export const readOver =
  (route: Route) =>
  (answers: ReadonlyArray<Answer>, request: SessionRequest = conversation, proof: ProbeRole = probeAt(origin), effect: "read" | "write" = "read") =>
    Effect.gen(function* () {
      const double = yield* doubled(answers);
      const executor = yield* executorOver(route, double, proof);
      const exit = yield* Effect.exit(executor[effect](request));
      const result = Exit.isSuccess(exit) ? { status: exit.value.status } : classOf(Option.getOrUndefined(Exit.findErrorOption(exit)));
      return { result, evaluations: double.sent.length, fetches: double.fetches(), sent: double.sent };
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

export const countedOver =
  (route: Route) =>
  async (answers: ReadonlyArray<Answer>, request?: SessionRequest, proof?: ProbeRole, effect: "read" | "write" = "read") => {
    const { result, fetches } = await readOver(route)(answers, request, proof, effect);
    return { result, fetches };
  };

const send = {
  name: "message_send",
  description: "Sends a message.",
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ status: Schema.Number }),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
} as const satisfies WriteTool;

export const sendBinding: WriteBinding = {
  output: send.output,
  operation: "message.send",
  origin,
  class: "message",
  route: "send",
  weight: 1,
  allowance: { invocation: 3, roles: { "conversation.list": 1, compose: 1, "message.send": 1 } },
  task: {
    kind: "tokenThenWrite",
    live: { request: () => ({ account, operation: "conversation.list", method: "GET", url: `${origin}/api/conversations`, subject: { reply: ["account", "id"] } }), decode: () => Effect.succeed("c-1") },
    token: { request: () => ({ account, operation: "compose", method: "GET", url: `${origin}/api/compose?conversation=c-1`, subject: { reply: ["account"] } }), decode: () => Effect.succeed("t-1") },
    write: {
      request: ({ input }) => ({
        account,
        operation: "message.send",
        method: "POST",
        url: `${origin}/api/conversations/c-1/messages`,
        body: JSON.stringify(input),
        subject: { provider: "the site applies a write only for the account the request names", mismatch: 412 },
      }),
      decode: (written: SessionReply) => (written.status === 201 ? Effect.succeed({ status: written.status }) : Effect.fail(new UpstreamChanged({ operation: "message.send" }))),
    },
    target: () => "c-1",
  },
};

const list = {
  name: "conversation_read",
  description: "Reads a conversation.",
  input: Schema.Struct({}),
  output: Schema.Struct({ status: Schema.Number }),
  annotations: { readOnlyHint: true },
} as const satisfies ReadTool;

export const listBinding: ReadBinding = {
  output: list.output,
  operation: conversation.operation,
  origin,
  class: "read",
  route: "read",
  weight: 1,
  allowance: { invocation: 1, roles: { [conversation.operation]: 1 } },
  task: { kind: "single", read: { request: () => conversation, decode: ({ status }) => Effect.succeed({ status }) } },
};

export const beforeWrite: ReadonlyArray<Answer> = [signedInA, signedInA, signedInA, reply(200, { account: "a", token: "t-1" }), signedInA, { kind: "ready" }];

export type Called = { readonly tool: string; readonly input: Schema.JsonObject };

export type Over = { readonly bound?: (double: Double, proof: ProbeRole) => Effect.Effect<AccountExecutor, SessionChanged | SessionUnavailable>; readonly stall?: number; readonly cancelledAfter?: number };

export const dispatchedOver = (answers: ReadonlyArray<Answer>, called: Called, proof: ProbeRole = probeAt(origin), repeated = false, pausedAfter = Number.POSITIVE_INFINITY, intents: ReadonlyArray<string> = [], rest = 1, { bound = (double, proof) => executorOver("own", double, proof), stall = ceilings.timeMs + 1, cancelledAfter = Number.POSITIVE_INFINITY }: Over = {}) =>
  Effect.gen(function* () {
    let resumes = false;
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(path.join(tmpdir(), "ownmcp-proof-"))),
      (made) => Effect.promise(() => rm(made, { recursive: true, force: true })),
    );
    const double = yield* doubled(answers);
    const executor = yield* bound(double, proof);
    const whileOpen: WhileOpen = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.suspend((): Effect.Effect<A, E | AccountPaused, R> => (!resumes && double.sent.length >= pausedAfter ? Effect.fail(new AccountPaused({ account })) : work));
    return yield* withJournal(
      path.join(directory, "journal.sqlite"),
      (journal) =>
        Effect.gen(function* () {
          const dispatcher = yield* makeDispatcher<typeof send | typeof list>(journal, settingsOf(limitsOf(), always), { message_send: sendBinding, conversation_read: listBinding }, { ...session, whileOpen, wanted: Effect.sync(() => resumes || double.sent.length < cancelledAfter) }).pipe(
            Effect.provideService(ExecutorLease, fixedLease(executor)),
            Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
          );
          const calling = (intentId?: string) =>
            Effect.map(
              Effect.result(Effect.map(dispatcher.dispatch({ ...called, input: { ...called.input, ...(intentId === undefined ? {} : { intentId }) } }), ({ value }) => value)),
              (result): Schema.Json | ToolResultError => (Result.isSuccess(result) ? result.success : result.failure),
            );
          const call = calling(intents[0]);
          const pending = yield* Effect.forkChild(call);
          if (answers.includes("stalled")) {
            const unused = Effect.flatMap(Fiber.await(pending), () => Effect.die(new Error(`No request took the answer "stalled", number ${answers.indexOf("stalled") + 1} of ${answers.length}, after ${double.sent.length} requests.`)));
            yield* Effect.andThen(Effect.raceFirst(double.stalled, unused), TestClock.adjust(stall));
          }
          const first = yield* Fiber.join(pending);
          const sent = double.sent.length;
          const again = repeated ? yield* call : undefined;
          const sentAgain = double.sent.length - sent;
          resumes = true;
          const later = yield* Effect.forEach(intents, (intentId) => Effect.andThen(TestClock.adjust(rest), calling(intentId)));
          const entries = yield* Effect.orDie(journal.claims);
          const claims = entries.map(({ state, outcome }) => [state, outcome]);
          const attempts = yield* Effect.forEach(entries, ({ id }) => Effect.map(Effect.orDie(journal.attemptOf(id)), Option.getOrUndefined));
          const browsers = yield* Effect.forEach(entries, ({ id, scope }) => Effect.map(Effect.orDie(journal.attemptInScope(scope, id)), (found) => Option.getOrUndefined(found)?.executor));
          const history = (yield* Effect.orDie(journal.extract(session.account))).map(({ result }) => result);
          const mutations = double.sent.filter((sent) => sent.url.endsWith("/messages") && sent.send).length;
          return { first, again, sentAgain, later, claims, attempts, browsers, history, mutations };
        }),
      { generation: "fresh" },
    );
  }).pipe(Effect.scoped, runAt);

export const sending: Called = { tool: "message_send", input: { text: "hello" } };

export const written = (proofInWrite: Answer, proof?: ProbeRole, repeated?: boolean, pausedAfter?: number, resumed?: { readonly intents: ReadonlyArray<string>; readonly answers: ReadonlyArray<Answer> }) =>
  dispatchedOver([...beforeWrite, proofInWrite, ...(resumed?.answers ?? [])], sending, proof, repeated, pausedAfter, resumed?.intents);

