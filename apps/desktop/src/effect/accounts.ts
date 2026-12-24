import type { AccountConnectRequest, AccountConnectState, ConnectPhase } from "@ownmcp/contracts/connect";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { AccountState } from "@ownmcp/contracts/grant";
import { Clock, Effect, Result, Semaphore, Stream, SubscriptionRef } from "effect";
import { rereads, waitingText } from "$lib/current.ts";
import { allowEngineFront, engine, enginePhases } from "$lib/shell.ts";
import { listAccountsAndSignIns } from "./access/contract.ts";
import { answered, begun, cancelling, cooled, coolsUntil, type FollowEnd, followed, type Known, type Listed, noted, nothingKnown, phaseOf, read, refused, signInOf, starting, type Target, unread } from "./connecting.ts";
import { forgetDeletion } from "./deletion-run.ts";
import { takingTurn } from "./pages/reads.ts";

const store = Effect.runSync(SubscriptionRef.make(nothingKnown));

export const known = SubscriptionRef.changes(store);

export const now = () => SubscriptionRef.getUnsafe(store);

export const change = (next: (known: Known) => Known) => SubscriptionRef.update(store, next);

const sites = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["integration list"]({}), ({ integrations }) => integrations)));

const list = Effect.gen(function* () {
  const { accounts, asked, attempts = [] } = yield* listAccountsAndSignIns;
  const listed = yield* Effect.result(sites);
  if (Result.isFailure(listed) && accounts.length === 0 && now().sites === null) return yield* Effect.fail(listed.failure);
  return { accounts, asked, attempts, sites: Result.isSuccess(listed) ? listed.success : null } satisfies Listed;
});

export const readInTurn = Effect.map(
  Effect.tap(list, (listed) => change((held) => read(held, listed))),
  (listed) => ({ ...listed, sites: listed.sites ?? now().sites ?? [] }),
);

export const readAccounts = takingTurn(readInTurn);

export const readAgain = Effect.suspend(() => (now().accounts === null || now().unread !== null ? Effect.void : Effect.ignore(readAccounts)));

export const note = (account: string, state: AccountState) => change((held) => noted(held, account, state));

export const reading = Stream.mapEffect(rereads(enginePhases), (phase) => {
  if (waitingText(phase) !== null) return change((held) => unread(held, null));
  return phase === "stopped" ? change((held) => unread(held, "stopped")) : Effect.catch(Effect.asVoid(readAccounts), (error) => change((held) => unread(held, error)));
});

const asking = (first: Effect.Effect<unknown>) => (request: AccountConnectRequest) => Effect.scoped(Effect.flatMap(engine, (client) => Effect.andThen(first, client["account connect"](request))));

const ask = asking(Effect.void);

const askForWindow = asking(Effect.promise(allowEngineFront));

const running = Stream.runHead(Stream.filter(enginePhases, (phase) => phase === "running"));

const reconnected = Effect.andThen(Effect.sleep("1 second"), running);

const unanswered = (error: CatalogError) => error._tag === "OutcomeUnknown";

const endOf = (answer: Result.Result<AccountConnectState, CatalogError>): FollowEnd => (Result.isSuccess(answer) ? { _tag: "Answer", answer: answer.success } : { _tag: "Failure", error: answer.failure });

const showsInList = (end: FollowEnd) => (end._tag === "Answer" ? end.answer.state === "connected" : end.error._tag === "ReceiptUnavailable");

const arrived = (attempt: string, end: FollowEnd) =>
  Effect.gen(function* () {
    if (end._tag === "Answer" && end.answer.state === "connected") yield* forgetDeletion(end.answer.account);
    if (showsInList(end)) yield* Effect.ignore(readAccounts);
    yield* change((held) => followed(held, attempt, end));
  });

const triesUnanswered = 3;

export const follow = (attempt: string) =>
  Effect.gen(function* () {
    let phase: ConnectPhase | undefined;
    let tries = 0;
    while (now().signIns.some((held) => held.attempt === attempt && phaseOf(held) !== undefined)) {
      const answer = yield* Effect.result(ask({ form: "follow", attempt, ...(phase === undefined ? {} : { state: phase }) }));
      tries = Result.isFailure(answer) && unanswered(answer.failure) ? tries + 1 : 0;
      if (tries > 0 && tries < triesUnanswered) {
        yield* reconnected;
        phase = undefined;
        continue;
      }
      yield* arrived(attempt, endOf(answer));
      const held = now().signIns.find((one) => one.attempt === attempt);
      phase = held === undefined ? undefined : phaseOf(held);
    }
  });

const cancelAttempt = (attempt: string) => Effect.flatMap(Effect.result(ask({ form: "cancel", attempt })), (answer) => (Result.isSuccess(answer) ? arrived(attempt, endOf(answer)) : Effect.void));

const runningFor = ({ integration, account }: Target, { attempts }: Listed) =>
  attempts.find((one) => one.integration === integration && one.account === (account ?? undefined)) ?? attempts.find((one) => one.integration === integration && one.account === undefined);

const listedPhase = ({ attempt, state }: Listed["attempts"][number]): AccountConnectState => (state === "waiting" ? { state, attempt, finish: "close_window" } : { state, attempt });

const lost = (wanted: Target, error: CatalogError) =>
  Effect.gen(function* () {
    yield* reconnected;
    const listed = yield* Effect.result(readAccounts);
    const found = Result.isSuccess(listed) ? runningFor(wanted, listed.success) : undefined;
    yield* change((held) => (found === undefined ? refused(held, wanted, error) : answered(held, wanted, listedPhase(found))));
  });

const beginning = (wanted: Target, opener: string | null) =>
  SubscriptionRef.modify(store, (held) => {
    const next = begun(held, wanted, opener);
    return [starting(held, wanted) === null && starting(next, wanted) !== null, next] as const;
  });

export const start = (wanted: Target, opener: string | null) =>
  Effect.gen(function* () {
    if (!(yield* beginning(wanted, opener))) return;
    const { integration, account } = wanted;
    const answer = yield* Effect.result(askForWindow(account === null ? { integration } : { account }));
    if (Result.isFailure(answer)) return yield* unanswered(answer.failure) ? lost(wanted, answer.failure) : change((held) => refused(held, wanted, answer.failure));
    yield* change((held) => answered(held, wanted, answer.success));
    const held = now().signIns.find(({ attempt }) => attempt === answer.success.attempt);
    if (held?.cancelling === true) yield* cancelAttempt(answer.success.attempt);
  });

export const cancel = (wanted: Target) =>
  Effect.gen(function* () {
    yield* change((held) => cancelling(held, wanted));
    const held = signInOf(now(), wanted);
    if (held !== null && held.attempt !== null) yield* cancelAttempt(held.attempt);
  });

const presenting = Semaphore.makeUnsafe(1);

export const present = (attempt: string) => Effect.ignore(presenting.withPermitsIfAvailable(1)(askForWindow({ form: "present", attempt })));

export const coolDown = (wanted: Target) =>
  Effect.gen(function* () {
    const held = signInOf(now(), wanted);
    const until = held === null ? null : coolsUntil(held);
    if (until === null) return;
    yield* Effect.sleep(Math.max(0, until - (yield* Clock.currentTimeMillis)));
    yield* change((state) => cooled(state, wanted));
  });
