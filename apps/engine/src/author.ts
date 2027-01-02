import type { AuthorCause, AuthorFailure, AuthorInput, AuthorNext, AuthorReceipt, ChangingAction } from "@ownmcp.dev/contracts/authoring";
import { makeMarks, makeTaught, type Marks, type Taught } from "@ownmcp.dev/browser/authoring/recorder";
import { makeRunner, type Runner, type RunnerOptions } from "@ownmcp.dev/browser/authoring/runner";
import { makeRedacted } from "@ownmcp.dev/browser/authoring/snapshot";
import type { AccountPaused, Cooldown, LeaseFailure, RecipeWithdrawn } from "@ownmcp.dev/core/executor";
import type { GrantDenied } from "@ownmcp.dev/core/grant";
import { publicOrigin } from "@ownmcp.dev/format/document";
import type { Captures, CaptureRefused, RecordingGone } from "@ownmcp.dev/mirror/capture";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import { Clock, Context, DateTime, Effect, Exit, Schema, Scope } from "effect";
import type { AccountLease, PersonAnswers, RecordingLease, RecordingTab, WindowFailure } from "./dispatch.ts";
import { type Ended, makeRecordings, type Notes, type Place, type RecordingOwner } from "./recordings.ts";
import { siteFolder } from "./site-profiles.ts";

export class AddressClosed extends Schema.TaggedError<AddressClosed>()("AddressClosed", { address: Schema.String }) {}

export class AccountNeeded extends Schema.TaggedError<AccountNeeded>()("AccountNeeded", { accounts: Schema.Array(Schema.String) }) {}

interface StoreError {
  readonly _tag: "SqlError";
}

export type StoredRecordings = Pick<Captures, "begin" | "marksOf" | "openIn" | "mask" | "step" | "asked" | "end">;

export class RecordingStore extends Context.Service<RecordingStore, StoredRecordings>()("ownmcp/engine/RecordingStore") {}

export interface Rights {
  readonly chain: RunnerOptions["chain"];
  readonly allows: Effect.Effect<boolean>;
}

export interface Author {
  readonly scope: string;
  readonly rightsIn: (place: { readonly account: string; readonly isSite: boolean }) => Effect.Effect<Rights, GrantDenied | AccountPaused | RecipeWithdrawn, Scope.Scope>;
  readonly sees: (account: string) => Effect.Effect<boolean>;
  readonly waits: (account: string) => Effect.Effect<Cooldown | undefined>;
}

export interface AccountSite {
  readonly account: string;
  readonly origins: ReadonlySet<string>;
}

export type Recognized = { readonly _tag: "Clear" | "Other" | "Unanswered" | "NewSignIn" } | ({ readonly _tag: "Waits" } & Cooldown);

export interface AuthorParts<E> {
  readonly sessions: {
    readonly open: (owner: RecordingOwner) => Effect.Effect<string, E>;
    readonly end: (owner: RecordingOwner, id: string) => Effect.Effect<unknown, E>;
  };
  readonly store: StoredRecordings;
  readonly lease: Pick<AccountLease["Service"], "recording" | "siteRecording">;
  readonly accounts: Effect.Effect<ReadonlyArray<AccountSite>>;
  readonly websiteAccount: (host: string) => Effect.Effect<string, E>;
  readonly named: Effect.Effect<ReadonlySet<string>>;
  readonly recognized: (account: string, answers: PersonAnswers) => Effect.Effect<Recognized>;
  readonly offered: ReadonlySet<ChangingAction>;
  readonly isOpen: (owner: RecordingOwner, recording: string) => Effect.Effect<boolean, StoreError>;
  readonly cools: (account: string, cooldown: Cooldown) => Effect.Effect<void, StoreError>;
}

export interface Told {
  readonly at: number;
  readonly line: number;
  readonly address?: string;
  readonly closed?: ReadonlyArray<string>;
  readonly asked?: ReadonlyArray<string>;
}

interface AccountReach {
  readonly origins: ReadonlySet<string>;
  readonly named: ReadonlySet<string>;
}

interface WebsiteReach {
  readonly start: string;
  readonly named: ReadonlySet<string>;
  readonly ofAccounts: () => Iterable<string>;
  readonly isSealed: () => boolean;
}

