import type { AccountConnectRequest, AccountConnectState, StepId } from "@ownmcp.dev/contracts/connect";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import { Clock, Effect, Option, type Redacted, Result, Schedule, Semaphore, Stream, SubscriptionRef } from "effect";
import { Command } from "effect/ui";
import { rereads, waitingText } from "$lib/current.ts";
import { allowEngineFront, engine, enginePhases, installUpdate, openedEngine, replyToStep, shownCode, updates } from "$lib/shell.ts";
import { listAccountsAndSignIns } from "./access/contract.ts";
import { adding, answered, asked, begun, cancelling, checkEnded, chosen, cooled, coolsUntil, type FollowEnd, followed, hidden, isStepped, type Known, knownState, lacksIntegration, type Listed, noted, nothingKnown, onlyOffer, opensAtOnce, phaseOf, read, refused, rested, seenAgain, shownLack, shownSignIn, signInOf, type Started, startedBetween, type Target, told, tried, unread, unsent, unstarted, wantsCancel, withdrawn } from "./connecting.ts";
import { forgetEnded } from "./deletion-run.ts";
import { isLoading } from "./integration-state.ts";
import { takingTurn } from "./pages/reads.ts";

const store = Effect.runSync(SubscriptionRef.make(nothingKnown));

export const known = SubscriptionRef.changes(store);

export const now = () => SubscriptionRef.getUnsafe(store);

export const change = (next: (known: Known) => Known) => SubscriptionRef.update(store, next);

const sites = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["integration list"]({}), ({ integrations }) => integrations)));

const status = Effect.option(Effect.scoped(Effect.flatMap(engine, (client) => client["status show"]({}))));

const list = Effect.gen(function* () {
  const { accounts, asked, attempts = [] } = yield* listAccountsAndSignIns;
  const listed = yield* Effect.result(sites);
  if (Result.isFailure(listed) && accounts.length === 0 && now().sites === null) return yield* Effect.fail(listed.failure);
  return { accounts, asked, attempts, sites: Result.isSuccess(listed) ? listed.success : null } satisfies Listed;
});

export const readInTurn = Effect.gen(function* () {
  const [shown, listed] = yield* Effect.all([status, Effect.result(list)], { concurrency: "unbounded" });
  yield* change((held) => {
    const known = Option.isSome(shown) ? told(held, shown.value) : held;
    return Result.isSuccess(listed) ? read(known, listed.success) : known;
  });
  const { sites, ...rest } = yield* Effect.fromResult(listed);
  return { ...rest, sites: sites ?? now().sites ?? [] };
});

export const readAccounts = takingTurn(readInTurn);

export const readAgain = Effect.suspend(() => (now().accounts === null || now().unread !== null ? Effect.void : Effect.ignore(readAccounts)));

const readOrTell = Effect.catch(Effect.asVoid(readAccounts), (error) => change((held) => unread(held, error)));

export const LookForAccount = Command.make("ownmcp/LookForAccount", {}, () => readOrTell);

export const note = (account: string, state: AccountState) => change((held) => noted(held, account, state));

export const reading = Stream.mapEffect(rereads, (phase) => {
  if (waitingText(phase) !== null) return change((held) => unread(held, null));
  return phase === "stopped" ? change((held) => unread(held, "stopped")) : readOrTell;
});

export const followUpdate = Stream.mapEffect(updates, ({ update: { kind } }) => change((held) => ({ ...held, update: kind === "ready" || kind === "installing" ? kind : null })));

export const install = Effect.ignore(Effect.tryPromise(installUpdate));

export const check = Effect.gen(function* () {
  const before = now().registry?.failure;
  yield* Effect.ignore(Effect.scoped(Effect.flatMap(engine, (client) => client["integration refresh"]({}))));
  yield* Effect.ignore(readAccounts);
  const at = yield* Clock.currentTimeMillis;
  yield* change((held) => checkEnded(held, { at, before }));
});

const loadingPause = 1_000;

