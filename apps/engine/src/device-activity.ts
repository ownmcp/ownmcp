import fs from "node:fs/promises";
import { type AttemptedBy, DeviceAttempt, type Face, type ListedAttempt } from "@ownmcp.dev/contracts/device-activity";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Context, Data, DateTime, Duration, Effect, Fiber, Layer, Option, Ref, Result, Schema, Semaphore } from "effect";
import { isAbsent, replaceFile } from "./staged-file.ts";

export type Attempted = { readonly [A in ListedAttempt["action"]]: Omit<Extract<ListedAttempt, { readonly action: A }>, "id" | "at" | "by"> }[ListedAttempt["action"]];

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

type Unread = { readonly unread: Schema.Json };

type Entry = DeviceAttempt | Unread;

const isRead = (entry: Entry): entry is DeviceAttempt => !("unread" in entry);

const kept = (entries: ReadonlyArray<Entry>) => {
  const counts = new Map<string, number>();
  return entries.filter((entry) => {
    if (!isRead(entry)) return true;
    const group = entry.action === "first sign-in" ? entry.action : callerOf(entry.by);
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

type Save = { readonly write: (entries: ReadonlyArray<Entry>) => Effect.Effect<void>; readonly late: Effect.Effect<void> };

const saveWait = Duration.seconds(1);

const make = (held: Ref.Ref<ReadonlyArray<Entry>>, { write, late }: Save): DeviceActivity => {
  const writing = Semaphore.makeUnsafe(1);
  const latest = writing.withPermits(1)(Effect.flatMap(Ref.get(held), write));
  const commit = (update: (entries: ReadonlyArray<Entry>) => ReadonlyArray<Entry>) =>
    Effect.gen(function* () {
      yield* Ref.update(held, update);
      const saving = yield* Effect.forkDetach(latest);
      const saved = yield* Effect.timeoutOption(Fiber.join(saving), saveWait);
      if (Option.isNone(saved)) yield* late;
    });
  const added = (by: AttemptedBy, attempted: Attempted) =>
    Effect.gen(function* () {
      const [id, at] = [crypto.randomUUID(), yield* DateTime.now];
      yield* commit((entries) => kept([{ id, at, by, ...attempted }, ...entries]));
      return { id, at };
    });
  return {
    attempts: Effect.map(Ref.get(held), (entries) => entries.filter(isRead)),
    noted: (by, attempted) => Effect.asVoid(added(by, attempted)),
    recorded: (by, change, outcomeOf, attempted) =>
      Effect.gen(function* () {
        const { id, at } = yield* added(by, attempted(unknown));
        const result = yield* Effect.result(change);
        yield* commit((entries) => entries.map((entry) => (isRead(entry) && entry.id === id ? { id, at, by, ...attempted(outcomeOf(result)) } : entry)));
        return yield* Effect.fromResult(result);
      }),
  };
};

export const DeviceActivity = Context.Reference<DeviceActivity>("ownmcp/engine/DeviceActivity", {
  defaultValue: () => make(Ref.makeUnsafe<ReadonlyArray<Entry>>([]), { write: () => Effect.void, late: Effect.void }),
});

const Stored = Schema.fromJsonString(Schema.Struct({ attempts: Schema.Array(Schema.Json) }));

const decodeStored = Schema.decodeUnknownEffect(Stored);

const encodeStored = Schema.encodeEffect(Stored);

const decodeAttempt = Schema.decodeUnknownEffect(DeviceAttempt);

const encodeAttempt = Schema.encodeEffect(DeviceAttempt);

type Loaded = ReadonlyMap<Entry, Schema.Json>;

class RecordUnread extends Data.TaggedError("RecordUnread")<{ readonly absent: boolean }> {}

const loadedEntry = (stored: Schema.Json) => Effect.map(Effect.option(decodeAttempt(stored)), (attempt): readonly [Entry, Schema.Json] => [Option.getOrElse(attempt, () => ({ unread: stored })), stored]);

const loaded = (file: string): Effect.Effect<Loaded> =>
  Effect.tryPromise({ try: () => fs.readFile(file, "utf8"), catch: (cause) => new RecordUnread({ absent: isAbsent(cause) }) }).pipe(
    Effect.flatMap((text) =>
      Effect.mapError(
        Effect.flatMap(decodeStored(text), ({ attempts }) => Effect.forEach(attempts, loadedEntry)),
        () => new RecordUnread({ absent: false }),
      ),
    ),
    Effect.map((entries): Loaded => new Map(entries)),
    Effect.tap((entries) => ([...entries.keys()].every(isRead) ? Effect.void : Effect.logWarning(`The record of device changes in ${file} has entries that this version cannot read. They stay in the file.`))),
    Effect.catchTag("RecordUnread", ({ absent }) => Effect.as(absent ? Effect.void : Effect.logWarning(`The record of device changes in ${file} cannot be read, so it starts empty.`), new Map<Entry, Schema.Json>())),
  );

const saveIn = (file: string, before: Loaded): Save => {
  const late = Effect.logWarning(`The record of device changes in ${file} cannot be saved, so the next start may miss the latest one.`);
  const storedOf = (entry: Entry) => {
    if (!isRead(entry)) return Effect.succeed(entry.unread);
    const stored = before.get(entry);
    return stored === undefined ? encodeAttempt(entry) : Effect.succeed(stored);
  };
  return { late, write: (entries) => Effect.catch(Effect.forEach(entries, storedOf).pipe(Effect.flatMap((stored) => encodeStored({ attempts: stored })), Effect.flatMap((text) => replaceFile(file, text))), () => late) };
};

export const layerDeviceActivity = (file: string) =>
  Layer.effect(DeviceActivity)(Effect.flatMap(loaded(file), (before) => Effect.map(Ref.make<ReadonlyArray<Entry>>([...before.keys()]), (held) => make(held, saveIn(file, before)))));
