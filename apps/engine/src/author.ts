import type { AuthorCause, AuthorFailure, AuthorInput, AuthorNext, AuthorReceipt, CaptureCause, ChangingAction } from "@ownmcp.dev/contracts/authoring";
import { makeMarks, type Marks } from "@ownmcp.dev/browser/authoring/recorder";
import { makeRunner, type OpenRecording, type Opening, type Runner } from "@ownmcp.dev/browser/authoring/runner";
import { makeRedacted } from "@ownmcp.dev/browser/authoring/snapshot";
import type { AuthorChain } from "@ownmcp.dev/core/dispatcher";
import type { Cooldown, LeaseFailure } from "@ownmcp.dev/core/executor";
import type { Custodian, RedactedText } from "@ownmcp.dev/core/redact";
import { publicOrigin } from "@ownmcp.dev/format/document";
import { Clock, Effect, Exit, Schema, Scope } from "effect";
import type { SqlError } from "effect/sql";
import type { RecordingLease, RecordingTab, WindowFailure } from "./dispatch.ts";
import { type Ended, makeRecordings, type RecordingOwner, type RecordingRows } from "./recordings.ts";
import type { Reports } from "./sign-in-finding.ts";

export class AddressClosed extends Schema.TaggedError<AddressClosed>()("AddressClosed", { address: Schema.String }) {}

export interface RecordingStore {
  readonly openIn: (owner: RecordingOwner, recording: string, opening: Opening) => Effect.Effect<OpenRecording, { readonly cause: CaptureCause }, Scope.Scope>;
  readonly step: (owner: RecordingOwner, recording: string, told: { readonly step: RedactedText; readonly answer: RedactedText }) => Effect.Effect<void>;
}

export interface Author {
  readonly scope: string;
  readonly chain: AuthorChain;
  readonly allows: (action: AuthorInput["action"]) => Effect.Effect<boolean>;
}

export type Recognized = "own" | "other" | "unknown";

export interface AuthorParts<E> {
  readonly rows: RecordingRows<E>;
  readonly store: RecordingStore;
  readonly leaseOf: (account: string) => Effect.Effect<RecordingLease, LeaseFailure, Scope.Scope>;
  readonly originsOf: (account: string) => Effect.Effect<ReadonlySet<string>>;
  readonly named: Effect.Effect<ReadonlySet<string>>;
  readonly recognized: (account: string, reports: Reports) => Effect.Effect<Recognized>;
  readonly required: ReadonlyArray<string>;
  readonly custodiansOf: (account: string) => Effect.Effect<ReadonlyArray<Custodian>>;
  readonly offered: ReadonlySet<ChangingAction>;
  readonly isOpen: (owner: RecordingOwner, recording: string) => Effect.Effect<boolean, SqlError.SqlError>;
  readonly cools: (account: string, cooldown: Cooldown) => Effect.Effect<void, SqlError.SqlError>;
}

export interface Told {
  readonly at: number;
  readonly line: number;
  readonly address?: string;
  readonly closed?: ReadonlyArray<string>;
}

interface Reach {
  readonly start: string;
  readonly origins: ReadonlySet<string>;
  readonly named: ReadonlySet<string>;
}

const hostOf = (address: string) => new URL(address).hostname.replace(/\.$/u, "");

export const opensWithin = ({ start, origins, named }: Reach) => {
  const own = hostOf(start).replace(/^www\./u, "");
  const begun = publicOrigin(start, named);
  return (address: string) => {
    const origin = publicOrigin(address, named);
    if (origin === undefined) return false;
    return origin === begun || origins.has(origin) || (new URL(origin).protocol === "https:" && (hostOf(address) === own || hostOf(address).endsWith(`.${own}`)));
  };
};

interface Seat {
  readonly scope: Scope.Closeable;
  readonly tab: RecordingTab;
  origin: string;
  runner: Runner;
  runs: Scope.Closeable;
}

interface Held {
  readonly author: Author;
  readonly account: string;
  readonly scope: Scope.Scope;
  readonly lease: RecordingLease;
  readonly marks: Marks;
  readonly named: ReadonlySet<string>;
  readonly opens: (address: string) => boolean;
  address: string;
  line: number;
  seat: Seat | undefined;
  raises: Effect.Effect<void> | undefined;
  asks: boolean;
}

export const toolOf = (action: ChangingAction) => `author_${action}`;

const navigateNext: AuthorNext = { kind: "navigate" };

const refused = (cause: AuthorCause, next: AuthorNext): AuthorFailure => ({ _tag: "AuthorFailure", dispatch: "not-started", cause, next });

const noTab = refused({ _tag: "SessionUnavailable" }, navigateNext);

