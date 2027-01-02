import path from "node:path";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Grant, NamedRegistration, Registration } from "@ownmcp.dev/contracts/grant";
import { renewedAtIn } from "@ownmcp.dev/core/journal";
import { classOf } from "@ownmcp.dev/core/log";
import { fullOf } from "@ownmcp.dev/mirror/storage-authority";
import { StoreRefused } from "@ownmcp.dev/mirror/store";
import { Cause, Clock, Context, Data, Effect, Equal, Exit, Layer, Option, Scope, Semaphore, Stream, SubscriptionRef } from "effect";
import { type SqlClient, SqlError } from "effect/sql";
import { Occupied } from "../../busy.ts";
import { type BuiltServices, described, type MirrorPlace, storeLockedBy } from "../../daemon.ts";
import { EventAuthority } from "../../events/authority.ts";
import { registrationsFile } from "../../mirror-layout.ts";
import { deviceAt, KeptRegistrations, noRegistrations, notRenewed, opensLater } from "../../platform.ts";
import type { Bearer, Standing } from "../registries.ts";
import { codeLifetime, type Codes, makeCodes } from "./codes.ts";
import { type KeptAnswers, keptAnswers } from "./kept.ts";
import * as rows from "./rows.ts";
import { isExpected, type IssuerPlace, registrationsOpener } from "./store.ts";

export type AccessEnd = { readonly registration: Registration; readonly ended: "token" | "family" | "registration" };

export type OnEnd = (end: AccessEnd) => Effect.Effect<void>;

export type OnArrival = (arrived: NamedRegistration) => Effect.Effect<void>;

export class IssuerUnavailable extends Data.TaggedError("IssuerUnavailable")<{ readonly refusal: CatalogError; readonly cause?: unknown }> {}

export class RegistrationsFull extends Data.TaggedError("RegistrationsFull")<{ readonly freeAt: number }> {}

type Changed<E = never> = Effect.Effect<Option.Option<rows.Registered>, IssuerUnavailable | E>;

export type Issuer = {
  readonly provisioned: Effect.Effect<void, IssuerUnavailable>;
  readonly onEnd: (listener: OnEnd) => Effect.Effect<void, never, Scope.Scope>;
  readonly onArrival: (listener: OnArrival) => Effect.Effect<void, never, Scope.Scope>;
  readonly names: Effect.Effect<Option.Option<ReadonlyArray<NamedRegistration>>>;
  readonly codes: Codes;
  readonly answers: KeptAnswers;
  readonly bind: (binding: rows.OwnerBinding) => Effect.Effect<boolean, IssuerUnavailable>;
  readonly checked: (binding: rows.OwnerBinding) => Effect.Effect<void, IssuerUnavailable>;
  readonly registered: Effect.Effect<ReadonlyArray<rows.Registered>, IssuerUnavailable>;
  readonly find: (registration: Registration) => Changed;
  readonly held: (registration: Registration) => Option.Option<rows.Registered>;
  readonly changes: (registration: Registration) => Stream.Stream<Option.Option<rows.Registered>>;
  readonly register: (registration: rows.NewRegistration) => Effect.Effect<Registration, IssuerUnavailable | RegistrationsFull>;
  readonly usable: (registration: Registration) => Changed;
  readonly start: (exchange: rows.Exchange) => Effect.Effect<rows.Started, IssuerUnavailable>;
  readonly receiptOf: (code: string) => Effect.Effect<Option.Option<rows.Receipt>, IssuerUnavailable>;
  readonly rotate: (refresh: rows.Refresh, inStep?: (rotated: rows.Rotated) => Effect.Effect<void>) => Effect.Effect<rows.Rotated, IssuerUnavailable>;
  readonly revoke: (registration: Registration, token: string) => Effect.Effect<rows.Revoked, IssuerUnavailable>;
  readonly close: (registration: Registration, family?: string) => Effect.Effect<boolean, IssuerUnavailable>;
  readonly verify: (access: string) => Effect.Effect<Option.Option<Bearer>, IssuerUnavailable>;
  readonly standingOf: (bearer: Bearer) => Standing;
  readonly regrant: <E>(registration: Registration, next: (saved: Grant) => Effect.Effect<Grant, E>) => Changed<E>;
  readonly reduce: (next: (saved: Grant) => Grant) => Effect.Effect<void, IssuerUnavailable>;
  readonly turn: (registration: Registration, switches: rows.Switches) => Changed;
  readonly note: (registration: Registration, event: "used" | "answered") => Changed;
  readonly remove: (registration: Registration) => Changed;
  readonly stored: KeptRegistrations;
};