export const untilLoaded = Effect.gen(function* () {
  while (isLoading(now().registry)) {
    yield* Effect.sleep(loadingPause);
    yield* running;
    const shown = yield* status;
    if (Option.isSome(shown) && !isLoading(shown.value.registry ?? null)) yield* Effect.ignore(readAccounts);
  }
});

type Reply = FollowEnd | { readonly _tag: "Unsent" };

const asking = (first: Effect.Effect<unknown>) => (request: AccountConnectRequest) =>
  Effect.match(Effect.scoped(Effect.flatMap(openedEngine, (client) => Effect.andThen(first, client["account connect"](request)))), {
    onFailure: (error): Reply => (error._tag === "Unopened" ? { _tag: "Unsent" } : { _tag: "Failure", error }),
    onSuccess: (answer): Reply => ({ _tag: "Answer", answer }),
  });

const ask = asking(Effect.void);

const askForWindow = asking(Effect.promise(allowEngineFront));

const firstPause = 1_000;

const longestPause = 15_000;

const longer = (pause: number) => Math.min(pause * 2, longestPause);

export const runs = Effect.map(Stream.runHead(enginePhases), (phase) => Option.contains(phase, "running"));

const leaves = Stream.runHead(Stream.filter(enginePhases, (phase) => phase !== "running"));

const runsAgain = Effect.map(Stream.runHead(Stream.filter(enginePhases, (phase) => phase === "running" || phase === "stopped")), (phase) => Option.contains(phase, "running"));

const afterPause = (pause: number) =>
  Effect.gen(function* () {
    const left = yield* Effect.raceFirst(Effect.as(Effect.sleep(pause), false), Effect.as(leaves, true));
    if (!(yield* runsAgain)) return "stopped";
    return left ? "restarted" : "same";
  });

const noResult: CatalogError = { _tag: "ReceiptUnavailable" };

const showsInList = (end: FollowEnd) => (end._tag === "Answer" ? end.answer.state === "connected" : end.error._tag === "ReceiptUnavailable" || end.error._tag === "AccountLimitReached" || lacksIntegration(end.error));

const renewing = (wanted: (known: Known) => Target | null, next: (known: Known) => Known) =>
  Effect.uninterruptible(
    Effect.flatMap(
      SubscriptionRef.modify(store, (held) => {
        const [target, after] = [wanted(held), next(held)];
        return [target === null ? null : startedBetween(held, after, target), after] as const;
      }),
      (renewal) => (renewal === null ? Effect.void : Effect.forkDetach(Effect.interruptible(begin(renewal)))),
    ),
  );

const isSeen = () => document.visibilityState === "visible";

const comesIntoView = Effect.suspend(() => (isSeen() ? Effect.void : Stream.runHead(Stream.filter(Stream.fromEventListener(document, "visibilitychange"), isSeen))));

export const renewOnceSeen = (wanted: Target) => Effect.andThen(comesIntoView, renewing(() => wanted, (held) => seenAgain(held, wanted)));

const arrived = (attempt: string, end: FollowEnd): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (end._tag === "Answer" && end.answer.state === "connected" && end.answer.account !== undefined) yield* forgetEnded(end.answer.account);
    if (showsInList(end)) yield* Effect.ignore(readAccounts);
    yield* renewing(
      (held) => held.signIns.find((one) => one.attempt === attempt) ?? null,
      (held) => followed(held, attempt, end, isSeen()),
    );
  });

const running = Stream.runHead(Stream.filter(enginePhases, (phase) => phase === "running"));

export const catchUp = Effect.gen(function* () {
  for (let pause = firstPause; now().behind; pause = longer(pause)) {
    yield* Effect.sleep(pause);
    yield* running;
    yield* Effect.ignore(readAccounts);
  }
});

const triesUnanswered = 3;