const closedAddress = refused({ _tag: "OriginDenied" }, { kind: "correct_input" });

const otherPerson = refused({ _tag: "SessionChanged" }, { kind: "sign_in_again" });

const leaseRefused = ({ _tag }: LeaseFailure) => refused({ _tag: _tag === "AccountPaused" ? "AccountPaused" : "SessionUnavailable" }, { kind: "ask_the_user" });

const named = (input: AuthorInput): string => {
  const target = "target" in input && input.target !== undefined ? ("selector" in input.target ? input.target.selector : `${input.target.role} ${JSON.stringify(input.target.name)}`) : "";
  switch (input.action) {
    case "navigate":
      return `navigate ${input.address}`;
    case "press":
      return `press ${input.key}`;
    default:
      return `${input.action} ${target}`.trim();
  }
};

export const makeAuthor = <E>({ rows, store, leaseOf, originsOf, named: namedOrigins, recognized, required, custodiansOf, offered, isOpen, cools }: AuthorParts<E>) =>
  Effect.gen(function* () {
    const recordings = yield* makeRecordings<Held, E>(rows);

    const closes = (held: Held, seat: Seat) =>
      Effect.suspend(() => {
        if (held.seat === seat) held.seat = undefined;
        return Scope.close(seat.scope, Exit.void);
      });

    const runnerFor = (held: Held, id: string, tab: RecordingTab, origin: string) => {
      const { author, account, marks } = held;
      const owner = { account, scope: author.scope };
      return makeRunner({
        chain: author.chain,
        session: id,
        tab: { generation: tab.generation, current: tab.current, target: tab.target, origin },
        offered,
        toolOf,
        invalidates: () => [],
        allows: author.allows,
        standing: tab.standing,
        open: (opening) => store.openIn(owner, id, opening),
        required,
        custodians: custodiansOf(account),
        marks,
        isSessionOpen: (session) => isOpen(owner, session),
        cools: (cooldown) => cools(account, cooldown),
      });
    };

    const seated = (held: Held, id: string, origin: string) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const scope = yield* Scope.fork(held.scope, "sequential");
          return yield* restore(
            Effect.gen(function* () {
              const tab = yield* held.lease.tab({ opens: held.opens, shows: (address) => publicOrigin(address, held.named) !== undefined });
              const runs = yield* Scope.fork(scope, "sequential");
              const seat: Seat = { scope, tab, origin, runs, runner: yield* Scope.provide(runnerFor(held, id, tab, origin), runs) };
              yield* Effect.forkIn(Effect.andThen(tab.gone, closes(held, seat)), held.scope);
              return seat;
            }).pipe(Scope.provide(scope)),
          ).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
        }),
      );

    const movedTo = (held: Held, id: string, seat: Seat, origin: string) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const runs = yield* Scope.fork(seat.scope, "sequential");
          const runner = yield* Scope.provide(runnerFor(held, id, seat.tab, origin), runs);
          yield* Scope.close(seat.runs, Exit.void);
          Object.assign(seat, { origin, runner, runs });
        }),
      );

    const pageOf = (seat: Seat | undefined) => (seat === undefined ? Effect.undefined : Effect.orElseSucceed(seat.tab.page, () => undefined));

    const isOwnPerson = (held: Held) =>
      Effect.gen(function* () {
        if (!held.asks) return true;
        const reports = yield* Effect.mapError(held.lease.reports, leaseRefused);
        if ((yield* recognized(held.account, reports)) === "other") return false;
        held.asks = false;
        return true;
      });

    const navigated = (held: Held, id: string, input: Extract<AuthorInput, { readonly action: "navigate" }>) =>
      Effect.gen(function* () {
        const origin = publicOrigin(input.address, held.named);
        if (origin === undefined || !held.opens(input.address)) return yield* Effect.fail(closedAddress);
        if (!(yield* isOwnPerson(held))) return yield* Effect.fail(otherPerson);
        const former = held.seat;
        if (former !== undefined && former.origin === origin && (yield* pageOf(former))?.origin === origin) return yield* former.runner(input);
        const seat = yield* Effect.mapError(seated(held, id, origin), leaseRefused);
        const settles = Effect.flatMap(pageOf(seat), (page) => {
          if (page === undefined || page.isEmpty) return closes(held, seat);
          held.seat = seat;
          return former === undefined ? Effect.void : closes(held, former);
        });
        return yield* Effect.ensuring(seat.runner(input), settles);
      });

    const beside = (held: Held, id: string, input: Exclude<AuthorInput, { readonly action: "navigate" }>) =>
      Effect.gen(function* () {
        const { seat } = held;
        const page = yield* pageOf(seat);
        if (seat === undefined || page?.origin === undefined) return yield* Effect.fail(noTab);
        if (page.origin !== seat.origin) yield* movedTo(held, id, seat, page.origin);
        return yield* seat.runner(input);
      });

    const act = (scope: string, id: string, input: AuthorInput): Effect.Effect<AuthorReceipt & Told, (AuthorFailure & Told) | RecordingRefusal> =>
      recordings.within(scope, id, (held, notes) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          const exit = yield* Effect.exit(input.action === "navigate" ? navigated(held, id, input) : beside(held, id, input));
          const { seat } = held;
          const standing = seat === undefined ? undefined : yield* seat.tab.standing;
          if (seat !== undefined && standing === "otherAccount") {
            held.asks = true;
            yield* closes(held, seat);
          }
          const [page, refusedByGate] = [yield* pageOf(held.seat), seat === undefined ? [] : yield* seat.tab.refused];
          if (page !== undefined && page.origin !== undefined) held.address = page.address;
          const { text } = yield* makeRedacted({ required, custodians: custodiansOf(held.account), marks: held.marks });
          const shut = [...new Set([...refusedByGate, ...(input.action === "navigate" && !held.opens(input.address) ? [input.address] : [])])];
          held.line += 1;
          const told: Told = { at, line: held.line, ...(page === undefined ? {} : { address: yield* text(page.address) }), ...(shut.length === 0 ? {} : { closed: yield* Effect.forEach(shut, text) }) };
          const shown = { ...told, ...(standing === undefined || standing === "otherAccount" ? {} : { standing }) };
          const judged = standing === "otherAccount" ? Effect.fail(otherPerson) : exit;
          const answered = yield* Effect.exit(
            Effect.mapBoth(judged, {
              onFailure: (failure) => (failure.cause._tag === "GrantDenied" ? { ...failure, at, line: held.line } : { ...failure, ...shown }),
              onSuccess: (receipt) => ({ ...receipt, ...shown }),
            }),
          );
          const failure = Exit.isFailure(answered) ? Exit.findErrorOption(answered) : undefined;
          const said = Exit.isSuccess(answered) ? answered.value.outcome : failure?._tag === "Some" ? failure.value.cause._tag : "OutcomeUnknown";
          const [step, answer] = [yield* text(named(input)), yield* text(said)];
          const wasSent = Exit.isSuccess(answered) ? answered.value.dispatch !== "not-started" : failure?._tag !== "Some" || failure.value.dispatch !== "not-started";
          if (input.action === "type" && wasSent) notes.typed();
          notes.step({ id: Exit.isSuccess(answered) ? answered.value.id : id, action: step, at, answer });
          yield* store.step({ account: held.account, scope }, id, { step, answer });
          return yield* answered;
        }),
      );

    const start = ({ author, account, address, tasks }: { readonly author: Author; readonly account: string; readonly address: string; readonly tasks: ReadonlyArray<string> }) =>
      Effect.gen(function* () {
        const registered = yield* namedOrigins;
        const website = publicOrigin(address, registered);
        if (website === undefined) return yield* new AddressClosed({ address });
        const make = Effect.gen(function* () {
          const scope = yield* Effect.scope;
          const lease = yield* leaseOf(account);
          const held: Held = { author, account, scope, lease, marks: makeMarks(), named: registered, opens: opensWithin({ start: address, origins: yield* originsOf(account), named: registered }), address, line: 0, seat: undefined, raises: undefined, asks: false };
          return held;
        });
        return yield* recordings.start({ account, scope: author.scope, website, tasks }, make);
      });

    const show = (scope: string, id: string): Effect.Effect<{ readonly address: string }, WindowFailure | RecordingRefusal> =>
      Effect.gen(function* () {
        const shown = yield* recordings.within(scope, id, (held) =>
          Effect.gen(function* () {
            if (held.raises !== undefined) return { address: held.address, ended: undefined, raises: held.raises };
            if (held.seat !== undefined) yield* closes(held, held.seat);
            const window = yield* Scope.provide(held.lease.show(held.address), held.scope);
            held.asks = true;
            held.raises = window.raise;
            return { address: held.address, ended: Effect.ensuring(window.ended, Effect.sync(() => void (held.raises = undefined))), raises: window.raise };
          }),
        );
        if (shown.ended !== undefined) yield* recordings.waitsFor(scope, id, shown.ended);
        yield* shown.raises;
        return { address: shown.address };
      });

    return { start, act, show, end: recordings.end, takeAway: recordings.takeAway, open: recordings.open };
  });

type RecordingRefusal = Effect.Error<ReturnType<Effect.Success<ReturnType<typeof makeRecordings<Held, never>>>["end"]>>;

export type Authoring = Effect.Success<ReturnType<typeof makeAuthor<never>>>;

export type { Ended };
