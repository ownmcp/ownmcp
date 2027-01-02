import { type AccountConnectRequest, type AccountConnectState, ConnectAttemptId, type ConnectPhase, type RunningConnect, SignInStep, StepCutoff, StepId } from "@ownmcp.dev/contracts/connect";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { AccountList, AccountState, IntegrationList, RegistryShown } from "@ownmcp.dev/contracts/grant";
import { needsPerson } from "@ownmcp.dev/contracts/need";
import { DateTime, Schema } from "effect";
import { firstTurn, Turn } from "$lib/turn.ts";
import { removable } from "./account-state.ts";
import { asksInSteps, type Lack, lackOf, listState, onlySite, takesSeveral } from "./integration-state.ts";

const Attempt = Schema.NullOr(ConnectAttemptId);

const Step = Schema.TaggedUnion({
  Starting: {},
  NotStarted: {},
  Opening: { busy: Schema.Boolean },
  Waiting: { closesItself: Schema.Boolean, pause: Schema.NullOr(Schema.Struct({ until: Schema.Number, fromSite: Schema.Boolean, over: Schema.Boolean })) },
  Stepping: { step: Schema.toType(SignInStep), cutoff: Schema.toType(StepCutoff) },
  Checking: { step: Schema.optionalKey(Schema.toType(SignInStep)) },
  Lapsed: {},
  Closed: { by: Schema.Literals(["window", "engine", "site", "caller"]) },
  Expired: {},
  Refused: {},
  Failed: { error: CatalogError, again: Schema.Boolean },
  Other: { account: Schema.String },
});

type Step = typeof Step.Type;

const target = { integration: Schema.String, account: Schema.NullOr(Schema.String) };

export const Target = Schema.Struct(target);

export type Target = typeof Target.Type;

const Unsent = Schema.NullOr(Schema.Literals(["cancel", "present"]));

export const SignIn = Schema.Struct({ ...target, attempt: Attempt, step: Step, began: Schema.NullOr(Schema.Number), cancelling: Schema.Boolean, unsent: Unsent, dismissed: Schema.Boolean, before: Schema.NullOr(AccountState), beside: Schema.Array(Schema.String), coded: Schema.NullOr(Schema.String), used: Schema.Boolean, renewals: Schema.Number, chosenAt: Schema.NullOr(StepId), site: Schema.optionalKey(Schema.NullOr(Schema.String)) });

export type SignIn = typeof SignIn.Type;

const Screen = Schema.Struct({ of: Schema.Union([Schema.Literal("sites"), Schema.Struct({ ...target, asks: Schema.Boolean })]), opener: Schema.String });

const Accounts = AccountList.fields.accounts;

const Sites = IntegrationList.fields.integrations;

export const Known = Schema.Struct({
  accounts: Schema.NullOr(Accounts),
  asked: Turn,
  sites: Schema.NullOr(Sites),
  registry: Schema.NullOr(Schema.toType(RegistryShown)),
  version: Schema.NullOr(Schema.String),
  checking: Schema.Boolean,
  checked: Schema.NullOr(Schema.Struct({ at: Schema.Number, same: Schema.Boolean })),
  unread: Schema.NullOr(Schema.Union([Schema.Literal("stopped"), CatalogError])),
  signIns: Schema.Array(SignIn),
  over: Schema.Array(Schema.String),
  begins: Schema.Number,
  behind: Schema.Boolean,
  screen: Schema.NullOr(Screen),
  left: Schema.Struct({ opener: Schema.String, account: Schema.NullOr(Schema.String) }),
});

export type Known = typeof Known.Type;

export type Listed = { readonly accounts: typeof Accounts.Type; readonly asked: Turn; readonly attempts: ReadonlyArray<RunningConnect>; readonly sites: typeof Sites.Type | null };

export type FollowEnd = { readonly _tag: "Answer"; readonly answer: AccountConnectState } | { readonly _tag: "Failure"; readonly error: CatalogError };

export const nothingKnown: Known = { accounts: null, asked: firstTurn, sites: null, registry: null, version: null, checking: false, checked: null, unread: null, signIns: [], over: [], begins: 0, behind: false, screen: null, left: { opener: "", account: null } };

export type Started = Target & { readonly began: number };

const same = (one: Target, other: Target) => one.integration === other.integration && one.account === other.account;

export const targetOf = ({ integration, account }: Target): Target => ({ integration, account });

