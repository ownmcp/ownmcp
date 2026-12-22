import { createHmac } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { Effect, Exit, Schema } from "effect";
import type { Fence } from "./fence.ts";
import type { StoreRetired } from "./lifetime.ts";
import { availableAt, type Bytes, type Copy, type CopyKind, copyPaths, type Host, identityOf, type Inventory, inventory, type MirrorRoot, nodeHost, stagedSelectorOf, unknownAs } from "./storage.ts";

export interface Lease {
  readonly exclusive: <A, E, R>(account: string, work: () => Effect.Effect<A, E, R>) => Effect.Effect<A, E | StoreRetired, R>;
}

export type SkipReason = "Leased" | "Unverifiable" | "Replaced" | "Unknown";

export interface Selection {
  readonly id: string;
  readonly kind: CopyKind;
  readonly account: string;
  readonly destination: string;
  readonly releases: Bytes;
  readonly exclusive: "known" | "unknown";
}

export interface ReclaimResult {
  readonly completed: ReadonlyArray<string>;
  readonly remaining: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<{ readonly id: string; readonly reason: SkipReason }>;
  readonly capacity: { readonly destination: string | undefined; readonly available: Bytes };
}

export class ReclaimIoFailed extends Schema.TaggedError<ReclaimIoFailed>()("ReclaimIoFailed", { operation: Schema.Literals(["readIntent", "writeIntent", "unlink"]), detail: Schema.String }) {}

const ioFailed = (operation: ReclaimIoFailed["operation"]) => (cause: unknown) => new ReclaimIoFailed({ operation, detail: cause instanceof Error ? cause.message : String(cause) });

export class ReclaimRefused extends Schema.TaggedError<ReclaimRefused>()("ReclaimRefused", { reason: Schema.Literals(["MixedDestinations"]) }) {}

export type Admit<E> = (owners: ReadonlyArray<string | undefined>) => Effect.Effect<void, E>;

export const ownerAdmits: Admit<never> = () => Effect.void;

export interface ReclaimOptions {
  readonly root: MirrorRoot;
  readonly secret: Uint8Array;
  readonly ledger: string;
  readonly installation: string;
  readonly lease: Lease;
  readonly owners: Pick<Fence, "rotations" | "pending">;
  readonly selected: (account: string) => Effect.Effect<string | undefined>;
  readonly usable: (account: string, generation: string) => Effect.Effect<boolean>;
  readonly host?: Host;
  readonly at?: (file: string) => Effect.Effect<void>;
}

const Recorded = Schema.Struct({ file: Schema.String, identity: Schema.String });
type Recorded = typeof Recorded.Type;

const Intent = Schema.Struct({
  id: Schema.String,
  slot: Schema.String,
  kind: Schema.Literals(["migrationCopy", "stagedGeneration", "stagedSelector"]),
  account: Schema.String,
  generation: Schema.NullOr(Schema.String),
  destination: Schema.String,
  primary: Schema.String,
  files: Schema.Array(Recorded),
});
type Intent = typeof Intent.Type;
const intentJson = Schema.fromJsonString(Intent);
const decodeIntent = Schema.decodeUnknownSync(intentJson);
const encodeIntent = Schema.encodeSync(intentJson);

const idPattern = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})$/u;