type Change<A, E> = (sql: SqlClient.SqlClient, now: number) => Effect.Effect<A, E>;

const closedBy = (cause: unknown) => new IssuerUnavailable({ refusal: storeLockedBy(cause), cause });

const outcomeUnknown: CatalogError = { _tag: "OutcomeUnknown" };

const notSaved: CatalogError = { _tag: "NotSaved" };

const neverProvisioned = new StoreRefused({ reason: "StoreMissing", detail: "no store of the registrations was made yet" });

const endsBetween = (before: rows.Memory, after: rows.Memory, now: number): ReadonlyArray<AccessEnd> =>
  [...before.registered.values()].flatMap((held): ReadonlyArray<AccessEnd> => {
    const { registration } = held;
    const next = after.registered.get(registration.clientId);
    if (next === undefined || (next.fenced && !held.fenced)) return [{ registration, ended: "registration" }];
    if (held.family !== undefined && next.family !== held.family) return [{ registration, ended: "family" }];
    const hasLost = [...before.bearers.values()].some((bearer) => rows.isSame(bearer.registration, registration) && bearer.expiresAt > now && !after.bearers.has(bearer.token));
    return hasLost ? [{ registration, ended: "token" }] : [];
  });

const registering = (outcome: rows.Registering): Effect.Effect<Registration, IssuerUnavailable | RegistrationsFull> => {
  switch (outcome._tag) {
    case "Registered":
      return Effect.succeed(outcome.registration);
    case "Full":
      return Effect.fail(new RegistrationsFull({ freeAt: outcome.freeAt }));
    case "Unbound":
      return Effect.fail(closedBy(undefined));
  }
};

const heldIn = ({ registered }: rows.Memory, registration: Registration) => Option.filter(Option.fromUndefinedOr(registered.get(registration.clientId)), (held) => rows.isSame(held.registration, registration));

const hasSignedIn = ({ rights }: rows.Registered) => rights !== undefined;

