import { accountLayout, type ProcessTable } from "@ownmcp.dev/browser/profile";
import { processTable } from "@ownmcp.dev/browser/processes";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Fence, Person, Removal } from "@ownmcp.dev/mirror/fence";
import { Cause, Context, Duration, Effect, Exit, Latch, Layer, type Redacted } from "effect";
import fs from "node:fs/promises";
import { freshSelector } from "./account-registry.ts";
import { AccountTurns } from "./account-turns.ts";
import { type AccountLimit, AccountRegistry, type Publication, type Registered } from "./accounts.ts";
import { privateFolder } from "./bridge/private-folder.ts";
import type { SignedSession } from "./bridge/session.ts";
import { removed } from "./browser-folder.ts";
import type { Candidate } from "./candidates.ts";
import { described, Mirror, storeLockedBy } from "./daemon.ts";
import { AccountLease } from "./dispatch.ts";
import { DeviceJournal, DeviceStores, FenceStore } from "./platform.ts";
import { happened, isConnected, isDisconnected, ruledOn, startRuledOn } from "./publication-rule.ts";

export type Prepared = Candidate & { readonly attempt: string; readonly site?: string | undefined };

export type Session = Redacted.Redacted<SignedSession>;

export type SignedIn = {
  readonly session: Session;
  readonly isFree: (account: string) => boolean;
  readonly freed: (account: string, isConnected: boolean) => Effect.Effect<void, CatalogError>;
  readonly away: <A, E>(account: string, work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly repairs?: { readonly account: string; readonly connection: number };
};

type Freed = { readonly account: string; readonly isConnected: boolean };

type Connected = { readonly _tag: "Connected"; readonly account: string; readonly connection: number };

type Refused = { readonly _tag: "Refused"; readonly reason: Extract<Publication, { readonly _tag: "Void" }>["reason"] };

export type Confirmed = Connected | Refused;

export type Published = Confirmed | { readonly _tag: "AlreadyConnected"; readonly account: string } | { readonly _tag: "Ended" };

export class SavedAccounts extends Context.Service<
  SavedAccounts,
  {
    readonly prepare: (integration: string, site?: string, attempt?: string) => Effect.Effect<Prepared, CatalogError>;
    readonly publish: (prepared: Prepared, person: Person, limit: AccountLimit, label?: string, signedIn?: SignedIn) => Effect.Effect<Published, CatalogError>;
    readonly confirm: (account: string, connection: number, limit: AccountLimit, person?: Person, start?: string) => Effect.Effect<Confirmed, CatalogError>;
    readonly abandon: (attempt: string) => Effect.Effect<void, CatalogError>;
    readonly inSettledTurn: <A, E, R>(account: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E | CatalogError, R>;
  }
>()("ownmcp/engine/SavedAccounts") {}

export const HeldRetry = Context.Reference<Duration.Duration>("ownmcp/engine/HeldRetry", { defaultValue: () => Duration.seconds(30) });

const outcomeUnknown: CatalogError = { _tag: "OutcomeUnknown" };

const storeRefused = Effect.fail<CatalogError>({ _tag: "StoreRefused" });

const storeLocked = Effect.fail<CatalogError>({ _tag: "StoreLocked" });

const firstGeneration = "g1";

const withoutFolder = (error: CatalogError): CatalogError => (error._tag === "StorageFull" ? { ...error, store: "the mirror of a new account" } : error);

export const pauseNameOf = (integration: string, site?: string) => `site:${integration}${site === undefined ? "" : `:${site}`}`;

export const forgottenOn = (site: string, rows: ReadonlyArray<Registered>, identities: ReadonlyArray<{ readonly account: string }>) =>
  rows.flatMap((row) => (row.integration === site && row.held !== undefined && !isConnected(row) && !identities.some(({ account }) => account === row.account) ? [row.account] : []));

type Moved = { readonly _tag: "Moved" };

const moved: Moved = { _tag: "Moved" };

type Left = (removal: Removal | undefined) => void;

type Committed = Connected | Refused | { readonly _tag: "Unpublished" };

const holderOf = (fence: Fence, rows: ReadonlyArray<Registered>, person: Person) =>
  Effect.gen(function* () {
    const accounts = yield* fence.accountsOf(person);
    const open = yield* fence.candidates;
    const known = accounts.find((account) => rows.some((row) => row.account === account));
    return { holder: known ?? accounts.find((account) => open.some((row) => row.account === account)), accounts };
  });

export const layerSavedAccounts = (installation: string, table: ProcessTable = processTable()) =>
  Layer.effect(SavedAccounts)(
    Effect.gen(function* () {
      yield* AccountLease;
      const registry = yield* AccountRegistry;
      const turns = yield* AccountTurns;
      const fence = yield* FenceStore;
      const stores = yield* DeviceStores;
      const journal = yield* DeviceJournal;
      const mirror = yield* Mirror;
      const every = yield* HeldRetry;

      const logged = <A, E>(what: string, work: Effect.Effect<A, E>) =>
        Effect.tap(Effect.exit(work), (exit) => (Exit.isSuccess(exit) ? Effect.void : Effect.logWarning(`${what}: ${described(Cause.squash(exit.cause))}.`)));

      const owed = new Set<Effect.Effect<unknown, unknown>>();
      const isOwed = Latch.makeUnsafe(false);

      const owing = <A, E>(work: Effect.Effect<A, E>, again: Effect.Effect<unknown, unknown>) => Effect.onError(work, () => Effect.sync(() => void (owed.add(again), isOwed.openUnsafe())));

      const repaid = Effect.suspend(() => Effect.forEach([...owed], (again) => Effect.flatMap(Effect.exit(again), (exit) => Effect.sync(() => void (Exit.isSuccess(exit) && owed.delete(again)))), { discard: true }));
      const settling = Effect.andThen(Effect.andThen(isOwed.await, Effect.sleep(every)), Effect.andThen(repaid, Effect.sync(() => void (owed.size === 0 && isOwed.closeUnsafe()))));
      yield* Effect.forkScoped(Effect.forever(settling));

      const emptied = (folder: string) =>
        Effect.gen(function* () {
          const row = yield* fence.use((held) => held.removable(folder));
          if (row === undefined) return;
          yield* removed(accountLayout(installation, row.folder), table);
          yield* Effect.tryPromise(() => fs.rm(privateFolder(installation, row.folder), { recursive: true, force: true, maxRetries: 10 }));
          yield* stores.remove(row);
          yield* fence.use((held) => held.removed(row));
        });

      const cleared = (folder: string) => logged("The files of an ended sign-in stay until a later sign-in or start", owing(emptied(folder), emptied(folder)));

      const clearing = <A, E, R>(work: (left: Left) => Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          const folders: Array<string> = [];
          const left: Left = (removal) => void (removal === undefined || folders.push(removal.folder));
          return Effect.ensuring(work(left), Effect.suspend(() => Effect.forEach(folders, cleared, { discard: true })));
        });

      const inTurn = <A, E>(account: string, work: (left: Left) => Effect.Effect<A, E>) => clearing((left) => turns.inTurn(account, Effect.uninterruptible(work(left))));

      const inGeneration = (account: string, use: (generation: string) => Effect.Effect<void, CatalogError>) =>
        Effect.flatMap(fence.use((held) => held.lifetimes), (lifetimes) => {
          const lifetime = lifetimes.find((held) => held.account === account);
          return lifetime === undefined ? storeRefused : use(lifetime.generation);
        });

      const unchanging = (account: string) => Effect.flatMap(fence.use((held) => held.unsettled), (changing) => (changing.has(account) ? storeLocked : Effect.void));

      const created = (account: string) => Effect.andThen(fence.use((held) => held.superseded(account)), inGeneration(account, (generation) => stores.create(account, generation)));

      const opened = (account: string) => inGeneration(account, (generation) => stores.connect(account, generation));

      const sessionSaved = (account: string, session: Session | undefined) =>
        session === undefined ? Effect.void : Effect.andThen(opened(account), inGeneration(account, (generation) => stores.saveSession(account, generation, session)));

      const closed = (account: string, rows: ReadonlyArray<Registered>) => {
        const row = rows.find((held) => held.account === account);
        if (row !== undefined && !isDisconnected(row)) return Effect.void;
        return Effect.andThen(stores.retire(account), row === undefined ? Effect.void : logged("The session of an ended sign-in stays until a later try", stores.endSession(account)));
      };

      const settled = (account: string, left: Left) =>
        Effect.gen(function* () {
          yield* stores.resume;
          if ((yield* mirror.current)._tag === "Absent") return;
          const starts = (yield* fence.use((held) => held.startsOpen)).filter((held) => held.account === account && held.publishing === 1);
          const row = (yield* fence.use((held) => held.candidates)).find((held) => held.account === account);
          if (starts.length === 0 && (row === undefined || row.number === null)) return;
          const rows = yield* registry.known;
          for (const start of starts) yield* fence.use((held) => startRuledOn(held, rows, start));
          if (row === undefined || row.number === null) return;
          const published = happened(rows, account, row.number);
          if (published === undefined) return yield* storeRefused;
          if (published && rows.some((held) => held.account === account && isConnected(held))) yield* opened(account);
          if (!published) yield* closed(account, rows);
          left(yield* fence.use((held) => ruledOn(held, rows, row)));
        });

      const committed = (account: string, number: number, answer: Publication): Effect.Effect<Committed, CatalogError> => {
        switch (answer._tag) {
          case "Done":
            return Effect.succeed({ _tag: "Connected", account, connection: answer.connection });
          case "Void":
            return Effect.succeed({ _tag: "Refused", reason: answer.reason });
          case "Unclear":
            return Effect.flatMap(Effect.mapError(registry.known, () => outcomeUnknown), (rows): Effect.Effect<Committed, CatalogError> => {
              const row = rows.find((held) => held.account === account);
              if (row === undefined) return Effect.succeed({ _tag: "Unpublished" });
              if (row.held === undefined) return Effect.fail(outcomeUnknown);
              return Effect.succeed(happened(rows, account, number) ? { _tag: "Connected", account, connection: row.held.connection } : { _tag: "Unpublished" });
            });
        }
      };

      const ended = (account: string, left: Left, end: Effect.Effect<Removal | undefined, CatalogError>) =>
        logged("The end of a sign-in could not be stored", owing(Effect.map(end, left), inTurn(account, (again) => settled(account, again))));

      const reopened = (account: string) => inTurn(account, () => Effect.flatMap(registry.known, (rows) => (rows.some((held) => held.account === account && isConnected(held)) ? opened(account) : Effect.void)));

      const attempted = (prepared: Prepared, person: Person, limit: AccountLimit, label: string | undefined, account: string, left: Left, signedIn: SignedIn | undefined, freed: Freed | undefined): Effect.Effect<Published | Moved, CatalogError> =>
        Effect.gen(function* () {
          const { attempt, folder, integration, site: address } = prepared;
          yield* settled(account, left);
          const rows = yield* registry.known;
          const { holder, accounts } = yield* fence.use((held) => holderOf(held, rows, person));
          if ((holder ?? folder) !== account) return moved;
          const row = rows.find((held) => held.account === account);
          const isBack = row !== undefined && isConnected(row);
          const repairs = signedIn?.repairs;
          if (repairs !== undefined && (account !== repairs.account || row?.held?.connection !== repairs.connection)) return { _tag: "Refused", reason: "number" };
          if (isBack && (signedIn === undefined || (limit === "one" && repairs === undefined))) return { _tag: "AlreadyConnected", account };
          if (row !== undefined && signedIn !== undefined && (freed?.account !== account || (isBack && !freed.isConnected) || !signedIn.isFree(account))) return moved;
          if (row !== undefined && row.held === undefined) return { _tag: "Refused", reason: "absent" };
          const number = row?.held?.connection ?? 0;
          yield* unchanging(account);
          if (row !== undefined && !isBack) yield* created(account);
          const withdrawn = Effect.andThen(ended(account, left, fence.use((held) => held.withdrawn(attempt))), signedIn === undefined ? Effect.void : closed(account, rows));
          const deleted = row === undefined ? forgottenOn(integration, rows, yield* fence.use((held) => held.identities)) : [];
          const site = pauseNameOf(integration, address);
          const paused = (yield* Effect.mapError(journal.use((held) => held.longestCooldown([site])), storeLockedBy)) !== undefined;
          if (paused || deleted.length > 0) yield* Effect.mapError(journal.use((held) => held.takeOver(account, [site, ...deleted])), storeLockedBy);
          const publication = Effect.gen(function* (): Effect.fn.Return<Published | Moved, CatalogError> {
            const announced = yield* Effect.onError(fence.use((held) => (row === undefined ? held.claimed(attempt, person, accounts, label) : held.rejoined(attempt, account, number, person.scope))), () => withdrawn);
            if (announced === "taken") return moved;
            if (announced === "ended") return { _tag: "Ended" };
            const kept = sessionSaved(account, signedIn?.session);
            const publishes = row === undefined ? Effect.andThen(Effect.mapError(kept, withoutFolder), registry.enrol(account, integration, limit)) : Effect.andThen(kept, registry.connect(account, number, limit));
            const written = yield* Effect.tapError(publishes, () => withdrawn);
            const answer = yield* committed(account, number, written);
            if (answer._tag !== "Connected") {
              yield* withdrawn;
              return answer._tag === "Unpublished" ? yield* storeRefused : answer;
            }
            if (deleted.length > 0) yield* logged("The used limits of a deleted account could not be cleared", journal.use((held) => held.passedOn(deleted)));
            yield* ended(account, left, Effect.andThen(opened(account), fence.use((held) => held.finished(attempt))));
            return answer;
          });
          return yield* (isBack && signedIn !== undefined ? signedIn.away(account, publication) : publication);
        });

      const publish = (prepared: Prepared, person: Person, limit: AccountLimit, label?: string, signedIn?: SignedIn): Effect.Effect<Published, CatalogError> =>
        Effect.gen(function* () {
          let freed: Freed | undefined;
          for (;;) {
            const rows = yield* registry.known;
            const { holder } = yield* fence.use((held) => holderOf(held, rows, person));
            const account = holder ?? prepared.folder;
            const row = rows.find((held) => held.account === account);
            if (row !== undefined && signedIn !== undefined && (limit === "several" || signedIn.repairs !== undefined || !isConnected(row))) {
              freed = { account, isConnected: isConnected(row) };
              yield* signedIn.freed(account, freed.isConnected);
            }
            const answer = yield* inTurn(account, (left) => attempted(prepared, person, limit, label, account, left, signedIn, freed));
            if (answer._tag !== "Moved") return answer;
          }
        });

      const confirm = (account: string, connection: number, limit: AccountLimit, person?: Person, start?: string) =>
        inTurn(account, (left) =>
          Effect.gen(function* () {
            yield* settled(account, left);
            yield* unchanging(account);
            const row = (yield* registry.known).find((held) => held.account === account);
            if (row?.held?._tag === "Disconnected" && row.held.connection === connection) yield* created(account);
            if (start !== undefined) yield* fence.use((held) => held.startPublishing(start, true));
            const answer = yield* committed(account, connection, yield* registry.connect(account, connection, limit));
            if (answer._tag === "Unpublished") return yield* storeRefused;
            if (answer._tag !== "Connected") return answer;
            if (person !== undefined) yield* logged("The way to recognize the person of an account could not be stored", fence.use((held) => held.reproven(account, person)));
            yield* logged("The store of a connected account could not be opened", owing(opened(account), reopened(account)));
            return answer;
          }),
        );

      const inSettledTurn = <A, E, R>(account: string, work: Effect.Effect<A, E, R>) => Effect.tap(clearing((left) => turns.inTurn(account, Effect.andThen(Effect.uninterruptible(settled(account, left)), work))), () => Effect.uninterruptible(repaid));

      const abandoned = (attempt: string) => clearing((left) => Effect.uninterruptible(Effect.map(fence.use((held) => held.abandoned(attempt)), left)));

      const abandon = (attempt: string) => owing(abandoned(attempt), abandoned(attempt));

      const prepare = (integration: string, site?: string, attempt: string = Bun.randomUUIDv7()) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* registry.known;
            yield* stores.ensure;
            yield* repaid;
            const folder = freshSelector();
            const written = Effect.andThen(fence.use((held) => held.proposed(attempt, folder, firstGeneration)), Effect.mapError(stores.create(folder, firstGeneration), withoutFolder));
            yield* Effect.onError(written, () => Effect.ignore(abandon(attempt)));
            return { attempt, account: folder, integration, site, bindings: [], folder } satisfies Prepared;
          }),
        );

      const swept = Effect.gen(function* () {
        yield* fence.opened;
        yield* registry.known;
        for (const { folder } of yield* fence.use((held) => held.removals)) yield* cleared(folder);
      });
      yield* Effect.forkScoped(Effect.ignore(swept));

      return { prepare, publish, confirm, abandon, inSettledTurn };
    }),
  );
