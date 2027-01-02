import { Clock, Deferred, Duration, Effect, Exit, Schema, Scope, Semaphore } from "effect";

export const recordingLimits = { quietSeconds: 300, onDevice: 3 } as const;

const Step = Schema.Struct({ id: Schema.String, action: Schema.String, at: Schema.Number, answer: Schema.String });

export type Step = typeof Step.Type;

export const Ended = Schema.Struct({ state: Schema.Literals(["done", "notDone", "interrupted"]), reason: Schema.String, at: Schema.Number, last: Schema.optionalKey(Step), lost: Schema.optionalKey(Schema.String) });

export type Ended = typeof Ended.Type;

const OpenRecording = Schema.Struct({ account: Schema.String, website: Schema.String, last: Schema.optionalKey(Step) });

export type OpenRecording = typeof OpenRecording.Type;

export class RecordingUnknown extends Schema.TaggedError<RecordingUnknown>()("RecordingUnknown", {}) {}

export class RecordingOver extends Schema.TaggedError<RecordingOver>()("RecordingOver", { ended: Ended }) {}

export class RecordingsFull extends Schema.TaggedError<RecordingsFull>()("RecordingsFull", { limit: Schema.Literals(["account", "device"]), open: Schema.Array(OpenRecording) }) {}

const sentences = {
  done: "Task done.",
  quiet: "The assistant took no step for 5 minutes.",
  stopped: "OwnMCP stopped.",
  switchedOff: "Recording was turned off for this assistant.",
  accountDisconnected: "The account was disconnected.",
  accountDeleted: "The account was deleted.",
  recordingDeleted: "The recording was deleted.",
} as const;

export type Taken = Extract<keyof typeof sentences, "switchedOff" | "accountDisconnected" | "accountDeleted" | "recordingDeleted">;

export interface RecordingOwner {
  readonly account: string;
  readonly scope: string;
}

export interface Place extends RecordingOwner {
  readonly website: string;
}

export interface RecordingRows<E> {
  readonly begin: (place: Place) => Effect.Effect<string, E>;
  readonly end: (owner: RecordingOwner, id: string, ended: Ended) => Effect.Effect<void, E>;
  readonly unended: Effect.Effect<ReadonlyArray<RecordingOwner & { readonly id: string; readonly seenAt: number }>, E>;
}

interface Recording<Held> {
  readonly id: string;
  readonly place: Place;
  readonly held: Held;
  readonly scope: Scope.Closeable;
  readonly turn: Semaphore.Semaphore;
  readonly cut: Deferred.Deferred<never, RecordingOver>;
  readonly over: Deferred.Deferred<Ended>;
  quiet: number;
  holds: number;
  isEnding: boolean;
  hasTyped: boolean;
  last: Step | undefined;
}

export interface Notes {
  readonly step: (step: Step) => void;
  readonly typed: () => void;
}

