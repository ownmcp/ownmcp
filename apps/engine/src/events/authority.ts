import type { Grant, Principal, Registration } from "@ownmcp.dev/contracts/grant";
import { resourceLevel } from "@ownmcp.dev/core/grant";
import { CurrentCall, type Leaving } from "@ownmcp.dev/front/leaving";
import { Array as Arr, Context, DateTime, Deferred, Duration, Effect, Exit, Fiber, Layer, Semaphore } from "effect";
import { keyOf } from "../grant-generation.ts";

export const confirmWithin = Duration.seconds(10);

export type Subject = { readonly account: string; readonly integration: string; readonly kinds: ReadonlySet<string>; readonly opens?: (grant: Grant) => boolean; readonly outlivesTools?: true };

export type Affected =
  | { readonly _tag: "Narrowed"; readonly principal: Principal; readonly grant: Grant }
  | { readonly _tag: "Paused"; readonly account: string }
  | { readonly _tag: "Ended"; readonly account: string }
  | { readonly _tag: "AssistantEnded"; readonly principal: Principal; readonly connections: boolean }
  | { readonly _tag: "RegistrationsEnded"; readonly holds: (registration: Registration) => boolean }
  | { readonly _tag: "ToolsChanged"; readonly integration: string };

export type Opens = (grant: Grant, subject: Subject) => boolean;

export type Entry = {
  readonly principal: Principal;
  readonly subject: Subject | undefined;
  readonly carrier: Carrier;
  readonly lastByte: Deferred.Deferred<number>;
  readonly ended: Deferred.Deferred<void>;
  readonly lives: () => boolean;
  readonly end: () => void;
};

export type Carrier = {
  readonly principal: Principal;
  readonly lost: Deferred.Deferred<void>;
  readonly taken: (entry: Entry, lastByte: number) => void;
  readonly fence: (entry: Entry) => Effect.Effect<void>;
  readonly cut: Effect.Effect<void>;
};

export type Unconfirmed = ReadonlyArray<Principal>;

type Side = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

export type EventAuthority = {
  readonly register: (carrier: Carrier, subject?: Subject) => Entry;
  readonly reading: (subject: Subject) => Side;
  readonly over: (carrier: Carrier) => void;
  readonly permitted: (accounts: ReadonlyArray<string> | "every") => Side;
  readonly change: <A, E>(accounts: ReadonlyArray<string> | "every", affected: (exit: Exit.Exit<A, E>) => ReadonlyArray<Affected>) => <R>(commit: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly settled: (account: string) => Effect.Effect<void>;
  readonly holding: (account: string) => Unconfirmed;
  readonly cutAt: (principal: Principal) => DateTime.Utc | undefined;
};

export const CurrentCarrier = Context.Reference<Carrier | undefined>("ownmcp/engine/CurrentCarrier", { defaultValue: () => undefined });

const Fences = Context.Reference<{ readonly add: (fence: Fiber.Fiber<Unconfirmed>) => void }>("ownmcp/engine/Fences", { defaultValue: () => ({ add: () => undefined }) });

const distinct = (principals: ReadonlyArray<Principal>): Unconfirmed => [...new Map(principals.map((principal) => [keyOf(principal), principal])).values()];

export const confirmed = <A, E, R>(change: Effect.Effect<A, E, R>): Effect.Effect<{ readonly answer: A; readonly unconfirmed: Unconfirmed }, E, R> =>
  Effect.suspend(() => {
    const fences: Array<Fiber.Fiber<Unconfirmed>> = [];
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(Effect.provideService(change, Fences, { add: (fence) => void fences.push(fence) }));
      const unconfirmed = distinct((yield* Effect.forEach(fences, Fiber.join)).flat());
      return { answer: yield* exit, unconfirmed };
    });
  });

export const named = <A extends object>(answer: A, unconfirmed: Unconfirmed) => (Arr.isReadonlyArrayNonEmpty(unconfirmed) ? { ...answer, unconfirmed } : answer);

export const leavingOf = (entry: Entry): Leaving => ({ lives: entry.lives, end: entry.end, taken: (lastByte) => entry.carrier.taken(entry, lastByte) });

const everyPermit = 1_000_000;

