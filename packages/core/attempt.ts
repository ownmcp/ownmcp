import type { AttemptExecutor, AttemptRecord, AttemptRequest, AttemptState, JournalStart, ScopeWriter } from "@ownmcp.dev/contracts/attempt";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { DateTime, Effect, Option, Result } from "effect";
import { tooLarge } from "./dispatcher.ts";
import { type Authorities, type Authority, authorize, type Call, desktopScope, type Fenced, grantDenied, type GrantDenied, idOf, isWrite, ownerScope, profileOf, registrationIn, type Scope, scopeOf, type Unlisted } from "./grant.ts";
import type { ListedAttempt, StoredAttempt } from "./journal.ts";
import { sendSpans } from "./send-rule.ts";

export type { AttemptRecord, ListedAttempt };

export type LookupFailure = Extract<CatalogError, { readonly _tag: "StoreLocked" | "StoreMissing" | "StoreRefused" | "StorageFull" | "OutcomeUnknown" }>;

export type Found = { readonly id: string; readonly tool: string | null; readonly record: AttemptRecord; readonly settledAt: number | null; readonly executor?: AttemptExecutor };

export type Resolved = Found & { readonly account: string };

export type Journal = {
  readonly find: (authority: Authority<"write">, intentId: string, scope: Scope) => Effect.Effect<Option.Option<Found>, LookupFailure>;
  readonly resolve: (scope: Scope, attemptId: string) => Effect.Effect<Option.Option<Resolved>, LookupFailure>;
  readonly list: (authority: Authority<"write">, limit: number) => Effect.Effect<ReadonlyArray<ListedAttempt>, LookupFailure>;
  readonly renewedAt: Effect.Effect<number | undefined, LookupFailure>;
  readonly emptiedAt: (authority: Authority<"write"> | undefined, scope: Scope) => Effect.Effect<number | undefined, LookupFailure>;
};

const outcomeUnknown: LookupFailure = { _tag: "OutcomeUnknown" };

const storeLocked: LookupFailure = { _tag: "StoreLocked" };

export const recordOf = (stored: Option.Option<StoredAttempt>): Effect.Effect<Option.Option<AttemptRecord>, LookupFailure> =>
  Option.match(stored, {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (attempt) => (attempt.state === "incomplete" ? Effect.fail(outcomeUnknown) : Effect.succeed(Option.some(attempt))),
  });

export const writerOf = (scope: string): ScopeWriter => {
  if (scope === ownerScope) return { entry: "owner" };
  if (scope === desktopScope) return { entry: "desktop" };
  const registration = registrationIn(scope);
  if (registration !== undefined) return { entry: "tailscale", ...registration };
  return Result.isSuccess(profileOf(scope)) ? { entry: "stdio", profile: scope } : { entry: "unknown" };
};

const stateOf = (scope: Scope, { id, record, settledAt, executor }: Found): Result.Result<AttemptState, LookupFailure> => {
  const principal = writerOf(scope);
  if (principal.entry === "unknown") return Result.fail(outcomeUnknown);
  const sent = executor === undefined ? {} : { executor };
  if (record.state === "pending") return Result.succeed({ ...record, attemptId: id, principal, ...sent });
  if (settledAt === null) return Result.fail(outcomeUnknown);
  const stated = { principal, settledAt: DateTime.makeUnsafe(settledAt) };
  if (record.state === "not_sent") return Result.succeed({ ...record, ...stated });
  if (record.state === "maybe_committed") return Result.succeed({ ...record, attemptId: id, until: DateTime.makeUnsafe(settledAt + sendSpans.underway), ...stated, ...sent });
  return Result.succeed(record.state === "committed" && tooLarge(record.value) ? { ...record, ...stated, ...sent, value: null, valueTooLarge: true } : { ...record, ...stated, ...sent });
};

export type { Authorities };

const scopesOf = ({ principal }: Pick<Authorities, "principal">): ReadonlyArray<Scope> => (principal._tag === "owner" ? [scopeOf(principal), scopeOf({ _tag: "desktop" })] : [scopeOf(principal)]);

const firstIn = <A>(scopes: ReadonlyArray<Scope>, read: (scope: Scope) => Effect.Effect<Option.Option<A>, LookupFailure>) =>
  Effect.gen(function* () {
    for (const scope of scopes) {
      const found = yield* read(scope);
      if (Option.isSome(found)) return Option.some({ scope, found: found.value });
    }
    return Option.none();
  });

export const lookupWrite = (current: Authorities, call: Call & { readonly intentId: string }, journal: Journal): Effect.Effect<Option.Option<AttemptRecord>, Unlisted | GrantDenied | LookupFailure> =>
  Effect.flatMap(
    Effect.fromResult(authorize(current, call)),
    (authority): Effect.Effect<Option.Option<AttemptRecord>, GrantDenied | LookupFailure> =>
      isWrite(authority) ? Effect.map(journal.find(authority, call.intentId, scopeOf(authority.principal)), Option.map(({ record }) => record)) : Effect.fail(grantDenied),
  );