export const follow = (attempt: string) =>
  Effect.gen(function* () {
    let seen: ReturnType<typeof knownState> = {};
    let lost = 0;
    let pause = firstPause;
    while (now().signIns.some((held) => held.attempt === attempt && phaseOf(held) !== undefined)) {
      const reply = yield* ask({ form: "follow", attempt, ...seen });
      if (reply._tag !== "Unsent") {
        pause = firstPause;
        lost = reply._tag === "Failure" && reply.error._tag === "OutcomeUnknown" ? lost + 1 : 0;
      }
      if (reply._tag === "Unsent" || (lost > 0 && lost < triesUnanswered)) {
        const engine = yield* afterPause(pause);
        if (engine === "stopped") yield* arrived(attempt, { _tag: "Failure", error: noResult });
        pause = engine === "same" ? longer(pause) : firstPause;
        seen = {};
        continue;
      }
      yield* arrived(attempt, reply);
      const held = now().signIns.find((one) => one.attempt === attempt);
      seen = held === undefined ? {} : knownState(held);
    }
  });

const cancelAttempt = (attempt: string) =>
  Effect.gen(function* () {
    yield* change((held) => unsent(held, attempt, null));
    const reply = yield* ask({ form: "cancel", attempt });
    if (reply._tag === "Unsent") yield* change((held) => unsent(held, attempt, "cancel"));
    if (reply._tag === "Answer") yield* arrived(attempt, reply);
    if (reply._tag === "Failure" && reply.error._tag === "ReceiptUnavailable") {
      yield* Effect.ignore(readAccounts);
      yield* change((held) => {
        const over = held.signIns.find((one) => one.attempt === attempt);
        return over === undefined ? held : withdrawn(held, over);
      });
    }
    return reply._tag !== "Unsent";
  });

const cancelInTheEnd = (attempt: string) =>
  Effect.gen(function* () {
    for (let pause = firstPause; !(yield* cancelAttempt(attempt)) && shownSignIn(now())?.attempt !== attempt; pause = longer(pause)) if ((yield* afterPause(pause)) !== "same") return;
  });

const runningFor = ({ integration, account }: Target, { attempts }: Listed) =>
  attempts.find((one) => one.integration === integration && one.account === (account ?? undefined)) ?? attempts.find((one) => one.integration === integration && one.account === undefined);

const listedPhase = ({ attempt, state }: Listed["attempts"][number]): AccountConnectState => {
  if (state === "waiting") return { state, attempt, finish: "close_window" };
  return { state: state === "step" ? "opening" : state, attempt };
};

const took = (started: Started, answer: AccountConnectState) =>
  Effect.gen(function* () {
    const cancels = wantsCancel(now(), started);
    yield* change((held) => answered(held, started, answer));
    if (cancels) yield* cancelInTheEnd(answer.attempt);
  });

const lost = (started: Started, error: CatalogError) =>
  Effect.gen(function* () {
    const engine = yield* afterPause(firstPause);
    if (engine === "stopped") return yield* change((held) => refused(held, started, noResult));
    let listed = yield* Effect.result(readAccounts);
    if (wantsCancel(now(), started)) {
      if (engine === "restarted") return yield* change((held) => refused(held, started, error));
      for (let pause = firstPause; Result.isFailure(listed); pause = longer(pause)) {
        yield* change((held) => refused(held, started, error));
        if ((yield* afterPause(pause)) !== "same") return;
        listed = yield* Effect.result(readAccounts);
      }
    }
    const found = Result.isSuccess(listed) ? runningFor(started, listed.success) : undefined;
    yield* found === undefined ? change((held) => refused(held, started, error)) : took(started, listedPhase(found));
  });

const beginning = (wanted: Target, opener: string | null) =>
  SubscriptionRef.modify(store, (held) => {
    const next = begun(held, wanted, opener);
    return [startedBetween(held, next, wanted), next] as const;
  });