export const isRunning = ({ step }: SignIn) => step._tag === "Starting" || step._tag === "Opening" || step._tag === "Waiting" || step._tag === "Stepping" || step._tag === "Checking" || step._tag === "Lapsed";

export const phaseOf = ({ step }: SignIn): Exclude<ConnectPhase, "step"> | undefined => (step._tag === "Opening" ? "opening" : step._tag === "Waiting" || step._tag === "Stepping" ? "waiting" : step._tag === "Checking" ? "checking" : undefined);

type KnownState = Pick<Extract<AccountConnectRequest, { readonly form: "follow" }>, "state" | "step">;

export const knownState = (held: SignIn): KnownState => {
  const { step } = held;
  if (step._tag === "Stepping") return { state: "step", step: step.step.id };
  const state = phaseOf(held);
  return { ...(state === undefined ? {} : { state }), ...(step._tag === "Checking" && step.step !== undefined ? { step: step.step.id } : {}) };
};

export const signInOf = ({ signIns }: Known, wanted: Target) => signIns.find((held) => same(held, wanted)) ?? null;

export const signInFor = (known: Known, wanted: Target) => {
  const held = signInOf(known, wanted);
  return held === null || held.step._tag === "Other" || held.dismissed ? null : held;
};

export const holderOf = ({ accounts }: Known, integration: string) => accounts?.find((held) => held.integration === integration && removable(held.state)) ?? null;

const besideNew = (known: Known, integration: string) => (takesSeveral(known, integration) ? (known.accounts ?? []).filter((held) => held.integration === integration && removable(held.state)).map(({ selector }) => selector) : []);

export const newcomerOf = ({ accounts }: Known, { integration, beside }: SignIn) => accounts?.find((held) => held.integration === integration && removable(held.state) && !beside.includes(held.selector)) ?? null;

export const shownSignIn = (known: Known) => (known.screen === null || known.screen.of === "sites" || known.screen.of.asks ? null : signInOf(known, known.screen.of));

const isShown = (known: Known, held: SignIn) => shownSignIn(known) === held;

const stateOf = ({ accounts }: Known, account: string | null) => (account === null ? null : (accounts?.find(({ selector }) => selector === account)?.state ?? null));

const usable = (state: AccountState | null) => state === "active" || state === "paused";

const helpless: ReadonlySet<CatalogError["_tag"]> = new Set(["AccountLimitReached", "StoreMissing", "StoreRefused", "CarrierUnavailable", "UnicodeUnavailable", "RecipeRemoved", "Cooldown"]);

const helps = (error: CatalogError) => {
  if (error._tag === "StoreLocked") return error.keyringLocked === true;
  if (error._tag === "InputInvalid") return error.reason === "dataDeleting";
  if (error._tag === "IntegrationUnavailable") return error.reason !== "app_outdated";
  return !helpless.has(error._tag);
};

export const canTryAgain = ({ step }: SignIn) => (step._tag === "Failed" ? step.again : step._tag === "Closed" || step._tag === "Expired" || step._tag === "Refused" || step._tag === "NotStarted");

export const lacksIntegration = (error: CatalogError) => error._tag === "IntegrationUnavailable" || error._tag === "RecipeRemoved";

export const lackBehind = (known: Known, { integration, step }: SignIn): Lack | null => {
  if (step._tag !== "Failed" || !lacksIntegration(step.error)) return null;
  const { error } = step;
  if (error._tag === "IntegrationUnavailable" && error.reason === "app_outdated") return { _tag: "NeedsUpdate" };
  const lack = lackOf(known, integration);
  if (lack?._tag === "NeedsUpdate" || lack?._tag === "SwitchedOff") return lack;
  return { _tag: "Failed", failure: known.registry?.failure ?? (error._tag === "RecipeRemoved" ? null : "unanswered") };
};

export const shownLack = (known: Known): Lack | null => {
  if (known.screen === null || known.screen.of === "sites") return null;
  if (known.screen.of.asks) return lackOf(known, known.screen.of.integration);
  const held = shownSignIn(known);
  return held === null ? null : lackBehind(known, held);
};

export const accountLack = (known: Known, account: AccountList["accounts"][number]): Lack | null => (account.integrationInstalled || !removable(account.state) ? null : lackOf(known, account.integration));

