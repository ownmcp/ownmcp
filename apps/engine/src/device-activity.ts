import fs from "node:fs/promises";
import { type AttemptedBy, type DeviceAttempt, DeviceAttempts, type Face } from "@ownmcp.dev/contracts/device-activity";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Context, Data, DateTime, Duration, Effect, Fiber, Layer, Option, Ref, Result, Schema, Semaphore } from "effect";
import { isAbsent, replaceFile } from "./staged-file.ts";

export type Attempted = { readonly [A in DeviceAttempt["action"]]: Omit<Extract<DeviceAttempt, { readonly action: A }>, "id" | "at" | "by"> }[DeviceAttempt["action"]];

export type Unknown = { readonly kind: "unknown" };

export type DeviceActivity = {
  readonly attempts: Effect.Effect<ReadonlyArray<DeviceAttempt>>;
  readonly recorded: <A, R, O>(
    by: AttemptedBy,
    change: Effect.Effect<A, CatalogError, R>,
    outcomeOf: (result: Result.Result<A, CatalogError>) => O,
    attempted: (outcome: O | Unknown) => Attempted,
  ) => Effect.Effect<A, CatalogError, R>;
  readonly noted: (by: AttemptedBy, attempted: Attempted) => Effect.Effect<void>;
};

export const CallerFace = Context.Reference<Face | null>("ownmcp/engine/CallerFace", { defaultValue: () => null });

export const attemptsPerCaller = 100;

const callerOf = (by: AttemptedBy): string => {
  switch (by.kind) {
    case "owner":
      return "owner";
    case "assistant":
      return `assistant:${by.profile}`;
    case "registration":
      return `registration:${by.issuer}/${by.clientId}`;
  }
};

const kept = (attempts: ReadonlyArray<DeviceAttempt>) => {
  const counts = new Map<string, number>();
  return attempts.filter(({ by, action }) => {
    const group = action === "first sign-in" ? action : callerOf(by);
    const count = (counts.get(group) ?? 0) + 1;
    counts.set(group, count);
    return count <= attemptsPerCaller;
  });
};

const unknown: Unknown = { kind: "unknown" };

export const observedOrRefused = Result.match({
  onSuccess: (value: boolean) => ({ kind: "observed" as const, value }),
  onFailure: (error: CatalogError) => (error._tag === "SettingRefused" ? { kind: "refused" as const } : unknown),
});

export const endedOrFailed =
  <A, O>(ended: (value: A) => O) =>
  (result: Result.Result<A, CatalogError>) =>
    Result.match(result, { onSuccess: ended, onFailure: (error): Unknown | { readonly kind: "failed"; readonly error: string } => (error._tag === "OutcomeUnknown" ? unknown : { kind: "failed", error: error._tag }) });

type Save = { readonly write: (attempts: ReadonlyArray<DeviceAttempt>) => Effect.Effect<void>; readonly late: Effect.Effect<void> };

const saveWait = Duration.seconds(1);

const make = (held: Ref.Ref<ReadonlyArray<DeviceAttempt>>, { write, late }: Save): DeviceActivity => {
  const writing = Semaphore.makeUnsafe(1);
  const latest = writing.withPermits(1)(Effect.flatMap(Ref.get(held), write));
  const commit = (update: (attempts: ReadonlyArray<DeviceAttempt>) => ReadonlyArray<DeviceAttempt>) =>
    Effect.gen(function* () {
      yield* Ref.update(held, update);
      const saving = yield* Effect.forkDetach(latest);
      const saved = yield* Effect.timeoutOption(Fiber.join(saving), saveWait);
      if (Option.isNone(saved)) yield* late;
    });
  const added = (by: AttemptedBy, attempted: Attempted) =>
    Effect.gen(function* () {
      const [id, at] = [crypto.randomUUID(), yield* DateTime.now];
      yield* commit((attempts) => kept([{ id, at, by, ...attempted }, ...attempts]));
      return { id, at };
    });
  return {
    attempts: Ref.get(held),
    noted: (by, attempted) => Effect.asVoid(added(by, attempted)),
    recorded: (by, change, outcomeOf, attempted) =>
      Effect.gen(function* () {
        const { id, at } = yield* added(by, attempted(unknown));
        const result = yield* Effect.result(change);
        yield* commit((attempts) => attempts.map((attempt) => (attempt.id === id ? { id, at, by, ...attempted(outcomeOf(result)) } : attempt)));
        return yield* Effect.fromResult(result);
      }),
  };
};

export const DeviceActivity = Context.Reference<DeviceActivity>("ownmcp/engine/DeviceActivity", {
  defaultValue: () => make(Ref.makeUnsafe<ReadonlyArray<DeviceAttempt>>([]), { write: () => Effect.void, late: Effect.void }),
});

const Stored = Schema.fromJsonString(DeviceAttempts);

const decodeStored = Schema.decodeUnknownEffect(Stored);

const encodeStored = Schema.encodeEffect(Stored);

class RecordUnread extends Data.TaggedError("RecordUnread")<{ readonly absent: boolean }> {}

const loaded = (file: string) =>
  Effect.tryPromise({ try: () => fs.readFile(file, "utf8"), catch: (cause) => new RecordUnread({ absent: isAbsent(cause) }) }).pipe(
    Effect.flatMap((text) => Effect.mapError(decodeStored(text), () => new RecordUnread({ absent: false }))),
    Effect.map(({ attempts }) => attempts),
    Effect.catchTag("RecordUnread", ({ absent }) => Effect.as(absent ? Effect.void : Effect.logWarning(`The record of device changes in ${file} cannot be read, so it starts empty.`), [])),
  );

const saveIn = (file: string): Save => {
  const late = Effect.logWarning(`The record of device changes in ${file} cannot be saved, so the next start may miss the latest one.`);
  return { late, write: (attempts) => Effect.catch(Effect.flatMap(encodeStored({ attempts }), (text) => replaceFile(file, text)), () => late) };
};

export const layerDeviceActivity = (file: string) => Layer.effect(DeviceActivity)(Effect.map(Effect.flatMap(loaded(file), Ref.make), (held) => make(held, saveIn(file))));