export const makeAuthority = (opens: Opens): EventAuthority => {
  const entries = new Set<Entry>();
  const cuts = new Map<string, DateTime.Utc>();
  const fencing = new Set<{ readonly affected: ReadonlyArray<Affected>; readonly fence: Fiber.Fiber<Unconfirmed> }>();
  const wide = Semaphore.makeUnsafe(everyPermit);
  const permits = new Map<string, Semaphore.Semaphore>();
  const permitOf = (account: string) => {
    const permit = permits.get(account) ?? Semaphore.makeUnsafe(1);
    permits.set(account, permit);
    return permit;
  };

  const register: EventAuthority["register"] = (carrier, subject) => {
    const ended = Deferred.makeUnsafe<void>();
    const entry: Entry = {
      principal: carrier.principal,
      subject,
      carrier,
      lastByte: Deferred.makeUnsafe<number>(),
      ended,
      lives: () => entries.has(entry),
      end: () => {
        entries.delete(entry);
        Deferred.doneUnsafe(ended, Exit.void);
      },
    };
    entries.add(entry);
    return entry;
  };

  const isLost = ({ principal, subject }: Entry, affected: Affected): boolean => {
    switch (affected._tag) {
      case "AssistantEnded":
        return keyOf(principal) === keyOf(affected.principal) && (subject !== undefined || affected.connections);
      case "Narrowed":
        return subject !== undefined && keyOf(principal) === keyOf(affected.principal) && (!opens(affected.grant, subject) || subject.opens?.(affected.grant) === false);
      case "Paused":
      case "Ended":
        return subject?.account === affected.account;
      case "RegistrationsEnded":
        return principal.entry === "tailscale" && !affected.holds(principal);
      case "ToolsChanged":
        return subject?.integration === affected.integration && subject.outlivesTools !== true;
    }
  };

  const fenced = (lost: ReadonlyArray<Entry>, fences: ReadonlyArray<Effect.Effect<void>>): Effect.Effect<Unconfirmed> =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const fence of fences) yield* Effect.forkScoped(fence);
        const each = Effect.forEach(lost, ({ ended, carrier }) => Effect.raceFirst(Deferred.await(ended), Deferred.await(carrier.lost)), { concurrency: "unbounded", discard: true });
        yield* Effect.timeoutOption(each, confirmWithin);
        const left = lost.filter(({ lives }) => lives());
        const carriers = new Set(left.map(({ carrier }) => carrier));
        for (const { lost: gone } of carriers) Deferred.doneUnsafe(gone, Exit.void);
        yield* Effect.forEach(carriers, ({ cut }) => cut, { discard: true });
        const now = yield* DateTime.now;
        for (const { principal } of carriers) cuts.set(keyOf(principal), now);
        return distinct(left.map(({ principal }) => principal));
      }),
    );

  const collected = (affected: ReadonlyArray<Affected>) =>
    Effect.gen(function* () {
      const lost = [...entries].filter((entry) => affected.some((each) => isLost(entry, each)));
      if (lost.length === 0) return;
      const fences = lost.map((entry) => entry.carrier.fence(entry));
      const fence = yield* Effect.forkDetach(fenced(lost, fences));
      const open = { affected, fence };
      fencing.add(open);
      fence.addObserver(() => void fencing.delete(open));
      (yield* Fences).add(fence);
    });

  const permitted: EventAuthority["permitted"] = (accounts) => (work) => {
    if (accounts.length === 0) return work;
    if (accounts === "every") return wide.withPermits(everyPermit)(work);
    return wide.withPermits(1)([...new Set(accounts)].sort().reduceRight((inner, account) => permitOf(account).withPermits(1)(inner), work));
  };

  return {
    register,
    reading: (subject) => (work) =>
      Effect.gen(function* () {
        const carrier = yield* CurrentCarrier;
        if (carrier === undefined) return yield* work;
        const { hold } = yield* CurrentCall;
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => register(carrier, subject)),
          () => work,
          (entry) => Effect.sync(() => hold(leavingOf(entry))),
        );
      }),
    over: (carrier) => {
      for (const entry of entries) if (entry.carrier === carrier) entry.end();
    },
    permitted,
    change: (accounts, affected) => (commit) => permitted(accounts)(Effect.uninterruptible(Effect.onExit(commit, (exit) => collected(affected(exit))))),
    holding: (account) => distinct([...entries].flatMap(({ principal, subject }) => (subject?.account === account ? [principal] : []))),
    cutAt: (principal) => cuts.get(keyOf(principal)),
    settled: (account) =>
      Effect.suspend(() =>
        Effect.forEach(
          [...fencing].filter(({ affected }) => affected.some((each) => "account" in each && each.account === account)),
          ({ fence }) => Fiber.await(fence),
          { discard: true },
        ),
      ),
  };
};

export const EventAuthority = Context.Reference<EventAuthority>("ownmcp/engine/EventAuthority", { defaultValue: () => makeAuthority(() => false) });

const opensAccount: Opens = (grant, { account, integration }) => resourceLevel(grant, { kind: "account", account, integration }) !== "none";

export const layerEventAuthority = Layer.sync(EventAuthority)(() => makeAuthority(opensAccount));
