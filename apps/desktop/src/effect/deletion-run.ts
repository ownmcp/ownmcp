import { AccountFiles, ClassResult, DataDeletion, FilesChoice, FilesHeld, FolderOpened } from "@ownmcp.dev/contracts/account-data";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect, Schema, Stream, SubscriptionRef } from "effect";
import { Command } from "effect/ui";
import { rereads, waitingText } from "$lib/current.ts";
import { engine } from "$lib/shell.ts";
import { nextTurn, Turn } from "$lib/turn.ts";

const answerWait = "2 seconds";

const ofFiles = { held: Schema.NullOr(FilesHeld), total: Schema.NullOr(Schema.Number), hasFiles: Schema.Boolean };

export const Deletion = Schema.Union([
  Schema.Struct({ step: Schema.Literal("removing"), late: Schema.Boolean }),
  Schema.Struct({ step: Schema.Literal("deleting"), before: Schema.Array(ClassResult), recordings: Schema.Boolean, ...ofFiles }),
  Schema.Struct({ step: Schema.Literal("answered"), at: Turn, state: DataDeletion.fields.state, classes: Schema.Array(ClassResult), ...ofFiles }),
  Schema.Struct({ step: Schema.Literal("stopped"), at: Turn, during: Schema.Literals(["removing", "deleting"]), error: CatalogError, over: Schema.Boolean, before: Schema.Array(ClassResult), ...ofFiles }),
]);

export type Deletion = typeof Deletion.Type;

const named = { account: Schema.String, label: Schema.String, site: Schema.NullOr(Schema.String) };

export const Deleted = Schema.Struct({ ...named, kept: Schema.Boolean });

type Deleted = typeof Deleted.Type;

const lastDeleted = Effect.runSync(SubscriptionRef.make<Deleted | null>(null));

export const deletedLast = SubscriptionRef.changes(lastDeleted);

export const forgetDeleted = SubscriptionRef.set(lastDeleted, null);

const untold = new Map<string, Omit<Deleted, "kept"> & { readonly files: FilesChoice }>();

const tell = (account: string, keeps: (files: FilesChoice) => Effect.Effect<boolean>) =>
  Effect.suspend(() => {
    const deleted = untold.get(account);
    untold.delete(account);
    if (deleted === undefined) return Effect.void;
    const { files, ...which } = deleted;
    return Effect.flatMap(keeps(files), (kept) => SubscriptionRef.set(lastDeleted, { ...which, kept }));
  });

const erased = (account: string, files: FilesChoice) => Effect.scoped(Effect.flatMap(engine, (client) => client["account delete"]({ account, files })));

const keptOf = (account: string) =>
  Effect.raceFirst(
    Effect.orElseSucceed(
      Effect.map(erased(account, "keep"), ({ kept }) => kept),
      () => false,
    ),
    Effect.as(Effect.sleep(answerWait), false),
  );

const deletions = Effect.runSync(SubscriptionRef.make<ReadonlyMap<string, Deletion>>(new Map()));

export const allDeletions = SubscriptionRef.changes(deletions);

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
    for (const [account, deletion] of yield* SubscriptionRef.get(deletions)) if (!listed.has(account) && endsUnlisted(deletion, asked)) yield* Effect.forkDetach(tell(account, (files) => (files === "keep" ? keptOf(account) : Effect.succeed(false))), { startImmediately: true });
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

type Sent = Pick<Extract<Deletion, { readonly step: "deleting" }>, "before" | "held" | "total" | "hasFiles">;

const stopped = (account: string, error: CatalogError, how: Sent & { readonly during: "removing" | "deleting" }) =>
  Effect.suspend(() => record(account, { step: "stopped", at: nextTurn(), error, over: false, ...how }));

export const hasRecordings = (account: string) =>
  Effect.raceFirst(
    Effect.scoped(Effect.flatMap(engine, (client) => client["capture delete"]({}))).pipe(
      Effect.map(({ owners }) => owners.some((owner) => "account" in owner && owner.account === account)),
      Effect.orElseSucceed(() => true),
    ),
    Effect.as(Effect.sleep(answerWait), true),
  );