export const makeRecordings = <Held, E>(rows: RecordingRows<E>) =>
  Effect.gen(function* () {
    const lifetime = yield* Effect.scope;
    const open = new Map<string, Recording<Held>>();
    const over = new Map<string, { readonly scope: string; readonly ended: Ended }>();
    const starting = yield* Semaphore.make(1);

    yield* Effect.forEach(yield* rows.unended, ({ id, account, scope, seenAt }) => rows.end({ account, scope }, id, { state: "interrupted", reason: sentences.stopped, at: seenAt }), { discard: true });

    const finish = (one: Recording<Held>, { state, reason }: Pick<Ended, "state" | "reason">, cuts = false) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (one.isEnding) return yield* Deferred.await(one.over);
          one.isEnding = true;
          const at = yield* Clock.currentTimeMillis;
          const ended = (): Ended => ({ state, reason, at, ...(one.last === undefined ? {} : { last: one.last }), ...(one.hasTyped ? { lost: "Text that was typed and not sent is gone." } : {}) });
          if (cuts) yield* Deferred.fail(one.cut, new RecordingOver({ ended: ended() }));
          return yield* one.turn.withPermit(
            Effect.gen(function* () {
              const told = ended();
              yield* Effect.exit(Scope.close(one.scope, Exit.void));
              yield* Effect.catch(rows.end(one.place, one.id, told), () => Effect.logError("The end of a recording could not be stored."));
              over.set(one.id, { scope: one.place.scope, ended: told });
              open.delete(one.id);
              yield* Deferred.succeed(one.over, told);
              return told;
            }),
          );
        }),
      );

    const ticking = (one: Recording<Held>) =>
      Effect.gen(function* () {
        while (!one.isEnding) {
          yield* Effect.sleep(Duration.seconds(1));
          if (one.holds === 0) one.quiet += 1;
          if (one.quiet >= recordingLimits.quietSeconds) yield* finish(one, { state: "interrupted", reason: sentences.quiet });
        }
      });

    yield* Effect.addFinalizer(() => Effect.forEach([...open.values()], ({ scope }) => Effect.exit(Scope.close(scope, Exit.void)), { concurrency: "unbounded", discard: true }));

    const shown = ({ place: { account, website }, last }: Recording<Held>): OpenRecording => ({ account, website, ...(last === undefined ? {} : { last }) });

    const start = <F, R>(place: Place, make: Effect.Effect<Held, F, R | Scope.Scope>) =>
      starting.withPermit(
        Effect.gen(function* () {
          const now = [...open.values()];
          const same = now.filter(({ place: { account } }) => account === place.account);
          if (same.length > 0) return yield* new RecordingsFull({ limit: "account", open: same.map(shown) });
          if (now.length >= recordingLimits.onDevice) return yield* new RecordingsFull({ limit: "device", open: now.map(shown) });
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const scope = yield* Scope.make();
              return yield* Effect.gen(function* () {
                const held = yield* restore(Scope.provide(make, scope));
                const [cut, done, turn] = [yield* Deferred.make<never, RecordingOver>(), yield* Deferred.make<Ended>(), yield* Semaphore.make(1)];
                const id = yield* rows.begin(place);
                const one: Recording<Held> = { id, place, held, scope, turn, cut, over: done, quiet: 0, holds: 0, isEnding: false, hasTyped: false, last: undefined };
                open.set(id, one);
                yield* Effect.forkIn(ticking(one), lifetime);
                return id;
              }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
            }),
          );
        }),
      );

    const found = (scope: string, id: string): Effect.Effect<Recording<Held>, RecordingUnknown | RecordingOver> =>
      Effect.suspend(() => {
        const [one, past] = [open.get(id), over.get(id)];
        if (one?.place.scope === scope) return Effect.succeed(one);
        return Effect.fail(past?.scope === scope ? new RecordingOver({ ended: past.ended }) : new RecordingUnknown());
      });

    const holding = <A, F, R>(one: Recording<Held>, work: Effect.Effect<A, F, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => (one.holds += 1)),
        () => work,
        () =>
          Effect.sync(() => {
            one.holds -= 1;
            one.quiet = 0;
          }),
      );

    const within = <A, F, R>(scope: string, id: string, work: (held: Held, notes: Notes) => Effect.Effect<A, F, R>) =>
      Effect.flatMap(found(scope, id), (one) => {
        const notes: Notes = { step: (step) => void (one.last = step), typed: () => void (one.hasTyped = true) };
        const ended = Effect.flatMap(Deferred.await(one.over), (told) => Effect.fail(new RecordingOver({ ended: told })));
        const turn = one.turn.withPermit(Effect.suspend(() => (one.isEnding ? Effect.succeedNone : Effect.asSome(Effect.raceFirst(work(one.held, notes), Deferred.await(one.cut))))));
        return holding(
          one,
          Effect.flatMap(turn, (answer) => (answer._tag === "None" ? ended : Effect.succeed(answer.value))),
        );
      });

    return {
      start,
      within,
      waitsFor: (scope: string, id: string, person: Effect.Effect<unknown>) => Effect.flatMap(found(scope, id), (one) => Effect.asVoid(Effect.forkIn(holding(one, person), one.scope))),
      end: (scope: string, id: string, reason?: string) => Effect.flatMap(found(scope, id), (one) => finish(one, reason === undefined ? { state: "done", reason: sentences.done } : { state: "notDone", reason })),
      takeAway: (taken: Taken, isMeant: (place: Place, id: string) => boolean) =>
        Effect.suspend(() => Effect.forEach([...open.values()].filter(({ place, id }) => isMeant(place, id)), (one) => finish(one, { state: "interrupted", reason: sentences[taken] }, true), { concurrency: "unbounded", discard: true })),
      open: Effect.sync(() => [...open.values()].map(shown)),
    };
  });

export type Recordings<Held> = Effect.Success<ReturnType<typeof makeRecordings<Held, never>>>;
