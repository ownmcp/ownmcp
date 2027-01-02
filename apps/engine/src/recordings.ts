import type { EndCause } from "@ownmcp.dev/mirror/capture";
import { Clock, Deferred, Duration, Effect, Exit, Option, Schema, Scope, Semaphore } from "effect";

export const recordingLimits = { quietSeconds: 300, onDevice: 3 } as const;

const Step = Schema.Struct({ id: Schema.String, action: Schema.String, at: Schema.Number, answer: Schema.String });

export type Step = typeof Step.Type;

const causes = ["noStep", "offline", "stopped", "recordingOff", "accessLost", "accountPaused", "accountDisconnected", "closed"] as const satisfies ReadonlyArray<EndCause>;

const told = { reason: Schema.String, at: Schema.Number, last: Schema.optionalKey(Step), lost: Schema.optionalKey(Schema.String) };

export const Ended = Schema.Union([Schema.Struct({ state: Schema.Literals(["done", "notDone"]), ...told }), Schema.Struct({ state: Schema.Literal("interrupted"), cause: Schema.Literals(causes), ...told })]);

export type Ended = typeof Ended.Type;

const OpenRecording = Schema.Struct({ account: Schema.optionalKey(Schema.String), website: Schema.String, last: Schema.optionalKey(Step) });

export type OpenRecording = typeof OpenRecording.Type;

export class RecordingUnknown extends Schema.TaggedError<RecordingUnknown>()("RecordingUnknown", {}) {}

export class RecordingOver extends Schema.TaggedError<RecordingOver>()("RecordingOver", { ended: Ended }) {}

export class RecordingsFull extends Schema.TaggedError<RecordingsFull>()("RecordingsFull", { limit: Schema.Literals(["account", "device"]), open: Schema.Array(OpenRecording), others: Schema.Int }) {}

const interruptions = {
  noStep: "The assistant took no step for 5 minutes.",
  closed: "OwnMCP closed its record of this recording.",
  recordingOff: "Recording was turned off for this assistant.",
  accessLost: "The access of this assistant to the account was lowered.",
  accountPaused: "The account was paused.",
  accountDisconnected: "The account was disconnected.",
  accountDeleted: "The account was deleted.",
  recordingDeleted: "The recording was deleted.",
} as const;

export type Taken = Exclude<keyof typeof interruptions, "noStep" | "closed">;

export interface RecordingOwner {
  readonly account: string;
  readonly scope: string;
}

export interface Place extends RecordingOwner {
  readonly isSite: boolean;
  readonly profile: string;
  readonly website: string;
  readonly tasks: ReadonlyArray<string>;
}

export interface RecordingRows<Held, E> {
  readonly begin: (place: Place, held: Held) => Effect.Effect<string, E>;
  readonly end: (place: Place, id: string, ended: Ended, held: Held) => Effect.Effect<void, E>;
}

type End = { readonly state: "done" | "notDone"; readonly reason: string } | { readonly state: "interrupted"; readonly cause: EndCause; readonly reason: string };

const causeOf = (why: keyof typeof interruptions): EndCause => {
  switch (why) {
    case "accountDeleted":
      return "accountDisconnected";
    case "recordingDeleted":
      return "closed";
    default:
      return why;
  }
};

const interruptedBy = (why: keyof typeof interruptions): End => ({ state: "interrupted", cause: causeOf(why), reason: interruptions[why] });

interface Recording<Held> {
  readonly id: string;
  readonly place: Place;
  readonly held: Held;
  readonly scope: Scope.Closeable;
  readonly turn: Semaphore.Semaphore;
  readonly cut: Deferred.Deferred<void>;
  readonly over: Deferred.Deferred<Ended>;
  quiet: number;
  holds: number;
  isEnding: boolean;
  asks: boolean;
  taken: Taken | undefined;
  hasTyped: boolean;
  last: Step | undefined;
}

