import fs from "node:fs/promises";
import { type AttemptedBy, type AutostartOutcome, type DeviceAttempt, DeviceAttempts, type Face } from "@ownmcp/contracts/device-activity";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { Context, Data, DateTime, Effect, Layer, Result, Schema, SynchronizedRef } from "effect";
import { isAbsent, replaceFile } from "./staged-file.ts";

export type DeviceActivity = {
  readonly attempts: Effect.Effect<ReadonlyArray<DeviceAttempt>>;
  readonly autostart: (by: AttemptedBy, wanted: boolean, change: Effect.Effect<boolean, CatalogError>) => Effect.Effect<boolean, CatalogError>;
};

export const CallerFace = Context.Reference<Face | null>("ownmcp/engine/CallerFace", { defaultValue: () => null });

export const attemptsPerCaller = 100;

const callerOf = (by: AttemptedBy) => (by.kind === "owner" ? "owner" : `assistant:${by.profile}`);

const kept = (attempts: ReadonlyArray<DeviceAttempt>) => {
  const counts = new Map<string, number>();
  return attempts.filter(({ by }) => {
    const caller = callerOf(by);
    const count = (counts.get(caller) ?? 0) + 1;
    counts.set(caller, count);
    return count <= attemptsPerCaller;
  });
};

const outcomeOf = Result.match({
  onSuccess: (value: boolean): AutostartOutcome => ({ kind: "observed", value }),
  onFailure: (error: CatalogError): AutostartOutcome => ({ kind: error._tag === "SettingRefused" ? "refused" : "unknown" }),
});

const make = (held: SynchronizedRef.SynchronizedRef<ReadonlyArray<DeviceAttempt>>, save: (attempts: ReadonlyArray<DeviceAttempt>) => Effect.Effect<void>): DeviceActivity => {
  const commit = (update: (attempts: ReadonlyArray<DeviceAttempt>) => ReadonlyArray<DeviceAttempt>) =>
    SynchronizedRef.updateEffect(held, (attempts) => {
      const next = update(attempts);
      return Effect.as(save(next), next);
    });
  return {
    attempts: SynchronizedRef.get(held),
    autostart: (by, wanted, change) =>
      Effect.gen(function* () {
        const id = crypto.randomUUID();
        const at = yield* DateTime.now;
        yield* commit((attempts) => kept([{ id, at, by, action: "settings set", target: "autostart", wanted, outcome: { kind: "unknown" } }, ...attempts]));
        const result = yield* Effect.result(change);
        yield* commit((attempts) => attempts.map((attempt) => (attempt.id === id ? { ...attempt, outcome: outcomeOf(result) } : attempt)));
        return yield* Effect.fromResult(result);
      }),
  };
};

export const DeviceActivity = Context.Reference<DeviceActivity>("ownmcp/engine/DeviceActivity", {
  defaultValue: () => make(SynchronizedRef.makeUnsafe<ReadonlyArray<DeviceAttempt>>([]), () => Effect.void),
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

const saved = (file: string) => (attempts: ReadonlyArray<DeviceAttempt>) =>
  Effect.catch(
    Effect.flatMap(encodeStored({ attempts }), (text) => replaceFile(file, text)),
    () => Effect.logWarning(`The record of device changes in ${file} cannot be saved, so the next start may miss the latest one.`),
  );

export const layerDeviceActivity = (file: string) => Layer.effect(DeviceActivity)(Effect.map(Effect.flatMap(loaded(file), SynchronizedRef.make), (held) => make(held, saved(file))));
