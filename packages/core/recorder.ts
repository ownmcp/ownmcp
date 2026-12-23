import { Effect, Ref, Schema } from "effect";
import type { Executor, ExecutorFailure, SessionReply, SessionRequest } from "./executor.ts";
import { Admitted } from "./journal.ts";

export type Observed = { readonly _tag: "Reply"; readonly reply: SessionReply } | { readonly _tag: "Failed"; readonly failure: ExecutorFailure };

export interface Recorded {
  readonly effect: "read" | "write";
  readonly request: SessionRequest;
  readonly observed: Observed;
  readonly claim?: string;
  readonly marker?: string;
}

export const unobserved = (entry: Recorded) => entry.observed._tag === "Failed" && entry.observed.failure._tag === "ReplyLost";

export class Unrecorded extends Schema.TaggedError<Unrecorded>()("Unrecorded", { operation: Schema.String }) {}

export class Unnamed extends Schema.TaggedError<Unnamed>()("Unnamed", { record: Schema.String }) {}

export const recording = <E>(inner: Executor, stateOf: (claim: string) => Effect.Effect<string, E>) =>
  Effect.gen(function* () {
    const log = yield* Ref.make<ReadonlyArray<Recorded>>([]);
    const append = (entry: Recorded) => Ref.update(log, (entries) => [...entries, entry]);
    const observed = <R>(run: Effect.Effect<SessionReply, ExecutorFailure, R>, entry: Omit<Recorded, "observed">) =>
      run.pipe(
        Effect.tap((reply) => append({ ...entry, observed: { _tag: "Reply", reply } })),
        Effect.tapError((failure) => append({ ...entry, observed: { _tag: "Failed", failure } })),
      );
    const executor: Executor = {
      prepare: inner.prepare,
      read: (request) => observed(inner.read(request), { effect: "read", request }),
      write: (request) =>
        Effect.gen(function* () {
          const { claim } = yield* Admitted;
          const marker = yield* Effect.orDie(stateOf(claim));
          return yield* observed(inner.write(request), { effect: "write", request, claim, marker });
        }),
    };
    return { executor, entries: Ref.get(log) };
  });

const sameRequest = (left: SessionRequest, right: SessionRequest) =>
  left.account === right.account && left.operation === right.operation && left.method === right.method && left.url === right.url && left.body === right.body;

export const replaying = (entries: ReadonlyArray<Recorded>) =>
  Effect.gen(function* () {
    const remaining = yield* Ref.make(entries);
    const next = (effect: "read" | "write", request: SessionRequest) =>
      Effect.flatMap(
        Ref.modify(remaining, (left): [Recorded | undefined, ReadonlyArray<Recorded>] => {
          const [entry, ...rest] = left;
          return entry !== undefined && entry.effect === effect && sameRequest(entry.request, request) ? [entry, rest] : [undefined, left];
        }),
        (entry): Effect.Effect<SessionReply, ExecutorFailure> => {
          if (entry === undefined) return Effect.die(new Unrecorded({ operation: request.operation }));
          return entry.observed._tag === "Reply" ? Effect.succeed(entry.observed.reply) : Effect.fail(entry.observed.failure);
        },
      );
    const executor: Executor = { prepare: () => Effect.void, read: (request) => next("read", request), write: (request) => next("write", request) };
    return executor;
  });

export interface HarnessRecord {
  readonly kind: "dispatch" | "journal" | "activity";
  readonly name: string;
}

const named = ({ kind, name }: HarnessRecord) => `${kind} ${name}`;

export const makeHarness = <E>(sources: ReadonlyArray<Effect.Effect<ReadonlyArray<HarnessRecord>, E>>) =>
  Effect.gen(function* () {
    const steps = yield* Ref.make<ReadonlyArray<HarnessRecord>>([]);
    const step = (record: HarnessRecord) => Ref.update(steps, (known) => [...known, record]);
    const finish = Effect.gen(function* () {
      const actual = (yield* Effect.forEach(sources, (source) => source)).flat();
      const open = [...(yield* Ref.get(steps))].map(named);
      for (const record of actual.map(named)) {
        const index = open.indexOf(record);
        if (index < 0) return yield* new Unnamed({ record });
        open.splice(index, 1);
      }
    });
    return { step, finish };
  });