export const offersWay = (known: Known) => {
  if (known.screen?.of === "sites") return known.registry?.failure !== undefined || listState(known) === "empty";
  const lack = shownLack(known);
  return lack !== null && lack._tag !== "Loading";
};

export const coolsUntil = ({ step }: SignIn) => (step._tag === "Failed" && step.error._tag === "Cooldown" && !step.again ? DateTime.toEpochMillis(step.error.until) : null);

export const pausesUntil = ({ step }: SignIn) => (step._tag === "Waiting" && step.pause !== null && !step.pause.over ? step.pause.until : null);

export const rested = (known: Known, until: number): Known => ({
  ...known,
  signIns: known.signIns.map((held) => {
    const { step } = held;
    return step._tag === "Waiting" && step.pause !== null && step.pause.until === until ? { ...held, step: { ...step, pause: { ...step.pause, over: true } } } : held;
  }),
});

const closed = (known: Known, account: string | null): Known => (known.screen === null ? known : { ...known, screen: null, checked: null, left: { opener: known.screen.opener, account } });

const without = (known: Known, held: SignIn, account = held.account): Known => {
  const left = { ...known, signIns: known.signIns.filter((other) => other !== held) };
  return isShown(known, held) ? closed(left, account) : left;
};

const changed = (known: Known, held: SignIn, change: Partial<SignIn>): Known => ({ ...known, signIns: known.signIns.map((other) => (other === held ? { ...held, ...change } : other)) });

const isOutdated = (known: Known, held: SignIn) => !isRunning(held) && !isShown(known, held) && (held.account === null ? newcomerOf(known, held) !== null : stateOf(known, held.account) !== held.before);

const settled = (known: Known): Known => ({
  ...known,
  signIns: known.signIns.flatMap((held) => {
    if (!isOutdated(known, held)) return [held];
    return coolsUntil(held) === null ? [] : [{ ...held, dismissed: true }];
  }),
});

const over = (known: Known, { attempt }: SignIn): Known => (attempt === null || known.over.includes(attempt) ? known : { ...known, over: [...known.over, attempt] });

const gone = (known: Known, held: SignIn, account: string | null) => without(over(known, held), held, account);

const ended = (known: Known, held: SignIn, step: Step) => settled(changed(over(known, held), held, { step, cancelling: false, unsent: null }));

const stepAt = (phase: ConnectPhase): Step => (phase === "opening" || phase === "step" ? { _tag: "Opening", busy: false } : phase === "waiting" ? { _tag: "Waiting", closesItself: false, pause: null } : { _tag: "Checking" });

const order: { readonly [S in Step["_tag"]]?: number } = { Starting: 0, Opening: 1, Waiting: 2, Checking: 3 };

const isEarlier = (step: Step, than: Step) => step._tag !== "Stepping" && than._tag !== "Stepping" && (order[step._tag] ?? 4) < (order[than._tag] ?? 4);

const pointed = (known: Known, from: Target, to: Target): Known =>
  known.screen === null || known.screen.of === "sites" || !same(known.screen.of, from) ? known : { ...known, screen: { ...known.screen, of: { ...targetOf(to), asks: known.screen.of.asks } } };

const adopted = (known: Known, { attempt, integration, account: repaired, state, showedCode }: RunningConnect): Known => {
  const account = repaired ?? null;
  if (known.over.includes(attempt)) return known;
  const held = known.signIns.find((one) => one.attempt === attempt);
  if (held !== undefined) {
    if (held.account !== null || account === null) return known;
    const alone = { ...known, signIns: known.signIns.filter((one) => one === held || !same(one, { integration, account })) };
    return pointed(changed(alone, held, { account, before: stateOf(known, account) }), held, { integration, account });
  }
  const starts = known.signIns.some((one) => one.step._tag === "Starting" && one.integration === integration && (one.account === account || one.account === null || account === null));
  if (starts) return known;
  const added: SignIn = { integration, account, attempt, step: stepAt(state), began: null, cancelling: false, unsent: null, dismissed: false, before: stateOf(known, account), beside: besideNew(known, integration), coded: showedCode ?? null, used: false, renewals: 0, chosenAt: null };
  return { ...known, signIns: [...known.signIns.filter((one) => !same(one, added)), added] };
};

const placed = (known: Known, attempts: Listed["attempts"]): Known => ({
  ...known,
  signIns: known.signIns.map((held) => {
    const listed = held.site === undefined ? attempts.find(({ attempt }) => attempt === held.attempt) : undefined;
    return listed === undefined ? held : { ...held, site: listed.site ?? null };
  }),
});

