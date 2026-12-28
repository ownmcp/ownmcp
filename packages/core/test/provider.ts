import { Effect, Result, type Schema } from "effect";
import { AccountMarked, AccountPaused, CeilingReached, ConnectionReplaced, type Executor, ExecutorLease, type ExecutorFailure, fixedLease, OriginDenied, ProofFailed, RecipeWithdrawn, Redirected, ReplyLost, SessionChanged, SessionExecutor, type SessionReply, type SessionRequest, SessionUnavailable, Throttled, UpstreamChanged } from "../executor.ts";
import { type Admitted, CoolingDown, type Journal, type RoleReservation } from "../journal.ts";
import { makeSession, type Operation, type SendFailure, type Session, settingsOf, type WriteOperation } from "../kernel.ts";
import { always, decoded, fixture, type LimitValues, limitsOf, requestOf, session, Text } from "./dispatch.ts";
import { ok } from "./origin.ts";

type Json = Schema.Json;

export const steps = { lookup: "message.lookup", create: "message.create", poll: "message.poll" } as const;
type Step = (typeof steps)[keyof typeof steps];

export type Send = Effect.Effect<Json, SendFailure, Admitted | SessionExecutor>;
export type Write = WriteOperation["write"];

export const created = { text: "created" };
export const account = session.account;

export const failures = (until: number) =>
  [
    new SessionChanged({ account }),
    new SessionUnavailable({ account }),
    new AccountPaused({ account }),
    new ConnectionReplaced({ account }),
    new AccountMarked({ account, mark: "SignedOut" }),
    new RecipeWithdrawn({ account }),
    new CoolingDown({ until, untilOrigin: "provider" }),
    new ReplyLost({ operation: steps.create }),
    new Throttled({ operation: steps.create, until, untilOrigin: "provider", zeroEffect: true }),
    new Throttled({ operation: steps.create, until, untilOrigin: "provider", zeroEffect: false }),
    new CeilingReached({ operation: steps.create, ceiling: "requests" }),
    new CeilingReached({ operation: steps.create, ceiling: "body" }),
    new OriginDenied({ operation: steps.create }),
    new Redirected({ operation: steps.create }),
    new UpstreamChanged({ operation: steps.create }),
    new ProofFailed({ failure: new ReplyLost({ operation: steps.create }) }),
  ] as const satisfies ReadonlyArray<ExecutorFailure>;

export interface Answer {
  readonly reply: Effect.Effect<SessionReply, ExecutorFailure>;
  readonly unchanged?: boolean;
}

export type Answers = { readonly [step in Step]?: Answer };

const answered: Answer = { reply: Effect.succeed(ok(JSON.stringify(created))) };

export const makeSite = () => {
  const reached: Array<{ readonly step: string; readonly notAfter: number | undefined }> = [];
  let answers: Answers = {};
  let changes = 0;
  const reply = (request: SessionRequest) =>
    Effect.gen(function* () {
      yield* request.unpaused ?? Effect.void;
      reached.push({ step: request.operation, notAfter: request.notAfter });
      const step = Object.values(steps).find((name) => name === request.operation);
      const { reply: replying, unchanged } = (step === undefined ? undefined : answers[step]) ?? answered;
      if (step === steps.create && unchanged !== true) changes += 1;
      const answer = yield* replying;
      yield* request.heard?.(answer) ?? Effect.void;
      return answer;
    });
  const executor: Executor = { prepare: () => Effect.void, read: reply, write: reply };
  return {
    executor,
    answer: (next: Answers) => void (answers = next),
    changes: () => changes,
    count: (step: Step) => reached.filter((call) => call.step === step).length,
    deadlines: () => reached.map(({ step, notAfter }) => [step, notAfter] as const),
  };
};

export const reading = (step: string) => Effect.flatMap(SessionExecutor, (gate) => Effect.flatMap(gate.read(requestOf(step)({})), decoded(step)));
export const creating: Send = Effect.flatMap(SessionExecutor, (gate) => Effect.flatMap(gate.write(requestOf(steps.create, "POST")({})), decoded(steps.create)));

export const provider =
  ({ send = creating, after = Effect.asVoid(reading(steps.poll)) }: { readonly send?: Send; readonly after?: Effect.Effect<void, SendFailure, SessionExecutor> } = {}): Write =>
  (_, handoff) =>
    Effect.gen(function* () {
      yield* reading(steps.lookup);
      const value = yield* handoff(send);
      yield* after;
      return value;
    });

export const invented = Effect.succeed({ text: "invented" } as never);

const roleOf = (role: string, operation: string, attempts = 1): RoleReservation => ({ role, operation, class: "message", route: "send", weight: 1, multiplicity: 1, attempts, handoffs: 1 });

export interface Shape {
  readonly attempts?: number;
  readonly requests?: number;
}

export const operationOf = (write: Write, { attempts = 1, requests = attempts + 2 }: Shape = {}): WriteOperation => ({
  effect: "write",
  output: Text,
  operation: steps.create,
  origin: fixture,
  class: "message",
  route: "send",
  weight: 1,
  plan: [roleOf("write", steps.create, attempts), roleOf("lookup", steps.lookup), roleOf("poll", steps.poll)],
  bounds: { requests, operations: { [steps.lookup]: 1, [steps.create]: attempts, [steps.poll]: 1 } },
  needs: () => [],
  write,
});

export const sessionOf = (journal: Journal, executor: Executor, operation: () => Operation, bound: Session = session, limits: LimitValues = {}) =>
  Effect.map(makeSession(journal, settingsOf(limitsOf(limits), always), bound), (dispatcherFor) => {
    const dispatcher = dispatcherFor(() => Effect.sync(operation));
    return (input: Json) =>
      Effect.map(Effect.result(dispatcher.dispatch({ tool: "message_send", input })), (result): { readonly value: Json } | { readonly error: string } => (Result.isSuccess(result) ? { value: result.success.value } : { error: result.failure._tag }));
  }).pipe(Effect.provideService(ExecutorLease, fixedLease(executor)));