export const makeIssuer = (place: IssuerPlace, services: BuiltServices): Effect.Effect<Issuer, never, Scope.Scope> =>
  Effect.gen(function* () {
    const lifetime = yield* Effect.scope;
    const authority = yield* EventAuthority;
    const clock = yield* Clock.Clock;
    const { during } = yield* Occupied;
    const lock = Semaphore.makeUnsafe(1);
    const listeners = new Set<OnEnd>();
    const arrivals = new Set<OnArrival>();
    const arriving: Registration[] = [];
    const file = registrationsFile(place.installation);
    const kept = yield* deviceAt(registrationsOpener(place), file, yield* Effect.cached(Scope.provide(services, lifetime)), Effect.sync(() => isExpected(place.installation)));
    let source: SqlClient.SqlClient | undefined;
    const last = yield* SubscriptionRef.make(rows.nothingHeld);
    let memory: rows.Memory | undefined = rows.nothingHeld;
    let owner: rows.OwnerBinding | undefined;
    let isCompared = false;
    let attempts = 0;
    let attemptsAtArrival = 0;

    const alone = <A, E>(step: Effect.Effect<A, E>) =>
      Effect.suspend(() => {
        const arrived = attempts;
        const entered = Effect.suspend(() => {
          attemptsAtArrival = arrived;
          return step;
        });
        return lock.withPermit(Effect.uninterruptible(entered));
      });

    const told = (end: AccessEnd) =>
      Effect.forEach([...listeners], (listener) => Effect.catchCause(listener(end), (cause) => Effect.logError(`The end of an access was not carried out: ${classOf(Cause.squash(cause))}`)), { discard: true });

    const arrived = (read: rows.Memory) =>
      Effect.forEach(
        arriving.splice(0).flatMap((registration) => Option.toArray(Option.filter(heldIn(read, registration), hasSignedIn))),
        ({ registration, name }) => Effect.forEach([...arrivals], (listener) => Effect.catchCause(listener({ ...registration, name }), (cause) => Effect.logError(`A first sign-in was not reported: ${classOf(Cause.squash(cause))}`)), { discard: true }),
        { discard: true },
      );

    const reread = (sql: SqlClient.SqlClient) =>
      Effect.gen(function* () {
        const read = yield* Effect.onError(Effect.mapError(rows.readMemory(sql), closedBy), () => Effect.sync(() => void (memory = undefined)));
        const ends = endsBetween(SubscriptionRef.getUnsafe(last), read, clock.currentTimeMillisUnsafe());
        memory = read;
        source = sql;
        yield* SubscriptionRef.set(last, read);
        yield* Effect.forEach(ends, told, { discard: true });
        yield* arrived(read);
        return read;
      });

    const held = Effect.gen(function* () {
      const { readiness, cause } = yield* kept.device.status;
      if (readiness !== "ready") {
        source = undefined;
        memory = readiness === "absent" ? rows.nothingHeld : undefined;
        return yield* closedBy(readiness === "absent" ? Option.match(yield* kept.creation, { onNone: () => neverProvisioned, onSome: (failed) => failed.cause }) : cause);
      }
      const sql = yield* Effect.mapError(kept.device.use(Effect.succeed), closedBy);
      if (sql !== source) yield* reread(sql);
      return sql;
    });

    const attempted = <E>(step: Effect.Effect<void, E>) => Effect.andThen(Effect.exit(step), Effect.sync(() => void (attempts += 1)));

    const opensAgain = (cause: unknown) => (cause instanceof SqlError.SqlError ? Effect.succeed(true) : opensLater(file, cause));

    const store = Effect.gen(function* () {
      const { cause } = yield* kept.device.status;
      if (attempts === attemptsAtArrival && (yield* opensAgain(cause))) yield* attempted(kept.reopen);
      return yield* held;
    });

    const provisionedOnce = Effect.suspend(() => (attempts === attemptsAtArrival ? attempted(kept.ensure) : Effect.void));

    const readIn = (sql: SqlClient.SqlClient) => Effect.suspend(() => (memory === undefined ? reread(sql) : Effect.succeed(memory)));

    const written = <A, E>(sql: SqlClient.SqlClient, change: Change<A, E>) =>
      Effect.gen(function* () {
        yield* readIn(sql);
        let isWritten = false;
        const changed = Effect.tap(change(sql, clock.currentTimeMillisUnsafe()), () => Effect.sync(() => void (isWritten = true)));
        const committed = yield* Effect.exit(sql.withTransaction(changed));
        const read = yield* Effect.exit(reread(sql));
        const refusalOf = (cause: unknown) => (isWritten ? outcomeUnknown : (fullOf("the registrations", path.dirname(file), cause) ?? notSaved));
        const result = yield* Effect.catchIf(committed, SqlError.isSqlError, (cause) => Effect.fail(new IssuerUnavailable({ refusal: refusalOf(cause), cause })));
        return { result, read };
      });

    const compared = (sql: SqlClient.SqlClient) =>
      Effect.gen(function* () {
        if (isCompared) return false;
        const binding = owner;
        if (binding === undefined) return yield* closedBy(undefined);
        const { result } = yield* written(sql, (within) => rows.bind(within, binding));
        isCompared = true;
        return result;
      });

    const endedUnlessCompared = Effect.suspend(() => (isCompared ? Effect.void : Effect.forEach([...SubscriptionRef.getUnsafe(last).registered.values()], ({ registration }) => told({ registration, ended: "registration" }), { discard: true })));

    const ready = Effect.tap(store, compared);

    const open = Effect.tap(store, (sql) => Effect.exit(compared(sql)));

    const settled = Effect.gen(function* () {
      const sql = yield* Effect.exit(open);
      const held: rows.Memory = memory ?? (yield* Effect.flatMap(sql, readIn));
      return { sql, held };
    });

    const current = Effect.suspend(() => (memory === undefined ? alone(Effect.map(settled, ({ held }) => held)) : Effect.succeed(memory)));

    const admitted = Effect.suspend(() => (memory === undefined || !isCompared ? alone(Effect.flatMap(ready, readIn)) : Effect.succeed(memory)));

    const requested = <A, E>(change: Change<A, E>) => Effect.map(Effect.flatMap(ready, (sql) => written(sql, change)), ({ result }) => result);

    const altered = <E>(registration: Registration, isOpen: (held: rows.Registered) => boolean, change: (sql: SqlClient.SqlClient, held: rows.Registered, now: number) => Effect.Effect<unknown, E>) =>
      alone(
        Effect.gen(function* () {
          const { sql, held } = yield* settled;
          const before = Option.filter(heldIn(held, registration), isOpen);
          if (Option.isNone(before)) return Option.none();
          const { read } = yield* written(yield* sql, (within, now) => change(within, before.value, now));
          return heldIn(yield* Effect.mapError(read, ({ cause }) => new IssuerUnavailable({ refusal: outcomeUnknown, cause })), registration);
        }),
      );

    const hasRights = ({ fenced, rights }: rows.Registered) => !fenced && rights !== undefined;

    const heardIn = <Listener>(set: Set<Listener>) => (listener: Listener) => Effect.acquireRelease(Effect.sync(() => void set.add(listener)), () => Effect.sync(() => void set.delete(listener)));

    const onEnd: Issuer["onEnd"] = heardIn(listeners);

    const names = Effect.sync(() => {
      const read = SubscriptionRef.getUnsafe(last);
      if (memory === undefined && read === rows.nothingHeld) return Option.none();
      return Option.some([...read.registered.values()].flatMap(({ registration, name, rights }) => (rights === undefined ? [] : [{ ...registration, name }])));
    });

    const started = (exchange: rows.Exchange) =>
      Effect.gen(function* () {
        const sql = yield* ready;
        const { registration } = exchange;
        if (!Option.exists(heldIn(yield* readIn(sql), registration), hasSignedIn)) arriving.push(registration);
        const { result } = yield* written(sql, (within, now) => rows.start(within, exchange, now));
        return result;
      });

    const boundTo = (binding: rows.OwnerBinding) =>
      Effect.suspend(() => {
        isCompared &&= Equal.equals(owner, binding);
        owner = binding;
        return Effect.onError(Effect.flatMap(store, compared), () => endedUnlessCompared);
      });

    const seen: KeptRegistrations["seen"] = Effect.gen(function* () {
      const { readiness } = yield* kept.device.status;
      return readiness === "absent" ? Option.map(yield* kept.creation, (failed) => failed.seen) : Option.some(yield* kept.seen);
    });

    const reopened = Effect.gen(function* () {
      const { readiness } = yield* kept.device.status;
      yield* attempted(readiness === "absent" ? kept.recheck : kept.reopen);
      yield* Effect.exit(open);
    });

    const renewal = Effect.gen(function* () {
      const { readiness } = yield* kept.device.status;
      if (readiness !== "absent") return yield* kept.renew;
      return yield* Option.match(yield* kept.creation, { onNone: () => Effect.fail(notRenewed(noRegistrations)), onSome: ({ refused }) => refused });
    });

    const isHeld = (registration: Registration) => memory !== undefined && isCompared && Option.exists(heldIn(memory, registration), ({ fenced }) => !fenced);
    const ending = <A, E>(change: Effect.Effect<A, E>) => authority.change<A, E>([], () => [{ _tag: "RegistrationsEnded", holds: isHeld }])(change);

    const issuer: Issuer = {
      codes: makeCodes(Effect.forkIn(during(Effect.sleep(codeLifetime)), lifetime, { startImmediately: true })),
      answers: yield* keptAnswers({ onEnd }),
      provisioned: alone(Effect.asVoid(Effect.andThen(provisionedOnce, open))),
      onEnd,
      onArrival: heardIn(arrivals),
      names,
      bind: (binding) => ending(alone(boundTo(binding))),
      checked: (binding) => ending(alone(Effect.asVoid(Effect.andThen(Effect.andThen(provisionedOnce, boundTo(binding)), Effect.flatMap(store, reread))))),
      registered: Effect.map(current, ({ registered }) => [...registered.values()]),
      find: (registration) => Effect.map(current, (held) => heldIn(held, registration)),
      held: (registration) => (memory === undefined || !isCompared ? Option.none() : heldIn(memory, registration)),
      changes: (registration) => Stream.map(SubscriptionRef.changes(last), (read) => heldIn(read, registration)),
      register: (registration) => Effect.flatMap(alone(requested((sql, now) => rows.register(sql, registration, now))), registering),
      usable: (registration) => Effect.map(admitted, (held) => Option.filter(heldIn(held, registration), ({ fenced }) => !fenced)),
      start: (exchange) => alone(started(exchange)),
      receiptOf: (code) => alone(Effect.flatMap(ready, (sql) => Effect.mapError(rows.receiptOf(sql, code, clock.currentTimeMillisUnsafe()), closedBy))),
      rotate: (refresh, inStep = () => Effect.void) =>
        alone(Effect.tap(requested((sql, now) => rows.rotate(sql, refresh, now)), inStep)),
      revoke: (registration, token) => alone(requested((sql) => rows.revoke(sql, registration, token))),
      close: (registration, family) => alone(Effect.map(Effect.flatMap(open, (sql) => written(sql, (within) => rows.close(within, registration, family))), ({ result }) => result)),
      verify: (access) =>
        Effect.flatMap(admitted, ({ bearers }) => {
          const bearer = Option.fromUndefinedOr(bearers.get(rows.digestOf(access)));
          const standing = Option.match(bearer, { onNone: (): Standing => "ended", onSome: issuer.standingOf });
          return standing === "unknown" ? Effect.fail(closedBy(undefined)) : Effect.succeed(standing === "current" ? bearer : Option.none());
        }),
      standingOf: ({ registration, family, generation, token }) => {
        if (memory === undefined || !isCompared) return "unknown";
        const held = memory.bearers.get(token);
        return held !== undefined && rows.isSame(held.registration, registration) && held.family === family && held.generation === generation && clock.currentTimeMillisUnsafe() < held.expiresAt ? "current" : "ended";
      },
      regrant: (registration, next) => altered(registration, hasRights, (sql, { rights }) => (rights === undefined ? Effect.void : Effect.flatMap(next(rights.grant), (grant) => rows.regrant(sql, registration, grant)))),
      reduce: (next) =>
        alone(
          Effect.gen(function* () {
            const { sql, held } = yield* settled;
            const reduced = [...held.registered.values()].flatMap(({ registration, rights }) => {
              const grant = rights === undefined ? undefined : next(rights.grant);
              return grant === undefined || grant === rights?.grant ? [] : [{ registration, grant }];
            });
            if (reduced.length > 0) yield* written(yield* sql, (within) => Effect.forEach(reduced, ({ registration, grant }) => rows.reduced(within, registration, grant), { discard: true }));
          }),
        ),
      turn: (registration, switches) => altered(registration, hasRights, (sql) => rows.turn(sql, registration, switches)),
      note: (registration, event) => altered(registration, () => true, (sql, _, now) => rows.note(sql, registration, event, now)),
      remove: (registration) =>
        alone(
          Effect.gen(function* () {
            const { sql, held } = yield* settled;
            const before = Option.filter(heldIn(held, registration), ({ rights }) => rights !== undefined);
            if (Option.isSome(before)) yield* written(yield* sql, (within) => rows.remove(within, registration));
            return before;
          }),
        ),
      stored: { seen, reopen: alone(reopened), renew: alone(renewal), renewedAt: Effect.orElseSucceed(kept.device.use(renewedAtIn), () => undefined) },
    };
    if (Option.isSome(yield* seen)) yield* Effect.catch(alone(held), ({ cause }) => Effect.logWarning(`The registrations of the private network route cannot be read, so the route stays closed: ${described(cause)}.`));
    return issuer;
  });

export class IssuerStore extends Context.Service<IssuerStore, Issuer>()("ownmcp/engine/IssuerStore") {}

export const layerIssuer = (place: MirrorPlace) =>
  Layer.effectContext(Effect.map(makeIssuer(place, Layer.build(place.journalServices)), (issuer) => Context.make(IssuerStore, issuer).pipe(Context.add(KeptRegistrations, issuer.stored))));
