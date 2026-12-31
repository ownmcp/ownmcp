import { Effect, Result, Schema } from "effect";
import { AccountMarked, AccountPaused, CeilingReached, ConnectionReplaced, ExecutorLease, type ExecutorFailure, fixedLease, type Host, type HostedExecutor, type HostWriteFailure, OriginDenied, ProofFailed, RecipeWithdrawn, Redirected, type Rejected, ReplyLost, RequestTooLarge, SessionChanged, SessionExecutor, type SessionReply, type SessionRequest, SessionUnavailable, Throttled, UpstreamChanged } from "../executor.ts";
import { type Admitted, CoolingDown, type Journal, type RoleReservation, type Unit } from "../journal.ts";
import { makeSession, type Operation, type ReadOperation, type SendFailure, type Session, settingsOf, type WriteOperation } from "../kernel.ts";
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
    new RequestTooLarge({ operation: steps.create }),
    new Redirected({ operation: steps.create }),
    new UpstreamChanged({ operation: steps.create }),
    new ProofFailed({ failure: new ReplyLost({ operation: steps.create }) }),
  ] as const satisfies ReadonlyArray<ExecutorFailure>;

export const sides = ["site", "host"] as const;
export type Side = (typeof sides)[number];

export const repeats = ["without an intent id", "with the same intent id", "after a recovery"] as const;

export interface Answer {
  readonly reply: Effect.Effect<string, ExecutorFailure | Rejected>;
  readonly unchanged?: boolean;
}

export type Answers = { readonly [step in Step]?: Answer };

const answered: Answer = { reply: Effect.succeed(JSON.stringify(created)) };

const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

export const makeSite = () => {
  const reached: Array<{ readonly side: Side; readonly step: string; readonly account: string; readonly notAfter: number | undefined }> = [];
  let answers: Answers = {};
  let changes = 0;
  const reply = ({ account, operation, notAfter, unpaused = Effect.void }: Pick<SessionRequest, "account" | "operation" | "notAfter" | "unpaused">, side: Side) =>
    Effect.gen(function* () {
      yield* unpaused;
      reached.push({ side, step: operation, account, notAfter });
      const step = Object.values(steps).find((name) => name === operation);
      const { reply: replying, unchanged } = (step === undefined ? undefined : answers[step]) ?? answered;
      if (step === steps.create && unchanged !== true) changes += 1;
      return yield* replying;
    });
  const replied = (request: SessionRequest) => Effect.tap(Effect.map(reply(request, "site"), ok), (answer) => request.heard?.(answer) ?? Effect.void) as Effect.Effect<SessionReply, ExecutorFailure>;
  const host: Host = {
    read: (call) => Effect.map(reply(call, "host"), parsed) as Effect.Effect<Json, ExecutorFailure>,
    write: (call) => Effect.map(reply(call, "host"), parsed) as Effect.Effect<Json, HostWriteFailure>,
  };
  const executor: HostedExecutor = { prepare: () => Effect.void, read: replied, write: replied, host };
  return {
    executor,
    answer: (next: Answers) => void (answers = next),
    changes: () => changes,
    count: (step: Step) => reached.filter((call) => call.step === step).length,
    reached: () => reached.map(({ side, step }) => `${side} ${step}`),
    accounts: () => reached.map(({ step, account }) => [step, account] as const),
    deadlines: () => reached.map(({ step, notAfter }) => [step, notAfter] as const),
  };
};

const gatedHost = Effect.flatMap(SessionExecutor, ({ host }) => (host === undefined ? Effect.die(new Error("The gate holds no host.")) : Effect.succeed(host)));

interface Calls {
  readonly reading: (step: string) => Effect.Effect<Json, SendFailure, SessionExecutor>;
  readonly creating: Send;
}

export const callsOn: Readonly<Record<Side, Calls>> = {
  site: {
    reading: (step) => Effect.flatMap(SessionExecutor, (gate) => Effect.flatMap(gate.read(requestOf(step)({})), decoded(step))),
    creating: Effect.flatMap(SessionExecutor, (gate) => Effect.flatMap(gate.write(requestOf(steps.create, "POST")({})), decoded(steps.create))),
  },
  host: {
    reading: (operation) => Effect.flatMap(gatedHost, (host) => host.read({ operation, input: {} })),
    creating: Effect.flatMap(gatedHost, (host) => host.write({ operation: steps.create, input: {} })),
  },
};

export const invented = Effect.succeed({ text: "invented" } as never);

export const roleOf = (role: string, operation: string, unit?: Unit, attempts = 1): RoleReservation => ({ role, operation, class: "message", route: "send", weight: 1, multiplicity: 1, attempts, handoffs: 1, ...(unit === undefined ? {} : { unit }) });

const shared = { output: Text, origin: fixture, class: "message", route: "send", weight: 1 } as const;

export interface Shape {
  readonly attempts?: number;
  readonly total?: number;
}

export const unitOf = (side: Side) => (side === "host" ? "call" : undefined);

export const kitOf = (side: Side) => {
  const { reading, creating } = callsOn[side];
  const unit = unitOf(side);

  const provider =
    ({ send = creating, after = Effect.asVoid(reading(steps.poll)) }: { readonly send?: Send; readonly after?: Effect.Effect<void, SendFailure, SessionExecutor> } = {}): Write =>
    (_, handoff) =>
      Effect.gen(function* () {
        yield* reading(steps.lookup);
        const value = yield* handoff(send);
        yield* after;
        return value;
      });

  const operationOf = (write: Write, { attempts = 1, total = attempts + 2 }: Shape = {}): WriteOperation => ({
    ...shared,
    effect: "write",
    operation: steps.create,
    plan: [roleOf("write", steps.create, unit, attempts), roleOf("lookup", steps.lookup, unit), roleOf("poll", steps.poll, unit)],
    bounds: { requests: side === "site" ? total : 0, calls: side === "host" ? total : 0, operations: { [steps.lookup]: 1, [steps.create]: attempts, [steps.poll]: 1 } },
    needs: () => [steps.create],
    write,
  });

  return { reading, creating, provider, operationOf };
};

export const readOf = (read: ReadOperation["read"], plan: ReadOperation["plan"], bounds: ReadOperation["bounds"]): ReadOperation => ({ ...shared, effect: "read", operation: steps.poll, plan, bounds, read });

export const sessionOf = (journal: Journal, executor: HostedExecutor, operation: () => Operation, bound: Session = session, limits: LimitValues = {}) =>
  Effect.map(makeSession(journal, settingsOf(limitsOf(limits), always), bound), (dispatcherFor) => {
    const dispatcher = dispatcherFor(() => Effect.sync(operation));
    return (input: Json, tool = "message_send") =>
      Effect.map(Effect.result(dispatcher.dispatch({ tool, input })), (result): { readonly value: Json } | { readonly error: string } => (Result.isSuccess(result) ? { value: result.success.value } : { error: result.failure._tag }));
  }).pipe(Effect.provideService(ExecutorLease, fixedLease(executor)));