export const lacksPlace = (known: Known, attempt: string) => known.signIns.some((held) => held.attempt === attempt && held.site === undefined);

const arrivedAt = (known: Known, held: SignIn) => {
  if (held.account === null) return newcomerOf(known, held)?.selector;
  return usable(stateOf(known, held.account)) && !usable(held.before) ? held.account : undefined;
};

const isTaken = ({ accounts }: Known, { integration, account }: Target) => accounts?.some((held) => held.integration === integration && held.selector !== account && removable(held.state)) === true;

const askingAgain = (known: Known, held: SignIn): Known =>
  known.screen === null || known.screen.of === "sites" || !isShown(known, held) ? without(known, held) : without({ ...known, screen: { ...known.screen, of: { ...known.screen.of, asks: true } } }, held);

const caughtUp = (known: Known, held: SignIn): Known => {
  if (held.step._tag !== "Failed") return known;
  const { _tag } = held.step.error;
  if (_tag === "AccountLimitReached") return isTaken(known, held) ? known : askingAgain(known, held);
  const arrived = _tag === "ReceiptUnavailable" || _tag === "OutcomeUnknown" ? arrivedAt(known, held) : undefined;
  return arrived === undefined ? known : gone(known, held, arrived);
};

export const read = (known: Known, { accounts, asked, attempts, sites }: Listed): Known => {
  const listed = placed(attempts.reduce(adopted, { ...known, accounts, asked, sites: sites ?? known.sites, unread: null, behind: false }), attempts);
  return settled(listed.signIns.reduce(caughtUp, listed));
};

export const told = (known: Known, { version, registry }: { readonly version: string; readonly registry?: RegistryShown }): Known => ({
  ...known,
  version,
  registry: registry ?? null,
  checked: registry?.failure === known.registry?.failure ? known.checked : null,
});

export const checkBegun = (known: Known): Known => (known.checking ? known : { ...known, checking: true, checked: null });

type Tried = { readonly at: number; readonly before: RegistryShown["failure"] };

export const tried = (known: Known, { at, before }: Tried): Known => ({ ...known, checked: { at, same: known.registry?.failure === before } });

export const checkEnded = (known: Known, outcome: Tried): Known => {
  const ended = tried({ ...known, checking: false }, outcome);
  const held = shownSignIn(ended);
  return held === null || lackBehind(ended, held) === null ? ended : askingAgain(ended, held);
};

export const inNeed = ({ accounts, unread }: Known) =>
  accounts === null || unread !== null ? [] : accounts.flatMap((held) => (needsPerson(held.state) ? [{ ...held, state: held.state }] : []));

export const unread = (known: Known, why: Known["unread"]): Known => ({ ...known, unread: why });

export const noted = (known: Known, account: string, state: AccountState): Known => ({ ...known, accounts: known.accounts?.map((held) => (held.selector === account ? { ...held, state } : held)) ?? null });

export const asked = (known: Known, wanted: Target, opener: string): Known => {
  const held = signInOf(known, wanted);
  const asks = held === null || (!isRunning(held) && coolsUntil(held) === null);
  return { ...known, checked: null, screen: { of: { ...targetOf(wanted), asks }, opener } };
};

export const shown = (known: Known, wanted: Target, opener: string): Known => (signInOf(known, wanted) === null ? known : { ...known, screen: { of: { ...targetOf(wanted), asks: false }, opener } });

export const adding = (known: Known, opener: string): Known => {
  const only = onlyOffer(known);
  return only !== null ? asked(known, only, opener) : { ...known, checked: null, screen: { of: "sites", opener } };
};

export const begun = (known: Known, wanted: Target, opener: string | null): Known => {
  const screen = { of: { ...targetOf(wanted), asks: false }, opener: opener ?? known.screen?.opener ?? "" };
  const held = signInOf(known, wanted);
  if (held !== null && (isRunning(held) || coolsUntil(held) !== null)) return { ...known, screen };
  const began = known.begins + 1;
  const started: SignIn = { ...targetOf(wanted), attempt: null, step: { _tag: "Starting" }, began, cancelling: false, unsent: null, dismissed: false, before: stateOf(known, wanted.account), beside: besideNew(known, wanted.integration), coded: null, used: false, renewals: 0, chosenAt: null };
  return { ...known, begins: began, screen, signIns: [...known.signIns.filter((one) => one !== held), started] };
};

