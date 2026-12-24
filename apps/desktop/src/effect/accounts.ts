import type { AccountConnectRequest, AccountConnectState, ConnectPhase } from "@ownmcp/contracts/connect";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { AccountState } from "@ownmcp/contracts/grant";
import { Clock, Effect, Option, Result, Semaphore, Stream, SubscriptionRef } from "effect";
import { rereads, waitingText } from "$lib/current.ts";
import { allowEngineFront, engine, enginePhases, openedEngine } from "$lib/shell.ts";
import { listAccountsAndSignIns } from "./access/contract.ts";
import { answered, begun, cancelling, cooled, coolsUntil, type FollowEnd, followed, type Known, type Listed, noted, nothingKnown, phaseOf, read, refused, signInOf, type Started, startedBetween, type Target, unread, unsent, unstarted, wantsCancel, withdrawn } from "./connecting.ts";
import { takingTurn } from "./pages/reads.ts";

const store = Effect.runSync(SubscriptionRef.make(nothingKnown));

export const known = SubscriptionRef.changes(store);

export const now = () => SubscriptionRef.getUnsafe(store);

export const change = (next: (known: Known) => Known) => SubscriptionRef.update(store, next);

const sites = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["integration list"]({}), ({ integrations }) => integrations)));

const list = Effect.gen(function* () {
  const { accounts, attempts = [] } = yield* listAccountsAndSignIns;
  const listed = yield* Effect.result(sites);
  if (Result.isFailure(listed) && accounts.length === 0 && now().sites === null) return yield* Effect.fail(listed.failure);
  return { accounts, attempts, sites: Result.isSuccess(listed) ? listed.success : null } satisfies Listed;
});

export const readAccounts = takingTurn(Effect.tap(list, (listed) => change((held) => read(held, listed))));

export const readAgain = Effect.suspend(() => (now().accounts === null || now().unread !== null ? Effect.void : Effect.ignore(readAccounts)));

export const note = (account: string, state: AccountState) => change((held) => noted(held, account, state));

