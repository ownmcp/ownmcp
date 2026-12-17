import { type Journal, NotDispatchable } from "@ownmcp/core/journal";
import { type Answer, fenceOf, type Held, MirrorAnswers } from "@ownmcp/core/mirror-answers";
import type { Handles } from "@ownmcp/mirror/lifetime";
import { Effect, Exit, Option, Schema, Scope, Semaphore } from "effect";
import { SqlError } from "effect/sql";
import type { DeviceJournal } from "./platform.ts";

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

const keyOf = (fence: string) => {
  const colon = fence.indexOf(":");
  return { entity: fence.slice(0, colon), key: fence.slice(colon + 1) };
};

export interface AnswersOptions {
  readonly handles: Pick<Handles, "borrow">;
  readonly journal: Pick<DeviceJournal["Service"], "use">;
  readonly atFill?: Effect.Effect<void>;
}

export const makeAnswers = ({ handles, journal: device, atFill = Effect.void }: AnswersOptions) => {
  const permits = new Map<string, Semaphore.Semaphore>();
  const table = new Map<string, Held>();
  const indexOf = (account: string, fence: string) => JSON.stringify([account, fence]);

  const permitOf = (account: string, fence: string) => {
    const index = indexOf(account, fence);
    const known = permits.get(index);
    if (known !== undefined) return known;
    const made = Semaphore.makeUnsafe(1);
    permits.set(index, made);
    return made;
  };

  const fenced = (entity: string, key: string) => (entity.includes(":") ? Effect.die(new Error(`The entity ${entity} holds a colon.`)) : Effect.succeed(fenceOf(entity, key)));

  const withdrawn = (account: string, fences: ReadonlyArray<string>) =>
    Effect.forEach(
      fences,
      (fence) => {
        const { entity, key } = keyOf(fence);
        return Effect.ignore(handles.borrow(account, ({ mirror }) => mirror.invalidate(entity, key)));
      },
      { discard: true },
    );

  const answers: MirrorAnswers["Service"] = {
    get: (account, entity, key) =>
      Effect.flatMap(fenced(entity, key), (fence) =>
        handles.borrow(account, ({ mirror }) => mirror.get(entity, key)).pipe(
          Effect.map((row) => {
            const epoch = row?.fenceEpoch ?? null;
            if (row === undefined || epoch === null) return Option.none<Answer>();
            const entry = table.get(indexOf(account, fence));
            if (entry !== undefined && (entry._tag === "Withheld" || entry.readAt !== row.revision || entry.epoch !== epoch)) return Option.none<Answer>();
            return Option.map(decodeBody(row.body), (body): Answer => ({ body, readAt: row.readAt, epoch }));
          }),
          Effect.orElseSucceed(() => Option.none<Answer>()),
        ),
      ),
    update: (account, entity, key, next) =>
      Effect.flatMap(fenced(entity, key), (fence) =>
        permitOf(account, fence).withPermit(
          Effect.gen(function* () {
            const index = indexOf(account, fence);
            const held = next(Option.fromNullishOr(table.get(index)));
            const storable = yield* Effect.orElseSucceed(device.use((journal) => journal.storable(account, fence, held.epoch)), () => false);
            if (!storable) return;
            yield* atFill;
            table.set(index, held);
            yield* Effect.ignore(
              handles.borrow(account, ({ mirror }) =>
                held._tag === "Withheld"
                  ? mirror.invalidate(entity, key)
                  : mirror.put({
                      kind: entity,
                      id: key,
                      scope: entity,
                      retention: { class: "cache", maxAgeMs: held.maxAgeMs },
                      readAt: held.readAt,
                      attribution: { author: null },
                      body: JSON.stringify(held.body),
                      revision: held.readAt,
                      fenceEpoch: held.epoch,
                      text: "",
                    }),
              ),
            );
          }),
        ),
      ),
  };

  const permitted = <A, E, R>(claim: string, journal: Journal, work: (release: Effect.Effect<void>) => Effect.Effect<A, E, R>, unfenced: Effect.Effect<A, E | SqlError.SqlError, R>) =>
    Effect.gen(function* () {
      const fences = yield* journal.invalidated(claim);
      if (fences.length === 0) return yield* unfenced;
      const found = yield* journal.find(claim);
      if (found === undefined) return yield* unfenced;
      const scope = yield* Scope.make();
      const release = Scope.close(scope, Exit.void);
      return yield* Effect.ensuring(
        Effect.gen(function* () {
          for (const fence of fences) yield* Scope.provide(permitOf(found.account, fence).takeScoped(1), scope);
          yield* withdrawn(found.account, fences);
          return yield* work(release);
        }),
        release,
      );
    });

  const journalOf = (journal: Journal): Journal => ({
    ...journal,
    handoff: (claim, send, occurrence, tool) =>
      permitted(
        claim,
        journal,
        (release) => {
          let started = false;
          const marked = journal.handoff(
            claim,
            Effect.andThen(
              Effect.sync(() => {
                started = true;
              }),
              Effect.andThen(release, send),
            ),
            occurrence,
            tool,
          );
          return Effect.catchIf(
            marked,
            (error): error is SqlError.SqlError => !started && error instanceof SqlError.SqlError,
            () => Effect.flatMap(Effect.orDie(journal.stateOf(claim)), (state) => Effect.fail(new NotDispatchable({ claim, state }))),
          );
        },
        journal.handoff(claim, send, occurrence, tool),
      ),
    settle: (claim, settlement, result) => permitted(claim, journal, () => journal.settle(claim, settlement, result), journal.settle(claim, settlement, result)),
  });

  return { answers, journalOf };
};
