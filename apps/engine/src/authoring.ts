import type { AuthorInput, ChangingAction } from "@ownmcp.dev/contracts/authoring";
import { reconcile } from "@ownmcp.dev/browser/authoring/reconciliation";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { markOf } from "@ownmcp.dev/core/account";
import type { SessionOwner } from "@ownmcp.dev/core/journal";
import { type AuthorChain, makeAuthorChain, type Session, type WhileOpen } from "@ownmcp.dev/core/dispatcher";
import { AccountPaused, RecipeWithdrawn } from "@ownmcp.dev/core/executor";
import { type Fenced, grantDenied, idOf, scopeOf } from "@ownmcp.dev/core/grant";
import type { CaptureSelection } from "@ownmcp.dev/mirror/fence";
import { Context, Deferred, Effect, Layer, Option, Result } from "effect";
import { Digest } from "effect/crypto";
import { SqlError } from "effect/sql";
import { AccountTurns } from "./account-turns.ts";
import { AccountRegistry, AccountSource, Recipes } from "./accounts.ts";
import { type Author, type AccountSite, makeAuthor, ownerOf, type Recognized, RecordingStore, type Rights } from "./author.ts";
import { Mirror, type StartedMirror } from "./daemon.ts";
import { AccountLease, type PersonAnswers } from "./dispatch.ts";
import { type Carrier, EventAuthority } from "./events/authority.ts";
import { DispatchJournal, FenceStore } from "./platform.ts";
import { connectionFor, fencedFor, grantedOf, principalFor, sees } from "./policy.ts";
import type { Caller, Connection } from "./profiles.ts";
import { isWebsiteAccount, websiteAccount } from "./website-account.ts";
import { mayRecordIn, recordingInAccount, recordingOnWebsite } from "./recording-rights.ts";
import type { Taken } from "./recordings.ts";
import { SavedAccounts } from "./saved-accounts.ts";
import { besideSaved, foundIn, signInOrigin } from "./sign-in-finding.ts";

export const OfferedActions = Context.Reference<ReadonlySet<ChangingAction>>("ownmcp/engine/OfferedActions", { defaultValue: () => new Set() });

export const NamedOrigins = Context.Reference<Effect.Effect<ReadonlySet<string>>>("ownmcp/engine/NamedOrigins", { defaultValue: () => Effect.succeed(new Set()) });

const unreadStore = { _tag: "SqlError" } as const;

const clear: Recognized = { _tag: "Clear" };

const unanswered: Recognized = { _tag: "Unanswered" };

const closedStore = (cause: unknown) => Effect.fail(new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause, message: "The record of this device is closed." }) }));