const hostOf = ({ hostname }: URL) => hostname.replace(/\.$/u, "").replace(/^www\./u, "");

const withoutWww = (origin: string) => {
  const url = new URL(origin);
  return url.protocol === "https:" ? `https://${hostOf(url)}:${url.port}` : origin;
};

const isWithin = (origin: string, website: string) => {
  const [inner, outer] = [new URL(origin), new URL(website)];
  if (inner.protocol !== "https:" || outer.protocol !== "https:") return inner.origin === outer.origin;
  return hostOf(inner) === hostOf(outer) || hostOf(inner).endsWith(`.${hostOf(outer)}`);
};

export const opensInAccount = ({ origins, named }: AccountReach) => {
  const own = new Set([...origins].map(withoutWww));
  return (address: string) => {
    const origin = publicOrigin(address, named);
    return origin !== undefined && own.has(withoutWww(origin));
  };
};

export const opensOnWebsite = ({ start, named, ofAccounts, isSealed }: WebsiteReach) => {
  const begun = publicOrigin(start, named);
  return (address: string) => {
    const origin = publicOrigin(address, named);
    if (origin === undefined || [...ofAccounts()].some((other) => isWithin(origin, other))) return false;
    return !isSealed() || (begun !== undefined && isWithin(origin, begun));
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
  readonly rights: Rights;
  readonly account: string;
  readonly owner: CaptureOwner;
  readonly isSite: boolean;
  readonly start: string;
  readonly scope: Scope.Scope;
  readonly lease: RecordingLease;
  readonly taught: Taught;
  readonly named: ReadonlySet<string>;
  readonly opens: (address: string) => boolean;
  marks: Marks;
  address: string;
  line: number;
  seat: Seat | undefined;
  raises: Effect.Effect<void> | undefined;
  isSealed: boolean;
  ofAccounts: ReadonlyArray<string>;
  shut: ReadonlyArray<string>;
  asked: ReadonlyArray<string>;
  gone: "closed" | "recordingDeleted" | undefined;
}

export const toolOf = (action: ChangingAction) => `author_${action}`;

const learned = { required: [], custodians: Effect.succeed([]) };

const navigateNext: AuthorNext = { kind: "navigate" };

const refused = (cause: AuthorCause, next: AuthorNext): AuthorFailure => ({ _tag: "AuthorFailure", dispatch: "not-started", cause, next });

const noTab = refused({ _tag: "SessionUnavailable" }, navigateNext);

const closedAddress = refused({ _tag: "OriginDenied" }, { kind: "correct_input" });

const otherPerson = refused({ _tag: "SessionChanged" }, { kind: "sign_in_again" });

const notSure = (next: AuthorNext) => refused({ _tag: "AccountIdentityUnverified" }, next);

const waitsUntil = (cooldown: Cooldown) => {
  const until = DateTime.makeUnsafe(cooldown.until);
  return refused({ _tag: "CoolingDown", until, untilOrigin: cooldown.untilOrigin }, { kind: "wait_until", until });
};

const leaseRefused = ({ _tag }: LeaseFailure) => refused({ _tag: _tag === "AccountPaused" ? "AccountPaused" : "SessionUnavailable" }, { kind: "ask_the_user" });

const nameIn = (input: AuthorInput) => ("target" in input && input.target !== undefined && "name" in input.target ? input.target.name : undefined);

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

export const ownerOf = ({ account, isSite, scope, website }: Place): CaptureOwner => (isSite ? { _tag: "Site", site: new URL(website).host, profile: scope } : { _tag: "Account", account });

const textIn = ({ marks, taught }: Held) => Effect.map(makeRedacted({ ...learned, marks, taught }), ({ text }) => text);

const goneIn =
  (held: Held) =>
  ({ state }: RecordingGone) =>
    void (held.gone ??= state === "unknown" ? "recordingDeleted" : "closed");

const noted = (held: Held, work: Effect.Effect<void, CaptureRefused | RecordingGone>) =>
  Effect.catch(work, (error) => (error._tag === "RecordingGone" ? Effect.sync(() => goneIn(held)(error)) : Effect.logWarning(`A line of a recording could not be stored: ${error.cause}.`)));

export const makeAuthor = <E>({ sessions, store, lease: leases, accounts, websiteAccount, named: namedOrigins, recognized, offered, isOpen, cools }: AuthorParts<E>) =>
  Effect.gen(function* () {
    const recordings = yield* makeRecordings<Held, E | CaptureRefused>({
      begin: (place, held) =>
        Effect.gen(function* () {
          const id = yield* sessions.open(place);
          const begun = Effect.andThen(store.begin(held.owner, { id, profile: place.scope, website: new URL(place.website).host, tasks: place.tasks }), store.marksOf(held.owner));
          const key = yield* Effect.onError(begun, () => Effect.andThen(Effect.ignore(sessions.end(place, id)), Effect.ignore(store.end(held.owner, id, { state: "interrupted", cause: "closed" }))));
          held.marks = makeMarks(undefined, undefined, key);
          return id;
        }),
      end: (place, id, { reason, lost, ...end }, held) =>
        Effect.gen(function* () {
          const text = yield* textIn(held);
          const ended = yield* Effect.exit(sessions.end(place, id));
          yield* Effect.catchTag(store.end(held.owner, id, { ...(end.state === "interrupted" ? { state: end.state, cause: end.cause } : { state: end.state }), reason: yield* text(reason), ...(lost === undefined ? {} : { unsent: true }) }), "RecordingGone", () => Effect.void);
          yield* ended;
        }),
    });

    const shutIn = (held: Held, seat: Seat) => Effect.map(seat.tab.refused, (addresses) => void (held.shut = [...held.shut, ...addresses]));

    const closes = (held: Held, seat: Seat) =>
      Effect.suspend(() => {
        if (held.seat === seat) held.seat = undefined;
        return Effect.ensuring(shutIn(held, seat), Scope.close(seat.scope, Exit.void));
      });

    const runnerFor = (held: Held, id: string, tab: RecordingTab, origin: string) => {
      const { author, rights, account, owner, marks, taught } = held;
      return makeRunner({
        chain: rights.chain,
        session: id,
        tab: { generation: tab.generation, current: tab.current, target: tab.target, origin },
        offered,
        toolOf,
        invalidates: () => [],
        allows: () => rights.allows,
        standing: tab.standing,
        open: (opening) => Effect.catchTag(store.openIn(owner, id, opening), "RecordingGone", (gone) => Effect.andThen(Effect.sync(() => goneIn(held)(gone)), Effect.fail({ cause: "unreadable" as const }))),
        ...learned,
        marks,
        taught,
        masksEarlier: (masking) => store.mask(owner, id, masking),
        isSessionOpen: (session) => isOpen({ account, scope: author.scope }, session),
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
          yield* Scope.close(seat.runs, Exit.void);
          const runner = yield* Scope.provide(runnerFor(held, id, seat.tab, origin), runs);
          Object.assign(seat, { origin, runner, runs });
        }),
      );

    const pageOf = (seat: Seat | undefined) => (seat === undefined ? Effect.undefined : Effect.orElseSucceed(seat.tab.page, () => undefined));

    const runIn = (seat: Seat, input: AuthorInput) =>
      Effect.catch(seat.runner(input), (failure) =>
        failure.cause._tag === "SessionUnavailable" ? Effect.flatMap(pageOf(seat), (page) => Effect.fail(page === undefined ? { ...failure, next: navigateNext } : failure)) : Effect.fail(failure),
      );

    const asksAt = (held: Held, id: string) => (origin: string) =>
      Effect.gen(function* () {
        held.line += 1;
        held.asked = [...held.asked, origin];
        const text = yield* textIn(held);
        yield* noted(held, store.asked(held.owner, id, { at: yield* Clock.currentTimeMillis, origin: yield* text(origin) }));
      });

    const whenFree = ({ author, account }: Held) => Effect.flatMap(author.waits(account), (cooldown) => (cooldown === undefined ? Effect.void : Effect.fail(waitsUntil(cooldown))));

    const ownPerson = (held: Held, id: string, asking: Notes["asking"]) =>
      Effect.gen(function* () {
        const doubt = yield* held.lease.doubt;
        if (doubt === undefined) return;
        yield* whenFree(held);
        const answers = yield* Effect.mapError(asking(held.lease.answers(asksAt(held, id))), (failure) => (failure._tag === "AccountPaused" ? leaseRefused(failure) : notSure(navigateNext)));
        const found = yield* recognized(held.account, answers);
        switch (found._tag) {
          case "Clear":
            return yield* doubt.settled;
          case "Other":
            yield* held.lease.doubted;
            return yield* Effect.fail(otherPerson);
          case "Waits":
            yield* Effect.ignore(cools(held.account, found));
            return yield* Effect.fail(waitsUntil(found));
          case "Unanswered":
            return yield* Effect.fail(notSure(navigateNext));
          case "NewSignIn":
            return yield* Effect.fail(notSure({ kind: "sign_in_again", otherwise: "disconnect_and_record_without_account" }));
        }
      });

    const navigated = (held: Held, id: string, input: Extract<AuthorInput, { readonly action: "navigate" }>, asking: Notes["asking"]) =>
      Effect.gen(function* () {
        const origin = publicOrigin(input.address, held.named);
        if (origin === undefined || !held.opens(input.address)) return yield* Effect.fail(closedAddress);
        const former = held.seat;
        if ((yield* held.lease.doubt) === undefined && former !== undefined && former.origin === origin && (yield* pageOf(former))?.origin === origin) return yield* runIn(former, input);
        const seat = yield* Effect.mapError(seated(held, id, origin), leaseRefused);
        const settles = Effect.flatMap(pageOf(seat), (page) => {
          if (page === undefined || page.isEmpty) return closes(held, seat);
          held.seat = seat;
          return former === undefined ? Effect.void : closes(held, former);
        });
        return yield* Effect.ensuring(Effect.andThen(ownPerson(held, id, asking), runIn(seat, input)), settles);
      });

    const beside = (held: Held, id: string, input: Exclude<AuthorInput, { readonly action: "navigate" }>) =>
      Effect.gen(function* () {
        const { seat } = held;
        const page = yield* pageOf(seat);
        if (seat === undefined || page?.origin === undefined) return yield* Effect.fail(noTab);
        if (!held.opens(page.address)) return yield* Effect.andThen(closes(held, seat), Effect.fail(closedAddress));
        if (page.origin !== seat.origin) yield* movedTo(held, id, seat, page.origin);
        return yield* runIn(seat, input);
      });

    const act = (scope: string, id: string, input: AuthorInput): Effect.Effect<AuthorReceipt & Told, (AuthorFailure & Told) | RecordingRefusal> =>
      recordings.within(scope, id, (held, notes) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          if (held.isSite) held.ofAccounts = yield* originsOfAccounts;
          const runs = input.action === "navigate" ? navigated(held, id, input, notes.asking) : beside(held, id, input);
          const exit = yield* Effect.exit(Effect.andThen(input.action === "click" || input.action === "press" ? whenFree(held) : Effect.void, runs));
          const { seat } = held;
          const standing = seat === undefined ? undefined : yield* seat.tab.standing;
          if (seat !== undefined && standing === "otherAccount") {
            yield* held.lease.doubted;
            yield* closes(held, seat);
          }
          const page = yield* pageOf(held.seat);
          if (held.seat !== undefined) yield* shutIn(held, held.seat);
          if (page !== undefined && page.origin !== undefined) held.address = page.address;
          const text = yield* textIn(held);
          const shut = [...new Set([...held.shut, ...(input.action === "navigate" && !held.opens(input.address) ? [input.address] : [])])];
          held.shut = [];
          const asked = yield* Effect.forEach(held.asked, text);
          held.asked = [];
          held.line += 1;
          const told: Told = { at, line: held.line, ...(page === undefined ? {} : { address: yield* text(page.address) }), ...(shut.length === 0 ? {} : { closed: yield* Effect.forEach(shut, text) }), ...(asked.length === 0 ? {} : { asked }) };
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
          const name = nameIn(input);
          const wasSent = Exit.isSuccess(answered) ? answered.value.dispatch !== "not-started" : failure?._tag !== "Some" || failure.value.dispatch !== "not-started";
          if (input.action === "type" && wasSent) notes.typed();
          notes.step({ id: Exit.isSuccess(answered) ? answered.value.id : id, action: step, at, answer });
          yield* noted(held, store.step(held.owner, id, { action: input.action, ...(name === undefined ? {} : { target: yield* text(name) }), step, answer }));
          if (held.gone !== undefined) notes.closed(held.gone);
          else if (said === "SessionEnded") notes.closed("closed");
          return yield* answered;
        }),
      );

    const originsOfAccounts = Effect.map(accounts, (all) => all.flatMap(({ origins }) => [...origins]));

    const startsIn = (author: Author, signedIn: string | undefined, address: string, registered: ReadonlySet<string>) =>
      Effect.gen(function* () {
        const website = publicOrigin(address, registered);
        const all = yield* accounts;
        if (website === undefined) return yield* new AddressClosed({ address });
        if (signedIn === undefined) {
          const there = all.filter(({ origins }) => [...origins].some((origin) => isWithin(website, origin))).map(({ account }) => account);
          if (there.length > 0) return yield* new AccountNeeded({ accounts: yield* Effect.filter(there, author.sees) });
          return { website, origins: new Set<string>() };
        }
        const origins = all.find(({ account }) => account === signedIn)?.origins ?? new Set<string>();
        return opensInAccount({ origins, named: registered })(address) ? { website, origins } : yield* new AddressClosed({ address });
      });

    const start = ({ author, account: signedIn, address, tasks }: { readonly author: Author; readonly account?: string; readonly address: string; readonly tasks: ReadonlyArray<string> }) =>
      Effect.gen(function* () {
        const registered = yield* namedOrigins;
        const { website, origins } = yield* startsIn(author, signedIn, address, registered);
        const site = { scope: author.scope, origin: website };
        const account = signedIn ?? (yield* websiteAccount(new URL(website).host));
        const place: Place = { account, isSite: signedIn === undefined, profile: signedIn ?? siteFolder(site), scope: author.scope, website, tasks };
        const make = Effect.gen(function* () {
          const scope = yield* Effect.scope;
          const rights = yield* author.rightsIn({ account, isSite: signedIn === undefined });
          const lease = yield* signedIn === undefined ? leases.siteRecording(site) : leases.recording(signedIn);
          const opens = signedIn === undefined ? opensOnWebsite({ start: address, named: registered, ofAccounts: () => held.ofAccounts, isSealed: () => held.isSealed }) : opensInAccount({ origins, named: registered });
          const held: Held = { author, rights, account, owner: ownerOf(place), isSite: signedIn === undefined, scope, lease, marks: makeMarks(), taught: makeTaught(), named: registered, opens, start: address, address, line: 0, seat: undefined, raises: undefined, isSealed: yield* lease.holdsSignIn, ofAccounts: yield* originsOfAccounts, shut: [], asked: [], gone: undefined };
          return held;
        });
        return yield* recordings.start(place, make);
      });

    const show = (scope: string, id: string): Effect.Effect<{ readonly address: string }, WindowFailure | RecordingRefusal> =>
      Effect.gen(function* () {
        const shown = yield* recordings.within(scope, id, (held) =>
          Effect.gen(function* () {
            const text = yield* textIn(held);
            if (held.raises !== undefined) return { address: yield* text(held.address), ended: undefined, raises: held.raises };
            if (held.seat !== undefined) yield* closes(held, held.seat);
            held.isSealed = true;
            if (!held.opens(held.address)) held.address = held.start;
            const window = yield* Scope.provide(held.lease.show(held.address), held.scope);
            held.raises = window.raise;
            return { address: yield* text(held.address), ended: Effect.ensuring(window.ended, Effect.sync(() => void (held.raises = undefined))), raises: window.raise };
          }),
        );
        if (shown.ended !== undefined) yield* recordings.waitsFor(scope, id, shown.ended);
        yield* shown.raises;
        return { address: shown.address };
      });

    return { start, act, show, end: recordings.end, takeAway: recordings.takeAway, open: recordings.open, apart: recordings.apart };
  });

type RecordingRefusal = Effect.Error<ReturnType<Effect.Success<ReturnType<typeof makeRecordings<Held, never>>>["end"]>>;

export type { Ended };
