import { ClassResult, DataClass, DataDeletion } from "@ownmcp.dev/contracts/account-data";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect, Schema, Stream, SubscriptionRef } from "effect";
import { Command } from "effect/ui";
import { engine } from "$lib/shell.ts";
import { nextTurn, Turn } from "$lib/turn.ts";

export const Deletion = Schema.Union([
  Schema.Struct({ step: Schema.Literal("removing"), late: Schema.Boolean }),
  Schema.Struct({ step: Schema.Literal("deleting"), before: Schema.Array(ClassResult), recordings: Schema.Boolean }),
  Schema.Struct({ step: Schema.Literal("answered"), at: Turn, state: DataDeletion.fields.state, classes: Schema.Array(ClassResult) }),
  Schema.Struct({ step: Schema.Literal("stopped"), at: Turn, during: Schema.Literals(["removing", "deleting"]), error: CatalogError, over: Schema.Boolean }),
]);

export type Deletion = typeof Deletion.Type;

export const Deleted = Schema.Struct({ account: Schema.String, label: Schema.String, site: Schema.NullOr(Schema.String) });

type Deleted = typeof Deleted.Type;

const lastDeleted = Effect.runSync(SubscriptionRef.make<Deleted | null>(null));

export const deletedLast = SubscriptionRef.changes(lastDeleted);

export const forgetDeleted = SubscriptionRef.set(lastDeleted, null);

const untold = new Map<string, Deleted>();

const tell = (account: string) =>
  Effect.suspend(() => {
    const deleted = untold.get(account);
    untold.delete(account);
    return deleted === undefined ? Effect.void : SubscriptionRef.set(lastDeleted, deleted);
  });

const deletions = Effect.runSync(SubscriptionRef.make<ReadonlyMap<string, Deletion>>(new Map()));

const current = (account: string) => Effect.map(SubscriptionRef.get(deletions), (all) => all.get(account) ?? null);

const record = (account: string, deletion: Deletion) => SubscriptionRef.update(deletions, (all) => new Map(all).set(account, deletion));

const keeping = (kept: (deletion: Deletion, account: string) => Deletion | null) =>
  SubscriptionRef.update(
    deletions,
    (all) =>
      new Map(
        [...all].flatMap(([account, deletion]) => {
          const next = kept(deletion, account);
          return next === null ? [] : [[account, next] as const];
        }),
      ),
  );

const settled = (deletion: Deletion, connected: boolean, asked: Turn): Deletion | null => {
  if (deletion.step === "removing" || deletion.step === "deleting" || asked <= deletion.at) return deletion;
  if (deletion.step === "answered") return connected ? null : deletion;
  if (!connected) return deletion.over ? null : deletion;
  if (deletion.over) return deletion;
  const explains = deletion.during === "removing" || deletion.error._tag === "InputInvalid";
  return explains ? { ...deletion, over: true } : null;
};

const endsUnlisted = (deletion: Deletion, asked: Turn) => {
  if (deletion.step === "answered") return deletion.state === "deleting" && asked > deletion.at;
  return deletion.step === "stopped" && deletion.during === "deleting" && !deletion.over && (deletion.error._tag === "OutcomeUnknown" || deletion.error._tag === "InputInvalid") && asked > deletion.at;
};

export const settleDeletions = ({ listed, connected }: { readonly listed: ReadonlySet<string>; readonly connected: ReadonlySet<string> }, asked: Turn) =>
  Effect.gen(function* () {
    for (const [account, deletion] of yield* SubscriptionRef.get(deletions)) if (!listed.has(account) && endsUnlisted(deletion, asked)) yield* tell(account);
    yield* keeping((deletion, account) => settled(deletion, connected.has(account), asked));
  });

export const forgetDeletion = (account: string) => keeping((deletion, other) => (other === account && deletion.step !== "deleting" ? null : deletion));

export const forgetEnded = (account: string) => keeping((deletion, other) => (other === account && (deletion.step === "stopped" || deletion.step === "answered") ? null : deletion));

const forgetStopped = (account: string) => keeping((deletion, other) => (other === account && deletion.step === "stopped" ? null : deletion));

export const deletionOf = (account: string) => Stream.ensuring(Stream.changes(Stream.map(SubscriptionRef.changes(deletions), (all) => all.get(account) ?? null)), forgetStopped(account));

const removed = (account: string) =>
  Effect.raceFirst(
    Effect.scoped(Effect.flatMap(engine, (client) => client["account disconnect"]({ account }))),
    Effect.andThen(Effect.sleep("10 seconds"), Effect.andThen(keeping((deletion, other) => (other === account && deletion.step === "removing" ? { ...deletion, late: true } : deletion)), Effect.never)),
  );

const whileRemoving = (account: string, next: Effect.Effect<void>) => Effect.flatMap(current(account), (now) => (now?.step === "removing" ? next : Effect.void));

const erased = (account: string) => Effect.scoped(Effect.flatMap(engine, (client) => client["account delete-data"]({ account, classes: DataClass.literals })));

const stoppedDuring = (account: string, during: "removing" | "deleting") => (error: CatalogError) => Effect.suspend(() => record(account, { step: "stopped", at: nextTurn(), during, error, over: false }));

export const hasRecordings = (account: string) =>
  Effect.raceFirst(
    Effect.scoped(Effect.flatMap(engine, (client) => client["capture delete"]({}))).pipe(
      Effect.map(({ owners }) => owners.some((owner) => "account" in owner && owner.account === account)),
      Effect.orElseSucceed(() => true),
    ),
    Effect.as(Effect.sleep("2 seconds"), true),
  );

const deleted = (account: string, before: ReadonlyArray<ClassResult>, recordings: boolean) =>
  Effect.gen(function* () {
    yield* record(account, { step: "deleting", before, recordings });
    const told = (classes: ReadonlyArray<ClassResult>) => (recordings ? classes : classes.filter(({ name, result }) => name !== "capture" || result !== "erased"));
    yield* Effect.matchEffect(erased(account), {
      onFailure: stoppedDuring(account, "deleting"),
      onSuccess: ({ state, classes }) =>
        Effect.andThen(
          state === "erased" ? tell(account) : Effect.void,
          Effect.suspend(() => record(account, { step: "answered", at: nextTurn(), state, classes: told(classes) })),
        ),
    });
  });

export class DeleteData extends Command.Service<DeleteData>()("ownmcp/DeleteData", {
  args: { ...Deleted.fields, connected: Schema.Boolean, recordings: Schema.Boolean },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(({ account, label, site, connected, recordings }) =>
    Effect.gen(function* () {
      const before = yield* current(account);
      if (before?.step === "removing" || before?.step === "deleting") return false;
      untold.set(account, { account, label, site });
      const answered = before?.step === "answered" ? before.classes : [];
      const deletes = deleted(account, answered, recordings || answered.some(({ name }) => name === "capture"));
      const run = connected
        ? Effect.andThen(
            record(account, { step: "removing", late: false }),
            Effect.matchEffect(removed(account), { onFailure: (error) => whileRemoving(account, stoppedDuring(account, "removing")(error)), onSuccess: () => whileRemoving(account, deletes) }),
          )
        : deletes;
      yield* Effect.forkDetach(run, { startImmediately: true });
      return true;
    }),
  );
}

export const storedBytes = (account: string) =>
  Effect.scoped(Effect.flatMap(engine, (client) => client["storage show"]({}))).pipe(
    Effect.map(({ accounts }) => accounts.find(({ selector }) => selector === account)?.apparent ?? null),
    Effect.orElseSucceed(() => null),
  );