const make = Effect.gen(function* () {
  const source = yield* AccountSource;
  const registry = yield* AccountRegistry;
  const recipes = yield* Recipes;
  const leases = yield* AccountLease;
  const turns = yield* AccountTurns;
  const fence = yield* FenceStore;
  const saved = yield* SavedAccounts;
  const journals = yield* DispatchJournal;
  const store = yield* RecordingStore;
  const mirror = yield* Mirror;
  const authority = yield* EventAuthority;
  const policy = yield* Effect.context<Effect.Services<ReturnType<typeof fencedFor>> | Effect.Services<ReturnType<typeof connectionFor>>>();
  const digest = Context.make(Digest.Digest, yield* Digest.Digest);

  const rowOf = (account: string) => Effect.map(registry.known, (rows) => rows.find((row) => row.account === account));

  const accounts = Effect.map(source.current, (rows) =>
    rows.flatMap(({ account, integration }): ReadonlyArray<AccountSite> => Option.match(recipes.of(integration), { onNone: () => [], onSome: ({ origins }) => [{ account, origins: new Set(origins.keys()) }] })),
  );

  const recognized = (account: string, { reports, isSameSignIn }: PersonAnswers): Effect.Effect<Recognized> =>
    Effect.gen(function* () {
      if (reports.size === 0) return clear;
      const row = yield* rowOf(account);
      const recipe = row === undefined ? Option.none() : recipes.of(row.integration);
      if (Option.isNone(recipe)) return unanswered;
      const report = reports.get(signInOrigin(recipe.value));
      if (report?._tag === "Throttled") return { _tag: "Waits" as const, until: report.until, untilOrigin: report.untilOrigin };
      if (report?._tag === "Denied") return unanswered;
      const inOtherForm: Recognized = isSameSignIn ? clear : { _tag: "NewSignIn" };
      const first = foundIn(recipe.value, recipes.sameIdOf(recipe.value), reports);
      if (first._tag === "Nobody") return clear;
      if (first._tag !== "Expected") return inOtherForm;
      const finding = besideSaved(account, first, yield* fence.use((held) => held.compared(account, first.person)));
      if (finding._tag === "Other") return { _tag: "Other" as const };
      if (finding._tag !== "Expected") return inOtherForm;
      const held = row?.held;
      if (held !== undefined && markOf(held) !== undefined) yield* saved.confirm(account, held.connection, "one", finding.person);
      return clear;
    }).pipe(Effect.orElseSucceed((): Recognized => unanswered));

  const openNow = (account: string) =>
    Effect.flatMap(source.current, (rows) => {
      const held = rows.find((row) => row.account === account);
      return held === undefined || held.paused ? Effect.fail(new AccountPaused({ account })) : Effect.void;
    });

  const notWithdrawn = (account: string) =>
    Effect.flatMap(source.current, (rows) => {
      const recipe = Option.flatMap(Option.fromUndefinedOr(rows.find((row) => row.account === account)), ({ integration }) => recipes.of(integration));
      return Option.isNone(recipe) || recipes.isWithdrawn(recipe.value) ? Effect.fail(new RecipeWithdrawn({ account })) : Effect.void;
    });

  const chainOver = (session: Session, isSite: boolean): Rights["chain"] => {
    const chained = <A, E, R>(use: (chain: AuthorChain) => Effect.Effect<A, E, R>) => journals.use((journal) => Effect.flatMap(Effect.provideContext(makeAuthorChain(journal, session), digest), use));
    return {
      lookup: (action) => Effect.catchTag(chained(({ lookup }) => lookup(action)), ["StorageFull", "StoreMissing", "StoreRefused"], closedStore),
      dispatch: (action, step) => chained(({ dispatch }) => dispatch(action, isSite ? { ...step, origin: session.account } : step)),
      captureEnded: (receipt, disposition) => Effect.catchTag(chained(({ captureEnded }) => captureEnded(receipt, disposition)), ["StorageFull", "StoreLocked", "StoreMissing", "StoreRefused"], closedStore),
    };
  };

  const whyGone = (account: string, integration: string | undefined): Effect.Effect<Taken> =>
    integration === undefined
      ? Effect.succeed("recordingOff")
      : Effect.match(rowOf(account), {
          onFailure: () => "accessLost" as const,
          onSuccess: (row) => {
            switch (row?.held?._tag) {
              case "Active":
                return "accessLost";
              case "Paused":
                return "accountPaused";
              case "Disconnected":
                return "accountDisconnected";
              default:
                return "accountDeleted";
            }
          },
        });

  const author = yield* makeAuthor({
    sessions: {
      open: ({ account, scope }) => journals.use((journal) => journal.openSession({ account, scope })),
      end: (owner, id) => journals.use((journal) => journal.endSession(owner, id)),
    },
    store,
    lease: leases,
    accounts,
    websiteAccount: (host) => Effect.map(mirror.ensure, (state) => websiteAccount(state.websiteSecret, host)),
    named: yield* NamedOrigins,
    recognized,
    offered: yield* OfferedActions,
    isOpen: (owner, id) => Effect.mapError(journals.use((journal) => journal.isSessionOpen(owner, id)), () => unreadStore),
    cools: (account, cooldown) => Effect.mapError(Effect.flatMap(accounts, (all) => Effect.forEach(all.find((held) => held.account === account)?.origins ?? [], (origin) => journals.use((journal) => journal.coolDown(account, origin, cooldown)), { discard: true })), () => unreadStore),
  });

  const dropped = (websites: ReadonlyArray<string>) =>
    Effect.catchCause(websites.length === 0 ? Effect.void : journals.use((journal) => journal.drop(websites)), (cause) => Effect.logWarning("The steps of deleted recordings could not be removed yet.", cause));

  const swept = ({ captures, websiteSecret }: StartedMirror, recording: ReadonlySet<string>) =>
    Effect.gen(function* () {
      const kept = new Set((yield* captures.owners).flatMap(({ owner }) => (owner._tag === "Site" ? [websiteAccount(websiteSecret, owner.site)] : [])));
      const accounts = yield* journals.use((journal) => journal.recordedAccounts);
      yield* dropped(accounts.filter((account) => isWebsiteAccount(account) && !kept.has(account) && !recording.has(account)));
    });

  const settled = ({ captures, websiteSecret }: StartedMirror) =>
    Effect.gen(function* () {
      const owners = (yield* captures.owners).map(({ owner }) => owner);
      const holderOf = ({ account, scope }: SessionOwner) => owners.find((owner) => (owner._tag === "Account" ? owner.account === account : owner.profile === scope && websiteAccount(websiteSecret, owner.site) === account));
      yield* journals.use((journal) =>
        reconcile(journal, {
          isOpen: captures.isOpen,
          settled: (session, id, ending) => {
            const owner = holderOf(session);
            return owner === undefined ? Effect.undefined : captures.settled(owner, id, ending);
          },
        }),
      );
    });

  let isTidy = false;
  const tidied = author.apart((recording) =>
    Effect.gen(function* () {
      if (isTidy) return;
      const state = yield* mirror.ensure;
      yield* settled(state);
      yield* swept(state, recording);
      isTidy = true;
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("The recordings that OwnMCP left open could not be settled yet.", cause))),
  );
  yield* Effect.forkScoped(Effect.andThen(fence.opened, tidied));

  const isOf = (selection: CaptureSelection, owner: ReturnType<typeof ownerOf>) => (selection._tag === "Account" ? owner._tag === "Account" && owner.account === selection.account : owner._tag === "Site" && owner.site === selection.site);

  const deleting = <A, E, R>(selection: CaptureSelection, erased: Effect.Effect<A | undefined, E, R>) =>
    Effect.gen(function* () {
      yield* author.takeAway("recordingDeleted", (place) => isOf(selection, ownerOf(place)));
      const held = yield* erased;
      if (held === undefined) yield* Effect.ignore(Effect.flatMap(mirror.ensure, (state) => author.apart((recording) => swept(state, recording))));
      return held;
    });

  const watched = (caller: Caller, scope: string, account: string, fenced: Fenced) =>
    Effect.gen(function* () {
      const held = yield* fenced((current) => Effect.succeed({ integration: current.accounts.find((resource) => idOf(resource) === account)?.integration, current })).pipe(Effect.orElseSucceed(() => undefined));
      const integration = held?.integration;
      const principal = principalFor(caller);
      const carrier: Carrier = {
        principal: Result.isSuccess(principal) && principal.success._tag !== "owner" ? grantedOf(principal.success) : { entry: "desktop" },
        lost: yield* Deferred.make<void>(),
        taken: () => {},
        cut: Effect.void,
        fence: (entry) => Effect.ensuring(Effect.flatMap(whyGone(account, integration), (why) => author.takeAway(why, (place) => place.account === account && place.scope === scope)), Effect.sync(entry.end)),
      };
      const subject = integration === undefined ? undefined : { account, integration, kinds: new Set<string>(), outlivesTools: true as const, ...(held === undefined ? {} : { opens: (grant: Grant) => !("grant" in held.current) || mayRecordIn({ ...held.current, grant }, account) }) };
      yield* Effect.acquireRelease(Effect.sync(() => authority.register(carrier, subject)), (entry) => Effect.sync(entry.end));
    });

  const callerOf = (caller: Caller) =>
    Effect.gen(function* () {
      const principal = principalFor(caller);
      if (Result.isFailure(principal)) return yield* Effect.fail(principal.failure);
      const scope = scopeOf(principal.success);
      const fenced = yield* Effect.provideContext(fencedFor(caller), policy);
      const connection: Connection = yield* Effect.provideContext(connectionFor(caller), policy);
      const rightsIn: Author["rightsIn"] = ({ account, isSite }) =>
        Effect.gen(function* () {
          const authorities = isSite ? recordingOnWebsite(fenced, account) : recordingInAccount(fenced, account);
          const during: WhileOpen = connection.during(new AccountPaused({ account }));
          const whileOpen: WhileOpen = isSite ? during : (work) => during(turns.whileOpen(account, openNow(account))(work));
          const allows = Effect.match(authorities(() => Effect.succeed(connection.open())), { onFailure: () => false, onSuccess: (isOpen) => isOpen });
          yield* watched(caller, scope, account, fenced);
          if (!(yield* allows)) return yield* Effect.fail(grantDenied);
          if (!isSite) yield* Effect.andThen(openNow(account), notWithdrawn(account));
          return { chain: chainOver({ account, scope, authorities, whileOpen, unmarked: isSite ? Effect.void : notWithdrawn(account) }, isSite), allows };
        });
      const author: Author = { scope, rightsIn, sees: (account) => Effect.orElseSucceed(fenced((current) => Effect.succeed(sees(current, account))), () => false), waits: () => Effect.undefined };
      return author;
    });

  return {
    start: (caller: Caller, place: { readonly account?: string; readonly address: string; readonly tasks: ReadonlyArray<string> }) => Effect.andThen(tidied, Effect.flatMap(callerOf(caller), (held) => author.start({ author: held, ...place }))),
    act: (caller: Caller, id: string, input: AuthorInput) => Effect.flatMap(callerOf(caller), ({ scope }) => author.act(scope, id, input)),
    show: (caller: Caller, id: string) => Effect.flatMap(callerOf(caller), ({ scope }) => author.show(scope, id)),
    end: (caller: Caller, id: string, reason?: string) => Effect.flatMap(callerOf(caller), ({ scope }) => author.end(scope, id, reason)),
    open: author.open,
    deleting,
  };
});

export class Authoring extends Context.Service<Authoring, Effect.Success<typeof make>>()("ownmcp/engine/Authoring") {}

export const layerAuthoring = Layer.effect(Authoring)(make).pipe(Layer.provide(Digest.layerWebCrypto));