export const isStepped = (known: Known, held: SignIn) => isRunning(held) && (held.step._tag === "Stepping" || held.coded !== null || asksInSteps(known, held.integration));

export const opensAtOnce = (known: Known, { integration }: Target) => asksInSteps(known, integration) && lackOf(known, integration) === null;

export const onlyOffer = (known: Known): Target | null => {
  const only = onlySite(known);
  return only !== null && holderOf(known, only.integration) === null ? { integration: only.integration, account: null } : null;
};

const starting = (known: Known, wanted: Target) => known.signIns.find((held) => held.step._tag === "Starting" && same(held, wanted)) ?? null;

export const startedBetween = (before: Known, after: Known, wanted: Target): Started | null => {
  const began = starting(before, wanted) === null ? (starting(after, wanted)?.began ?? null) : null;
  return began === null ? null : { ...targetOf(wanted), began };
};

const startOf = (known: Known, started: Started) => {
  const held = starting(known, started);
  return held?.began === started.began ? held : null;
};

export const wantsCancel = (known: Known, started: Started) =>
  startOf(known, started)?.cancelling ?? !known.signIns.some(({ integration, began }) => integration === started.integration && began !== null && began > started.began);

const withoutResult = (known: Known, held: SignIn, error: CatalogError): Known => {
  const arrived = arrivedAt(known, held);
  return arrived === undefined ? ended(known, held, { _tag: "Failed", error, again: helps(error) }) : gone(known, held, arrived);
};

const connectedIn = (known: Known, account: string): Known => {
  if (usable(stateOf(known, account))) return known;
  return known.accounts?.length === 0 ? { ...known, accounts: null, behind: true } : { ...noted(known, account, "active"), behind: true };
};

const pauseOf = ({ cooldown }: Extract<AccountConnectState, { readonly state: "waiting" }>, before: Step) => {
  if (cooldown === undefined) return null;
  const until = DateTime.toEpochMillis(cooldown.until);
  return { until, fromSite: cooldown.untilOrigin === "provider", over: before._tag === "Waiting" && before.pause?.until === until && before.pause.over };
};

export const followed = (known: Known, attempt: string, end: FollowEnd, isSeen = true): Known => {
  const held = known.signIns.find((one) => one.attempt === attempt);
  if (held === undefined || !isRunning(held)) return known;
  if (end._tag === "Failure") {
    if (end.error._tag === "ReceiptUnavailable") return withoutResult(known, held, end.error);
    return ended(known, held, { _tag: "Failed", error: end.error, again: helps(end.error) });
  }
  const { answer } = end;
  switch (answer.state) {
    case "opening":
      return moved(known, held, { _tag: "Opening", busy: answer.wait === "running_action" });
    case "waiting":
      return moved(known, held, { _tag: "Waiting", closesItself: answer.finish === "automatic", pause: pauseOf(answer, held.step) });
    case "step":
      return moved(known, held, { _tag: "Stepping", step: answer.step, cutoff: answer.cutoff });
    case "checking":
      return moved(known, held, { _tag: "Checking", ...(answer.step === undefined ? {} : { step: answer.step }) });
    case "connected": {
      if (answer.account === undefined) return gone({ ...known, behind: true }, held, held.account);
      const listed = connectedIn(known, answer.account);
      if (held.account !== null && held.account !== answer.account && isShown(known, held)) return ended(listed, held, { _tag: "Other", account: answer.account });
      return gone(listed, held, answer.account);
    }
    case "cancelled":
      return answer.by === "caller" && !held.used ? gone(known, held, held.account) : ended(known, held, { _tag: "Closed", by: answer.by });
    case "expired":
      if (!isShown(known, held) || !showedCode(held) || held.chosenAt !== null || held.renewals >= mostRenewals) return ended(known, held, { _tag: "Expired" });
      return isSeen ? renewed(known, held) : changed(over(known, held), held, { attempt: null, step: { _tag: "Lapsed" }, unsent: null });
    case "refused":
      return ended(known, held, { _tag: "Refused" });
  }
};

