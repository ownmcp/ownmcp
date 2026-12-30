import { type Journal, NotDispatchable } from "@ownmcp.dev/core/journal";
import { type Answer, fenceOf, type Held, keyedOf, MirrorAnswers, scopeFenceOf } from "@ownmcp.dev/core/mirror-answers";
import type { MirrorPages, PageFill } from "@ownmcp.dev/core/mirror-pages";
import { advance, type Sequence } from "@ownmcp.dev/format/evidence";
import type { Handles } from "@ownmcp.dev/mirror/lifetime";
import type { Mirror } from "@ownmcp.dev/mirror/mirror";
import { Effect, Exit, Option, Schema, Scope, Semaphore } from "effect";
import { SqlError } from "effect/sql";
import type { DeviceJournal } from "./platform.ts";

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

export const sequenceCapacity = 256;

type Pass = { readonly startedAt: number; readonly fenceEpoch: number; readonly members: ReadonlyArray<string>; readonly stored: boolean; readonly steady: boolean };

type Open = { readonly sequence: Sequence; readonly pass: Pass };

export interface AnswersOptions {
  readonly handles: Pick<Handles, "borrow">;
  readonly journal: Pick<DeviceJournal["Service"], "use">;
  readonly atFill?: Effect.Effect<void>;
}

export const makeAnswers = ({ handles, journal: device, atFill = Effect.void }: AnswersOptions) => {
  const permits = new Map<string, Semaphore.Semaphore>();
  const table = new Map<string, Held>();
  const passes = new Map<string, Map<string, Open>>();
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
      fences.flatMap((fence) => keyedOf(fence) ?? []),
      ({ entity, key }) => Effect.ignore(handles.borrow(account, ({ mirror }) => mirror.invalidate(entity, key))),
      { discard: true },
    );

  const answers: MirrorAnswers["Service"] = {
    get: (account, entity, key) =>
      Effect.flatMap(fenced(entity, key), (fence) =>
        handles.borrow(account, ({ mirror }) => mirror.get(entity, key)).pipe(
          Effect.map((row) => {
            const epoch = row?.fenceEpoch ?? null;
            const digest = row?.digest ?? null;
            if (row === undefined || row.retentionClass === "log" || epoch === null || digest === null) return Option.none<Answer>();
            const entry = table.get(indexOf(account, fence));
            if (entry !== undefined && (entry._tag === "Withheld" || entry.readAt !== row.revision || entry.epoch !== epoch)) return Option.none<Answer>();
            return Option.map(decodeBody(row.body), (body): Answer => ({ digest, body, readAt: row.readAt, epoch }));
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
                      scope: held.scope,
                      retention: { class: "cache", maxAgeMs: held.maxAgeMs },
                      readAt: held.readAt,
                      attribution: held.attribution,
                      body: JSON.stringify(held.body),
                      revision: held.readAt,
                      fenceEpoch: held.epoch,
                      digest: held.digest,
                      text: held.text,
                    }),
              ),
            );
          }),
        ),
      ),
  };

  const storable = (account: string, entity: string, epoch: number) => Effect.orElseSucceed(device.use((journal) => journal.storable(account, scopeFenceOf(entity), epoch)), () => false);

  const whileCurrent = <A, E>(account: string, entity: string, epoch: number, write: (mirror: Mirror) => Effect.Effect<A, E>) =>
    permitOf(account, scopeFenceOf(entity)).withPermit(
      handles.borrow(account, ({ mirror }) =>
        mirror.atomically(Effect.flatMap(storable(account, entity, epoch), (current): Effect.Effect<A | "fenced", E> => (current ? write(mirror) : Effect.succeed("fenced")))),
      ),
    );

  const passesOf = (account: string) => {
    const known = passes.get(account);
    if (known !== undefined) return known;
    const made = new Map<string, Open>();
    passes.set(account, made);
    return made;
  };

  const stored = (account: string, fill: PageFill) =>
    Effect.gen(function* () {
      let whole = true;
      for (const row of fill.rows) {
        const written = yield* Effect.orElseSucceed(
          whileCurrent(account, fill.entity, fill.fenceEpoch, (mirror) =>
            mirror.put({
              kind: fill.entity,
              id: row.key,
              scope: fill.scope,
              retention: { class: "log" },
              readAt: fill.readAt,
              attribution: row.attribution,
              body: JSON.stringify(row.body),
              revision: fill.readAt,
              fenceEpoch: fill.fenceEpoch,
              digest: fill.digest,
              text: row.text,
            }),
          ),
          () => "failed" as const,
        );
        if (written === "fenced") return false;
        whole = whole && (written === "stored" || written === "unchanged");
      }
      return whole;
    });

  const pages: MirrorPages["Service"] = {
    paged: (account, fill) =>
      Effect.gen(function* () {
        const whole = yield* stored(account, fill);
        const open = passesOf(account);
        const prior = fill.page.consumed === undefined ? undefined : open.get(fill.page.consumed)?.pass;
        const members = fill.rows.map(({ key }) => key);
        const pass: Pass =
          prior === undefined
            ? { startedAt: fill.readAt, fenceEpoch: fill.fenceEpoch, members, stored: whole, steady: true }
            : { startedAt: prior.startedAt, fenceEpoch: fill.fenceEpoch, members: [...prior.members, ...members], stored: prior.stored && whole, steady: prior.steady && prior.fenceEpoch === fill.fenceEpoch };
        const closed = advance(
          {
            get: (continuation) => open.get(continuation)?.sequence,
            set: (continuation, sequence) => {
              open.set(continuation, { sequence, pass });
              for (const oldest of open.keys()) {
                if (open.size <= sequenceCapacity) break;
                open.delete(oldest);
              }
            },
            delete: (continuation) => {
              open.delete(continuation);
            },
          },
          fill.page,
        );
        if (closed === undefined || !pass.steady) return;
        const range = { scope: fill.scope, entity: fill.entity, start: 0, end: pass.startedAt, fenceEpoch: pass.fenceEpoch };
        yield* Effect.ignore(whileCurrent(account, fill.entity, pass.fenceEpoch, (mirror) => mirror.verified(fill.class === "log" && pass.stored ? { ...range, kind: "searchable", members: pass.members } : { ...range, kind: "membership" })));
      }),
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

  return { answers, pages, journalOf };
};