const synced = (file: string, flags: string, write: (handle: number) => void = () => undefined) => {
  const handle = openSync(file, flags, 0o600);
  try {
    write(handle);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
};

const absent = (cause: unknown) => typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";

const eligible = (found: Inventory, copy: Copy) => {
  const selected = found.selected.get(copy.account);
  if (selected === undefined) return false;
  if (copy.items.some((item) => item.identity === undefined)) return false;
  return found.items.some((item) => item.category === "database" && item.account === copy.account && item.generation === selected);
};

export const reclaimableIn = (found: Inventory) => found.copies.filter((copy) => eligible(found, copy));

export const makeReclaimer = (options: ReclaimOptions) => {
  const { root } = options;
  const host = options.host ?? nodeHost;
  const at = options.at ?? (() => Effect.void);

  const mac = (parts: ReadonlyArray<string>) => createHmac("sha256", options.secret).update(JSON.stringify(parts)).digest("base64url").slice(0, 22);
  const slotAt = (account: string, primary: string) => mac(["slot", account, path.relative(path.join(root.path, account), primary)]);
  const idOf = (copy: Copy) => `${slotAt(copy.account, copy.primary)}.${mac(["check", ...copy.items.map((item) => item.identity ?? "unreadable").toSorted()])}`;

  const scanned = inventory({ roots: [root], selected: options.selected, host });

  const offeredIn = (found: Inventory) => reclaimableIn(found).map((copy) => ({ id: idOf(copy), copy }));

  const selections = Effect.map(scanned, (found) =>
    offeredIn(found).map(({ id, copy }): Selection => ({ id, kind: copy.kind, account: copy.account, destination: copy.destination, releases: copy.releases, exclusive: copy.exclusive })),
  );

  const directorySynced = (directory: string) => {
    if (process.platform !== "win32") host.syncDirectory(directory);
  };

  const ledgerPath = Effect.try({
    try: () => {
      const top = path.resolve(options.installation);
      for (let directory = path.resolve(options.ledger); directory !== path.dirname(directory); directory = path.dirname(directory)) {
        directorySynced(directory);
        if (directory === top) return;
      }
    },
    catch: ioFailed("writeIntent"),
  });

  const intentFile = (slot: string) => path.join(options.ledger, `${slot}.json`);

  const intentOf = (slot: string) =>
    Effect.try({
      try: (): Intent | undefined => {
        const file = intentFile(slot);
        return existsSync(file) ? decodeIntent(readFileSync(file, "utf8")) : undefined;
      },
      catch: ioFailed("readIntent"),
    });

  const written = (intent: Intent) =>
    Effect.try({
      try: () => {
        mkdirSync(options.ledger, { recursive: true });
        const file = intentFile(intent.slot);
        const staged = `${file}.staged`;
        synced(staged, "w", (handle) => writeSync(handle, encodeIntent(intent)));
        renameSync(staged, file);
        directorySynced(options.ledger);
      },
      catch: ioFailed("writeIntent"),
    });

  const forgotten = (intent: Intent) =>
    Effect.try({
      try: () => {
        for (const directory of new Set(intent.files.map(({ file }) => path.dirname(file)))) if (existsSync(directory)) directorySynced(directory);
        const file = intentFile(intent.slot);
        if (existsSync(file) && decodeIntent(readFileSync(file, "utf8")).id !== intent.id) return;
        rmSync(file, { force: true });
        directorySynced(options.ledger);
      },
      catch: ioFailed("writeIntent"),
    });

  const pendingIntents = Effect.try({
    try: () => (lstatSync(options.ledger, { throwIfNoEntry: false }) === undefined ? [] : readdirSync(options.ledger).filter((name) => name.endsWith(".json")).map((name) => decodeIntent(readFileSync(path.join(options.ledger, name), "utf8")))),
    catch: ioFailed("readIntent"),
  });

  const knownSlots = (found: Inventory) => {
    const slots = new Map<string, { readonly status: "Leased" | "Absent"; readonly account: string }>();
    for (const [account, selected] of found.selected) {
      slots.set(slotAt(account, stagedSelectorOf(root, account)), { status: "Absent", account });
      let generations: ReadonlyArray<string> = [];
      try {
        generations = host.readdir(path.join(root.path, account));
      } catch {
        generations = [];
      }
      for (const generation of generations) {
        const { store, migration } = copyPaths(root, account, generation);
        slots.set(slotAt(account, migration), { status: "Absent", account });
        slots.set(slotAt(account, store), { status: generation === selected ? "Leased" : "Absent", account });
      }
    }
    return slots;
  };

  const identityAt = (file: string) => {
    try {
      return identityOf(host.lstat(file));
    } catch (cause) {
      if (absent(cause)) return undefined;
      throw cause;
    }
  };

  const unlinked = (recorded: Recorded, slot: string) =>
    Effect.try({
      try: (): "done" | "replaced" => {
        const tomb = `${recorded.file}.reclaim-${slot}`;
        if (identityAt(tomb) === recorded.identity) {
          rmSync(tomb);
          return "done";
        }
        const now = identityAt(recorded.file);
        if (now === undefined) return "done";
        if (now !== recorded.identity) return "replaced";
        renameSync(recorded.file, tomb);
        if (identityAt(tomb) !== recorded.identity) {
          try {
            linkSync(tomb, recorded.file);
            rmSync(tomb);
          } catch {
            return "replaced";
          }
          return "replaced";
        }
        rmSync(tomb);
        return "done";
      },
      catch: ioFailed("unlink"),
    });

  type Outcome = { readonly id: string; readonly outcome: "completed" | "remaining" } | { readonly id: string; readonly outcome: "skipped"; readonly reason: SkipReason };
  type Plan = { readonly id: string; readonly intent: Intent; readonly recorded: boolean; readonly retired?: Intent };

  const swept = (intent: Intent) =>
    Effect.gen(function* () {
      let replaced = false;
      for (const recorded of intent.files.toSorted((left, right) => Number(left.file === intent.primary) - Number(right.file === intent.primary))) {
        const exit = yield* Effect.exit(unlinked(recorded, intent.slot));
        if (Exit.isFailure(exit)) return undefined;
        if (exit.value === "replaced") replaced = true;
        yield* at(recorded.file);
      }
      return Exit.isSuccess(yield* Effect.exit(forgotten(intent))) ? { replaced } : undefined;
    });

  const removed = (plan: Plan, settled: Set<string>) =>
    Effect.gen(function* () {
      const { id, intent } = plan;
      const remaining = { id, outcome: "remaining" } satisfies Outcome;
      if (plan.recorded && settled.has(intent.id)) return { id, outcome: "completed" } satisfies Outcome;
      if (!plan.recorded) {
        const current = yield* Effect.exit(intentOf(intent.slot));
        if (Exit.isFailure(current) || current.value?.id !== plan.retired?.id) return remaining;
      }
      if (plan.retired !== undefined) {
        if (Exit.isFailure(yield* Effect.exit(ledgerPath)) || (yield* swept(plan.retired)) === undefined) return remaining;
        settled.add(plan.retired.id);
      }
      if (!plan.recorded && Exit.isFailure(yield* Effect.exit(written(intent)))) return remaining;
      if (Exit.isFailure(yield* Effect.exit(ledgerPath))) return remaining;
      const done = yield* swept(intent);
      if (done === undefined) return remaining;
      settled.add(intent.id);
      return done.replaced && !plan.recorded ? ({ id, outcome: "skipped", reason: "Replaced" } satisfies Outcome) : ({ id, outcome: "completed" } satisfies Outcome);
    });

  const owned = (account: string, plans: ReadonlyArray<Plan>) =>
    Effect.gen(function* () {
      const all = (reason: SkipReason) => plans.map((plan): Outcome => ({ id: plan.id, outcome: "skipped", reason }));
      const rotations = yield* Effect.orElseSucceed(options.owners.rotations, () => undefined);
      const pending = yield* Effect.orElseSucceed(options.owners.pending, () => undefined);
      if (rotations === undefined || pending === undefined) return all("Unverifiable");
      if (rotations.some((row) => row.account === account) || pending.some((row) => row.account === account)) return all("Leased");
      const selected = yield* options.selected(account);
      if (selected === undefined || !(yield* options.usable(account, selected))) return all("Unverifiable");
      const outcomes: Array<Outcome> = [];
      const settled = new Set<string>();
      for (const plan of plans) {
        if (plan.intent.kind === "stagedGeneration" && plan.intent.generation === selected) outcomes.push({ id: plan.id, outcome: "skipped", reason: "Leased" });
        else outcomes.push(yield* removed(plan, settled));
      }
      return outcomes;
    });

  const settled = (plans: ReadonlyArray<Plan>) =>
    Effect.gen(function* () {
      const accounts = new Map<string, Array<Plan>>();
      for (const plan of plans) accounts.set(plan.intent.account, [...(accounts.get(plan.intent.account) ?? []), plan]);
      const outcomes: Array<Outcome> = [];
      for (const [account, members] of accounts) {
        const exit = yield* Effect.exit(options.lease.exclusive(account, () => owned(account, members)));
        if (Exit.isSuccess(exit)) outcomes.push(...exit.value);
        else outcomes.push(...members.map((plan): Outcome => ({ id: plan.id, outcome: "skipped", reason: "Leased" })));
      }
      return outcomes;
    });

  const grouped = (outcomes: ReadonlyArray<Outcome>) => ({
    completed: outcomes.flatMap((entry) => (entry.outcome === "completed" ? [entry.id] : [])),
    remaining: outcomes.flatMap((entry) => (entry.outcome === "remaining" ? [entry.id] : [])),
    skipped: outcomes.flatMap((entry) => (entry.outcome === "skipped" ? [{ id: entry.id, reason: entry.reason }] : [])),
  });

  const directoryOf = (account: string) => {
    const directory = path.join(root.path, account);
    try {
      const stats = host.lstat(directory);
      return stats.isDirectory() ? { directory, destination: String(stats.dev) } : undefined;
    } catch {
      return undefined;
    }
  };

  const sampledAt = (owners: ReadonlyArray<string | undefined>) =>
    Effect.gen(function* () {
      for (const owner of owners) {
        const found = owner === undefined ? undefined : directoryOf(owner);
        if (found !== undefined) return { destination: found.destination, available: (yield* availableAt(found.directory, host)).available };
      }
      return undefined;
    });

  const reclaim = <E>(ids: ReadonlyArray<string>, admit: Admit<E>) =>
    Effect.gen(function* () {
      const found = yield* scanned;
      const offered = new Map(offeredIn(found).map(({ id, copy }) => [id, copy]));
      const bySlot = new Map(found.copies.map((copy) => [slotAt(copy.account, copy.primary), copy]));
      const slots = knownSlots(found);
      const outcomes: Array<Outcome> = [];
      const plans: Array<Plan> = [];
      const owners: Array<string | undefined> = [];
      for (const id of new Set(ids)) {
        const slot = idPattern.exec(id)?.[1];
        if (slot === undefined) {
          owners.push(undefined);
          outcomes.push({ id, outcome: "skipped", reason: "Unknown" });
          continue;
        }
        const read = yield* Effect.exit(intentOf(slot));
        if (Exit.isFailure(read)) {
          owners.push(undefined);
          outcomes.push({ id, outcome: "skipped", reason: "Unverifiable" });
          continue;
        }
        const retained = read.value;
        if (retained?.id === id) {
          owners.push(retained.account);
          plans.push({ id, intent: retained, recorded: true });
          continue;
        }
        const copy = offered.get(id);
        owners.push(copy?.account ?? bySlot.get(slot)?.account ?? slots.get(slot)?.account);
        if (copy !== undefined) {
          const files = copy.items.flatMap((item) => (item.identity === undefined ? [] : [{ file: item.file, identity: item.identity }]));
          const intent = { id, slot, kind: copy.kind, account: copy.account, generation: copy.generation ?? null, destination: copy.destination, primary: copy.primary, files };
          plans.push({ id, recorded: false, intent, ...(retained === undefined ? {} : { retired: retained }) });
          continue;
        }
        const other = bySlot.get(slot);
        if (other !== undefined) {
          outcomes.push({ id, outcome: "skipped", reason: eligible(found, other) ? "Replaced" : "Unverifiable" });
          continue;
        }
        const known = slots.get(slot)?.status;
        if (known === "Absent") outcomes.push({ id, outcome: "completed" });
        else outcomes.push({ id, outcome: "skipped", reason: known ?? "Unknown" });
      }
      yield* admit(owners);
      const destinations = new Set(plans.map((plan) => plan.intent.destination));
      if (destinations.size > 1) return yield* new ReclaimRefused({ reason: "MixedDestinations" });
      outcomes.push(...(yield* settled(plans)));
      const [first] = plans;
      const capacity =
        first === undefined
          ? ((yield* sampledAt(owners)) ?? { destination: undefined, available: unknownAs("notReported") })
          : { destination: first.intent.destination, available: (yield* availableAt(path.dirname(first.intent.primary), host)).available };
      return { ...grouped(outcomes), capacity } satisfies ReclaimResult;
    });

  const recovered = Effect.flatMap(pendingIntents, (intents) => Effect.map(settled(intents.map((intent) => ({ id: intent.id, intent, recorded: true }))), grouped));

  return { offeredIn, selections, reclaim, recovered };
};