const moved = (known: Known, held: SignIn, step: Step) => (isEarlier(step, held.step) ? known : changed(known, held, { step, unsent: step._tag === held.step._tag ? held.unsent : null, coded: codedAt(step) ?? held.coded, used: held.used || (takesCode(step) && !wasLeft(held, step)), renewals: tookStep(step) ? 0 : held.renewals }));

const tookStep = (step: Step) => step._tag === "Checking" && step.step !== undefined;

const takesCode = (step: Step) => step._tag === "Checking" && step.step?.kind === "display";

export const wasLeft = ({ chosenAt }: SignIn, step: Step) => step._tag === "Checking" && step.step !== undefined && step.step.id === chosenAt;

const codedAt = (step: Step) => (step._tag === "Stepping" && step.step.kind === "display" ? step.step.place.destination : null);

const showedCode = ({ step }: SignIn) => codedAt(step) !== null || takesCode(step);

const mostRenewals = 5;

const renewed = (known: Known, held: SignIn): Known => {
  const began = known.begins + 1;
  return changed(over({ ...known, begins: began }, held), held, { attempt: null, step: { _tag: "Starting" }, began, unsent: null, renewals: held.renewals + 1 });
};

export const seenAgain = (known: Known, wanted: Target): Known => {
  const held = signInOf(known, wanted);
  return held?.step._tag === "Lapsed" ? renewed(known, held) : known;
};

export const answered = (known: Known, started: Started, answer: AccountConnectState): Known => {
  const held = startOf(known, started);
  if (held === null) return known;
  const joined = known.signIns.find((one) => one.attempt === answer.attempt);
  const taken = joined !== undefined && held.account === null ? without(pointed(known, held, joined), held) : changed(joined === undefined ? known : without(pointed(known, joined, held), joined), held, { attempt: answer.attempt });
  return followed(taken, answer.attempt, { _tag: "Answer", answer });
};

export const refused = (known: Known, started: Started, error: CatalogError): Known => {
  const held = startOf(known, started);
  if (held === null) return known;
  if (held.cancelling) return gone(known, held, held.account);
  return error._tag === "OutcomeUnknown" || error._tag === "ReceiptUnavailable" ? withoutResult(known, held, error) : ended(known, held, { _tag: "Failed", error, again: helps(error) });
};

export const unstarted = (known: Known, started: Started): Known => {
  const held = startOf(known, started);
  if (held === null) return known;
  return held.cancelling ? gone(known, held, held.account) : ended(known, held, { _tag: "NotStarted" });
};

export const withdrawn = (known: Known, wanted: Target): Known => {
  const held = signInOf(known, wanted);
  return held === null || !isRunning(held) ? known : gone(known, held, held.account);
};

export const unsent = (known: Known, attempt: string, what: SignIn["unsent"]): Known => {
  const held = known.signIns.find((one) => one.attempt === attempt);
  return held === undefined || !isRunning(held) ? known : changed(known, held, { unsent: what });
};

export const chosen = (known: Known, attempt: string, step: StepId | null): Known => {
  const held = known.signIns.find((one) => one.attempt === attempt);
  return held === undefined || !isRunning(held) ? known : changed(known, held, { chosenAt: step });
};

export const cancelling = (known: Known, wanted: Target): Known => {
  const unseen = signInOf(known, wanted);
  if (unseen?.step._tag === "Lapsed") return gone(known, unseen, unseen.account);
  const held = starting(known, wanted);
  return held === null ? known : changed(known, held, { cancelling: true });
};

export const cooled = (known: Known, wanted: Target): Known => {
  const held = signInOf(known, wanted);
  if (held === null || held.step._tag !== "Failed") return known;
  return held.dismissed && !isShown(known, held) ? without(known, held) : changed(known, held, { step: { ...held.step, again: true }, dismissed: false });
};

export const dismissed = (known: Known, wanted: Target): Known => {
  const held = signInOf(known, wanted);
  if (held === null || isRunning(held)) return known;
  return coolsUntil(held) === null ? without(known, held) : changed(known, held, { dismissed: true });
};

export const hidden = (known: Known, leaves: boolean): Known => {
  const held = shownSignIn(known);
  const account = known.screen === null || known.screen.of === "sites" ? null : known.screen.of.account;
  const left = closed(known, held?.step._tag === "Other" ? held.step.account : account);
  if (held === null || isRunning(held)) return left;
  const stays = held.step._tag !== "Other" && (leaves || held.account === null || coolsUntil(held) !== null);
  return settled(stays ? left : without(left, held));
};