const begin = (started: Started): Effect.Effect<CatalogError | null> =>
  Effect.gen(function* () {
    const { integration, account } = started;
    const reply = yield* askForWindow(account === null ? { integration } : { account });
    if (reply._tag === "Unsent") yield* change((held) => unstarted(held, started));
    if (reply._tag === "Answer") yield* took(started, reply.answer);
    if (reply._tag !== "Failure") return null;
    if (lacksIntegration(reply.error)) yield* Effect.ignore(readAccounts);
    yield* reply.error._tag === "OutcomeUnknown" ? lost(started, reply.error) : change((held) => refused(held, started, reply.error));
    return reply.error;
  });

export const start = (wanted: Target, opener: string | null) =>
  Effect.gen(function* () {
    const { registry } = now();
    const again = shownLack(now())?._tag === "Failed";
    const started = yield* beginning(wanted, opener);
    if (started === null) return;
    const error = yield* begin(started);
    if (!again || error === null || !lacksIntegration(error)) return;
    const at = yield* Clock.currentTimeMillis;
    yield* change((held) => tried(held, { at, before: registry?.failure }));
  });

export const cancel = (wanted: Target) =>
  Effect.gen(function* () {
    if (!(yield* runs)) return yield* change((held) => withdrawn(held, wanted));
    yield* change((held) => cancelling(held, wanted));
    const held = signInOf(now(), wanted);
    if (held !== null && held.attempt !== null) yield* cancelAttempt(held.attempt);
  });

export const enter = (wanted: Target, opener: string) => Effect.suspend(() => (opensAtOnce(now(), wanted) ? start(wanted, opener) : change((held) => asked(held, wanted, opener))));

export const add = (opener: string) =>
  Effect.suspend(() => {
    const only = onlyOffer(now());
    return only === null ? change((held) => adding(held, opener)) : enter(only, opener);
  });

export const hide = (leaves: boolean) =>
  Effect.gen(function* () {
    const shown = shownSignIn(now());
    yield* change((held) => hidden(held, leaves));
    if (shown !== null && isStepped(now(), shown)) yield* cancel(shown);
  });

const codeTries = 3;

export const codeOf = (attempt: string, step: StepId) =>
  shownCode(attempt, step).pipe(Effect.retry({ times: codeTries - 1, schedule: Schedule.spaced(firstPause), while: ({ _tag }) => _tag === "OutcomeUnknown" || _tag === "EngineStopped" }), Effect.result);

export const choose = (attempt: string, step: StepId, way: StepId) =>
  Effect.gen(function* () {
    yield* change((held) => chosen(held, attempt, step));
    const reply = yield* Effect.result(replyToStep(attempt, step, { way }));
    if (Result.isFailure(reply) && reply.failure._tag !== "OutcomeUnknown") yield* change((held) => chosen(held, attempt, null));
  });

export const give = (attempt: string, step: StepId, values: Readonly<Record<string, Redacted.Redacted<string>>>) => Effect.map(Effect.result(replyToStep(attempt, step, { values })), Result.isSuccess);

const presenting = Semaphore.makeUnsafe(1);

export const present = (attempt: string) =>
  Effect.ignore(
    presenting.withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        yield* change((held) => unsent(held, attempt, null));
        const reply = yield* askForWindow({ form: "present", attempt });
        if (reply._tag === "Unsent") yield* change((held) => unsent(held, attempt, "present"));
      }),
    ),
  );

const longestSleep = 60_000;

const comesBack = Effect.suspend(() => Stream.runHead(Stream.fromEventListener(window, "focus")));

const reaches = (until: number) =>
  Effect.gen(function* () {
    for (let left = until - (yield* Clock.currentTimeMillis); left > 0; left = until - (yield* Clock.currentTimeMillis)) yield* Effect.raceFirst(Effect.sleep(Math.min(left, longestSleep)), comesBack);
  });

export const rest = (until: number) => Effect.andThen(reaches(until), change((held) => rested(held, until)));

export const coolDown = (wanted: Target) =>
  Effect.gen(function* () {
    const held = signInOf(now(), wanted);
    const until = held === null ? null : coolsUntil(held);
    if (until === null) return;
    yield* reaches(until);
    yield* change((state) => cooled(state, wanted));
  });