export interface Notes {
  readonly step: (step: Step) => void;
  readonly typed: () => void;
  readonly closed: (why: "closed" | "recordingDeleted") => void;
  readonly asking: <A, E, R>(question: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export const makeRecordings = <Held, E>(rows: RecordingRows<Held, E>) =>
  Effect.gen(function* () {
    const lifetime = yield* Effect.scope;
    const open = new Map<string, Recording<Held>>();
    const over = new Map<string, { readonly scope: string; readonly ended: Ended }>();
    const starting = yield* Semaphore.make(1);

    const questionCut = (one: Recording<Held>) => Effect.suspend(() => (one.isEnding && one.asks ? Deferred.succeed(one.cut, undefined) : Effect.void));

    const finish = (one: Recording<Held>, asked: End) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (one.isEnding) return yield* Deferred.await(one.over);
          one.isEnding = true;
          yield* questionCut(one);
          const at = yield* Clock.currentTimeMillis;
          const ended = (): Ended => ({ ...(one.taken === undefined ? asked : interruptedBy(one.taken)), at, ...(one.last === undefined ? {} : { last: one.last }), ...(one.hasTyped ? { lost: "Text that was typed and not sent is gone." } : {}) });
          return yield* one.turn.withPermit(
            Effect.gen(function* () {
              const told = ended();
              yield* Effect.exit(Scope.close(one.scope, Exit.void));
              yield* Effect.catch(rows.end(one.place, one.id, told, one.held), () => Effect.logError("The end of a recording could not be stored."));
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
          if (one.quiet >= recordingLimits.quietSeconds) yield* finish(one, interruptedBy("noStep"));
        }
      });

    yield* Effect.addFinalizer(() => Effect.forEach([...open.values()], ({ scope }) => Effect.exit(Scope.close(scope, Exit.void)), { concurrency: "unbounded", discard: true }));

    const shown = ({ place: { account, isSite, website }, last }: Recording<Held>): OpenRecording => ({ ...(isSite ? {} : { account }), website, ...(last === undefined ? {} : { last }) });

    const start = <F, R>(place: Place, make: Effect.Effect<Held, F, R | Scope.Scope>) =>
      starting.withPermit(
        Effect.gen(function* () {
          const now = [...open.values()];
          const same = now.filter(({ place: { profile } }) => profile === place.profile);
          const limit = same.length > 0 ? "account" : now.length >= recordingLimits.onDevice ? "device" : undefined;
          if (limit !== undefined) {
            const meant = limit === "account" ? same : now;
            const own = meant.filter((one) => one.place.scope === place.scope);
            return yield* new RecordingsFull({ limit, open: own.map(shown), others: meant.length - own.length });
          }
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const scope = yield* Scope.make();
              return yield* Effect.gen(function* () {
                const held = yield* restore(Scope.provide(make, scope));
                const [cut, done, turn] = [yield* Deferred.make<void>(), yield* Deferred.make<Ended>(), yield* Semaphore.make(1)];
                const id = yield* rows.begin(place, held);
                const one: Recording<Held> = { id, place, held, scope, turn, cut, over: done, quiet: 0, holds: 0, isEnding: false, asks: false, hasTyped: false, taken: undefined, last: undefined };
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
        let closed: Parameters<Notes["closed"]>[0] | undefined;
        const asking: Notes["asking"] = (question) =>
          Effect.acquireUseRelease(
            Effect.andThen(Effect.sync(() => (one.asks = true)), questionCut(one)),
            () => question,
            () => Effect.sync(() => (one.asks = false)),
          );
        const notes: Notes = { step: (step) => void (one.last = step), typed: () => void (one.hasTyped = true), closed: (why) => void (closed ??= why), asking };
        const ended = Effect.flatMap(Deferred.await(one.over), (told) => Effect.fail(new RecordingOver({ ended: told })));
        const turn = one.turn.withPermit(Effect.suspend(() => (one.isEnding ? Effect.succeedNone : Effect.raceFirst(Effect.asSome(work(one.held, notes)), Effect.as(Deferred.await(one.cut), Option.none())))));
        const answered = holding(
          one,
          Effect.flatMap(turn, (answer) => Option.match(answer, { onNone: () => ended, onSome: Effect.succeed })),
        );
        return Effect.ensuring(answered, Effect.suspend(() => (closed === undefined ? Effect.void : finish(one, interruptedBy(closed)))));
      });

    return {
      start,
      within,
      waitsFor: (scope: string, id: string, person: Effect.Effect<unknown>) => Effect.flatMap(found(scope, id), (one) => Effect.asVoid(Effect.forkIn(holding(one, person), one.scope))),
      end: (scope: string, id: string, reason?: string) => Effect.flatMap(found(scope, id), (one) => finish(one, reason === undefined ? { state: "done", reason: "Task done." } : { state: "notDone", reason })),
      takeAway: (taken: Taken, isMeant: (place: Place, id: string) => boolean) =>
        Effect.suspend(() => {
          const meant = Effect.suspend(() =>
            Effect.forEach(
              [...open.values()].filter(({ place, id }) => isMeant(place, id)),
              (one) => {
                one.taken ??= taken;
                return Effect.andThen(Deferred.succeed(one.cut, undefined), finish(one, interruptedBy(taken)));
              },
              { concurrency: "unbounded", discard: true },
            ),
          );
          return Effect.uninterruptible(Effect.andThen(meant, starting.withPermit(meant)));
        }),
      open: Effect.sync(() => [...open.values()].map(shown)),
      apart: <A, F, R>(work: (held: ReadonlySet<string>) => Effect.Effect<A, F, R>) => starting.withPermit(Effect.suspend(() => work(new Set([...open.values()].map(({ place: { account } }) => account))))),
    };
  });

export type Recordings<Held> = Effect.Success<ReturnType<typeof makeRecordings<Held, never>>>;