export const reading = Stream.mapEffect(rereads(enginePhases), (phase) => {
  if (waitingText(phase) !== null) return change((held) => unread(held, null));
  return phase === "stopped" ? change((held) => unread(held, "stopped")) : Effect.catch(Effect.asVoid(readAccounts), (error) => change((held) => unread(held, error)));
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

const runs = Effect.map(Stream.runHead(enginePhases), (phase) => Option.contains(phase, "running"));

const leaves = Stream.runHead(Stream.filter(enginePhases, (phase) => phase !== "running"));

const runsAgain = Effect.map(Stream.runHead(Stream.filter(enginePhases, (phase) => phase === "running" || phase === "stopped")), (phase) => Option.contains(phase, "running"));

const afterPause = (pause: number) => Effect.andThen(Effect.raceFirst(Effect.sleep(pause), leaves), runsAgain);

const noResult: CatalogError = { _tag: "ReceiptUnavailable" };

const readFirst: ReadonlySet<CatalogError["_tag"]> = new Set(["ReceiptUnavailable", "AccountLimitReached"]);

const isConnected = (end: FollowEnd) => end._tag === "Answer" && end.answer.state === "connected";

const arrived = (attempt: string, end: FollowEnd) =>
  Effect.gen(function* () {
    const missed = isConnected(end) || (end._tag === "Failure" && readFirst.has(end.error._tag)) ? Result.isFailure(yield* Effect.result(readAccounts)) : false;
    yield* change((held) => {
      const next = followed(held, attempt, end);
      return missed && isConnected(end) ? { ...next, behind: true } : next;
    });
  });

export const catchUp = Effect.gen(function* () {
  for (let pause = firstPause; now().behind; pause = longer(pause)) {
    if (!(yield* afterPause(pause))) return;
    yield* Effect.ignore(readAccounts);
  }
});

const triesUnanswered = 3;

export const follow = (attempt: string) =>
  Effect.gen(function* () {
    let phase: ConnectPhase | undefined;
    let lost = 0;
    let pause = firstPause;
    while (now().signIns.some((held) => held.attempt === attempt && phaseOf(held) !== undefined)) {
      const reply = yield* ask({ form: "follow", attempt, ...(phase === undefined ? {} : { state: phase }) });
      if (reply._tag !== "Unsent") {
        pause = firstPause;
        lost = reply._tag === "Failure" && reply.error._tag === "OutcomeUnknown" ? lost + 1 : 0;
      }
      if (reply._tag === "Unsent" || (lost > 0 && lost < triesUnanswered)) {
        if (!(yield* afterPause(pause))) yield* arrived(attempt, { _tag: "Failure", error: noResult });
        pause = longer(pause);
        phase = undefined;
        continue;
      }
      yield* arrived(attempt, reply);
      const held = now().signIns.find((one) => one.attempt === attempt);
      phase = held === undefined ? undefined : phaseOf(held);
    }
  });

const cancelAttempt = (attempt: string) =>
  Effect.gen(function* () {
    yield* change((held) => unsent(held, attempt, null));
    const reply = yield* ask({ form: "cancel", attempt });
    if (reply._tag === "Unsent") return yield* change((held) => unsent(held, attempt, "cancel"));
    if (reply._tag === "Answer") return yield* arrived(attempt, reply);
    if (reply.error._tag !== "ReceiptUnavailable") return;
    yield* Effect.ignore(readAccounts);
    yield* change((held) => {
      const over = held.signIns.find((one) => one.attempt === attempt);
      return over === undefined ? held : withdrawn(held, over);
    });
  });

const runningFor = ({ integration, account }: Target, { attempts }: Listed) =>
  attempts.find((one) => one.integration === integration && one.account === (account ?? undefined)) ?? attempts.find((one) => one.integration === integration && one.account === undefined);

const listedPhase = ({ attempt, state }: Listed["attempts"][number]): AccountConnectState => (state === "waiting" ? { state, attempt, finish: "close_window" } : { state, attempt });

const took = (started: Started, answer: AccountConnectState) =>
  Effect.gen(function* () {
    const cancels = wantsCancel(now(), started);
    yield* change((held) => answered(held, started, answer));
    if (cancels) yield* cancelAttempt(answer.attempt);
  });

const lost = (started: Started, error: CatalogError) =>
  Effect.gen(function* () {
    if (!(yield* afterPause(firstPause))) return yield* change((held) => refused(held, started, noResult));
    const listed = yield* Effect.result(readAccounts);
    const found = Result.isSuccess(listed) ? runningFor(started, listed.success) : undefined;
    yield* found === undefined ? change((held) => refused(held, started, error)) : took(started, listedPhase(found));
  });

const beginning = (wanted: Target, opener: string | null) =>
  SubscriptionRef.modify(store, (held) => {
    const next = begun(held, wanted, opener);
    return [startedBetween(held, next, wanted), next] as const;
  });

export const start = (wanted: Target, opener: string | null) =>
  Effect.gen(function* () {
    const started = yield* beginning(wanted, opener);
    if (started === null) return;
    const { integration, account } = wanted;
    const reply = yield* askForWindow(account === null ? { integration } : { account });
    if (reply._tag === "Unsent") return yield* change((held) => unstarted(held, started));
    if (reply._tag === "Answer") return yield* took(started, reply.answer);
    yield* reply.error._tag === "OutcomeUnknown" ? lost(started, reply.error) : change((held) => refused(held, started, reply.error));
  });

export const cancel = (wanted: Target) =>
  Effect.gen(function* () {
    if (!(yield* runs)) return yield* change((held) => withdrawn(held, wanted));
    yield* change((held) => cancelling(held, wanted));
    const held = signInOf(now(), wanted);
    if (held !== null && held.attempt !== null) yield* cancelAttempt(held.attempt);
  });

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

export const coolDown = (wanted: Target) =>
  Effect.gen(function* () {
    const held = signInOf(now(), wanted);
    const until = held === null ? null : coolsUntil(held);
    if (until === null) return;
    for (let left = until - (yield* Clock.currentTimeMillis); left > 0; left = until - (yield* Clock.currentTimeMillis)) yield* Effect.raceFirst(Effect.sleep(Math.min(left, longestSleep)), comesBack);
    yield* change((state) => cooled(state, wanted));
  });