const writeAuthority = (current: Authorities, call: Call): Result.Result<Authority<"write">, GrantDenied> =>
  Result.match(authorize(current, call), {
    onFailure: () => Result.fail(grantDenied),
    onSuccess: (authority) => (isWrite(authority) ? Result.succeed(authority) : Result.fail(grantDenied)),
  });

const writesSomewhere = (current: Authorities) =>
  current.accounts.some((resource) => current.tools.some(({ name }) => Result.isSuccess(writeAuthority(current, { tool: name, account: idOf(resource) }))));

const startAt = (at: number | undefined): JournalStart => (at === undefined ? {} : { journalSince: DateTime.makeUnsafe(at) });

export const startOf = ({ renewedAt }: Journal) => Effect.map(renewedAt, startAt);

const startIn = (scopes: ReadonlyArray<Scope>, { renewedAt, emptiedAt }: Journal, authority?: Authority<"write">) =>
  Effect.map(Effect.all([renewedAt, ...scopes.map((scope) => emptiedAt(authority, scope))]), (times) => {
    const known = times.filter((at) => at !== undefined);
    return startAt(known.length === 0 ? undefined : Math.max(...known));
  });

const startFor = (authority: Authority<"write">, journal: Journal) => startIn(scopesOf(authority), journal, authority);

const checked = <A, E>(fenced: Fenced, work: (current: Authorities) => Effect.Effect<A, E>): Effect.Effect<A, E | GrantDenied | LookupFailure> =>
  fenced(work).pipe(Effect.catchTag("Expired", () => Effect.fail(storeLocked)));

const recorded = (current: Authorities, scope: Scope, found: Found, account: string) =>
  found.tool === null ? Effect.fail(grantDenied) : Effect.andThen(Effect.fromResult(writeAuthority(current, { tool: found.tool, account })), Effect.fromResult(stateOf(scope, found)));

const writing = (current: Authorities) => (writesSomewhere(current) ? Effect.succeed(scopesOf(current)) : Effect.fail(grantDenied));

const handled = (fenced: Fenced, attemptId: string, journal: Journal): Effect.Effect<AttemptState, GrantDenied | LookupFailure> =>
  Effect.gen(function* () {
    const scopes = yield* checked(fenced, writing);
    const resolved = yield* firstIn(scopes, (scope) => journal.resolve(scope, attemptId));
    const absent: AttemptState = { state: "absent", ...(yield* startIn(scopes, journal)) };
    return yield* checked(fenced, (current) => (Option.isNone(resolved) ? Effect.as(writing(current), absent) : recorded(current, resolved.value.scope, resolved.value.found, resolved.value.found.account)));
  });

const intended = (fenced: Fenced, request: Call & { readonly intentId: string }, journal: Journal): Effect.Effect<AttemptState, GrantDenied | LookupFailure> =>
  Effect.gen(function* () {
    const authority = yield* checked(fenced, (current) => Effect.fromResult(writeAuthority(current, request)));
    const held = yield* firstIn(scopesOf(authority), (scope) => journal.find(authority, request.intentId, scope));
    const absent: AttemptState = { state: "absent", ...(yield* startFor(authority, journal)) };
    return yield* checked(fenced, (current) =>
      Option.isNone(held) ? Effect.as(Effect.fromResult(writeAuthority(current, request)), absent) : recorded(current, held.value.scope, held.value.found, request.account),
    );
  });

export type ListRequest = Call & { readonly limit: number };

type Listing = JournalStart & { readonly attempts: ReadonlyArray<ListedAttempt> };

export const listAttempts = (fenced: Fenced, request: ListRequest, journal: Journal): Effect.Effect<Listing, GrantDenied | LookupFailure> =>
  Effect.gen(function* () {
    const authority = yield* checked(fenced, (current) => Effect.fromResult(writeAuthority(current, request)));
    const listing: Listing = { attempts: yield* journal.list(authority, request.limit), ...(yield* startFor(authority, journal)) };
    return yield* checked(fenced, (current) => Effect.as(Effect.fromResult(writeAuthority(current, request)), listing));
  });

export const readAttempt = (fenced: Fenced, request: AttemptRequest, journal: Journal): Effect.Effect<AttemptState, GrantDenied | LookupFailure> =>
  request.attemptId !== undefined ? handled(fenced, request.attemptId, journal) : intended(fenced, request, journal);

export const deliver = <A>(current: Authorities, call: Call, held: A): Result.Result<A, GrantDenied> => Result.map(writeAuthority(current, call), () => held);