const deleted = (account: string, files: FilesChoice, sent: Sent, recordings: boolean) =>
  Effect.gen(function* () {
    yield* record(account, { step: "deleting", recordings, ...sent });
    const told = (classes: ReadonlyArray<ClassResult>) => (recordings ? classes : classes.filter(({ name, result }) => name !== "capture" || result !== "erased"));
    yield* Effect.matchEffect(erased(account, files), {
      onFailure: (error) => stopped(account, error, { ...sent, during: "deleting" }),
      onSuccess: ({ state, classes, files: held, kept }) =>
        Effect.andThen(
          state === "erased" ? tell(account, () => Effect.succeed(kept)) : Effect.void,
          Effect.suspend(() => record(account, { step: "answered", at: nextTurn(), state, classes: told(classes), held, total: sent.total, hasFiles: sent.hasFiles })),
        ),
    });
  });

export class DeleteData extends Command.Service<DeleteData>()("ownmcp/DeleteData", {
  args: { ...named, connected: Schema.Boolean, recordings: Schema.Boolean, files: FilesChoice, ...ofFiles },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(({ account, label, site, connected, recordings, files, held, total, hasFiles }) =>
    Effect.gen(function* () {
      const before = yield* current(account);
      if (before?.step === "removing" || before?.step === "deleting") return false;
      untold.set(account, { account, label, site, files });
      const answered = before?.step === "answered" ? before.classes : (before?.before ?? []);
      const sent = { before: answered, held, total, hasFiles };
      const deletes = deleted(account, files, sent, recordings || answered.some(({ name }) => name === "capture"));
      const run = connected
        ? Effect.andThen(
            record(account, { step: "removing", late: false }),
            Effect.matchEffect(removed(account), { onFailure: (error) => whileRemoving(account, stopped(account, error, { during: "removing", before: [], held: null, total: null, hasFiles: false })), onSuccess: () => whileRemoving(account, deletes) }),
          )
        : deletes;
      yield* Effect.forkDetach(run, { startImmediately: true });
      return true;
    }),
  );
}

export const FilesRead = Schema.Union([
  Schema.Struct({ step: Schema.Literal("reading") }),
  Schema.Struct({ step: Schema.Literal("unknown") }),
  Schema.Struct({ step: Schema.Literal("read"), asked: Turn, files: AccountFiles }),
]);

export type FilesRead = typeof FilesRead.Type;

const asksFiles = (account: string) =>
  Effect.suspend(() => {
    const asked = nextTurn();
    return Effect.scoped(Effect.flatMap(engine, (client) => client["account files"]({ account }))).pipe(
      Effect.map((files): FilesRead => ({ step: "read", asked, files })),
      Effect.orElseSucceed((): FilesRead => ({ step: "unknown" })),
    );
  });

export const readFiles = (account: string) => Effect.raceFirst(asksFiles(account), Effect.as(Effect.sleep(answerWait), { step: "unknown" } satisfies FilesRead));

export const filesOf = (account: string): Stream.Stream<FilesRead | null> =>
  Stream.concat(
    Stream.make<ReadonlyArray<FilesRead | null>>({ step: "reading" }),
    Stream.merge(
      Stream.switchMap(Stream.filter(rereads, (phase) => waitingText(phase) === null && phase !== "stopped"), () => Stream.fromEffect(asksFiles(account))),
      Stream.fromEffect(Effect.as(Effect.sleep(answerWait), null)),
    ),
  );

export const FolderNote = Schema.NullOr(Schema.Literals(["opening", ...FolderOpened.fields.result.literals]));

export type FolderNote = typeof FolderNote.Type;

export class OpenFolder extends Command.Service<OpenFolder>()("ownmcp/OpenFolder", { args: { account: Schema.String }, success: FolderOpened.fields.result }) {
  static readonly layer = this.toLayer(({ account }) =>
    Effect.scoped(Effect.flatMap(engine, (client) => client["account open-folder"]({ account }))).pipe(
      Effect.map(({ result }) => result),
      Effect.orElseSucceed(() => "failed" as const),
    ),
  );
}

export const storedBytes = (account: string) =>
  Effect.scoped(Effect.flatMap(engine, (client) => client["storage show"]({}))).pipe(
    Effect.map(({ accounts }) => accounts.find(({ selector }) => selector === account)?.apparent ?? null),
    Effect.orElseSucceed(() => null),
  );
