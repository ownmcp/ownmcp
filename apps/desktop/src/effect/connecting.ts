import { type AccountConnectState, ConnectAttemptId, ConnectPhase, type RunningConnect } from "@ownmcp/contracts/connect";
import { CatalogError } from "@ownmcp/contracts/errors";
import { AccountList, AccountState, IntegrationList } from "@ownmcp/contracts/grant";
import { DateTime, Schema } from "effect";
import { removable } from "./account-state.ts";

const Attempt = Schema.NullOr(ConnectAttemptId);

const Step = Schema.TaggedUnion({
  Starting: {},
  Opening: { busy: Schema.Boolean },
  Waiting: { closesItself: Schema.Boolean },
  Checking: {},
  Closed: { by: Schema.Literals(["window", "engine"]) },
  Failed: { error: CatalogError, again: Schema.Boolean },
  Other: { account: Schema.String },
});

type Step = typeof Step.Type;

const target = { integration: Schema.String, account: Schema.NullOr(Schema.String) };

export const Target = Schema.Struct(target);

export type Target = typeof Target.Type;

export const SignIn = Schema.Struct({ ...target, attempt: Attempt, step: Step, cancelling: Schema.Boolean, before: Schema.NullOr(AccountState) });

export type SignIn = typeof SignIn.Type;

const Screen = Schema.Struct({ of: Schema.Union([Schema.Literal("sites"), Schema.Struct({ ...target, asks: Schema.Boolean })]), opener: Schema.String });

const Accounts = AccountList.fields.accounts;

const Sites = IntegrationList.fields.integrations;

export const Known = Schema.Struct({
  accounts: Schema.NullOr(Accounts),
  asked: Schema.Number,
  sites: Schema.NullOr(Sites),
  unread: Schema.NullOr(Schema.Union([Schema.Literal("stopped"), CatalogError])),
  signIns: Schema.Array(SignIn),
  over: Schema.Array(Schema.String),
  screen: Schema.NullOr(Screen),
  left: Schema.Struct({ opener: Schema.String, account: Schema.NullOr(Schema.String) }),
});

export type Known = typeof Known.Type;

export type Listed = { readonly accounts: typeof Accounts.Type; readonly asked: number; readonly attempts: ReadonlyArray<RunningConnect>; readonly sites: typeof Sites.Type | null };

export type FollowEnd = { readonly _tag: "Answer"; readonly answer: AccountConnectState } | { readonly _tag: "Failure"; readonly error: CatalogError };

export const nothingKnown: Known = { accounts: null, asked: 0, sites: null, unread: null, signIns: [], over: [], screen: null, left: { opener: "", account: null } };

const same = (one: Target, other: Target) => one.integration === other.integration && one.account === other.account;

export const targetOf = ({ integration, account }: Target): Target => ({ integration, account });

export const isRunning = ({ step }: SignIn) => step._tag === "Starting" || step._tag === "Opening" || step._tag === "Waiting" || step._tag === "Checking";

export const phaseOf = ({ step }: SignIn): ConnectPhase | undefined => (step._tag === "Opening" ? "opening" : step._tag === "Waiting" ? "waiting" : step._tag === "Checking" ? "checking" : undefined);

export const signInOf = ({ signIns }: Known, wanted: Target) => signIns.find((held) => same(held, wanted)) ?? null;

export const signInFor = (known: Known, wanted: Target) => {
  const held = signInOf(known, wanted);
  return held?.step._tag === "Other" ? null : held;
};

export const holderOf = ({ accounts }: Known, integration: string) => accounts?.find((held) => held.integration === integration && removable(held.state)) ?? null;

export const connectable = ({ sites }: Known) => (sites ?? []).filter(({ auth }) => auth !== "anonymous");

export const canAdd = (known: Known) => known.accounts !== null && connectable(known).some(({ integration }) => holderOf(known, integration) === null);

export const shownSignIn = (known: Known) => (known.screen === null || known.screen.of === "sites" || known.screen.of.asks ? null : signInOf(known, known.screen.of));

const isShown = (known: Known, held: SignIn) => shownSignIn(known) === held;

const stateOf = ({ accounts }: Known, account: string | null) => (account === null ? null : (accounts?.find(({ selector }) => selector === account)?.state ?? null));

const usable = (state: AccountState | null) => state === "active" || state === "paused";

const helpless: ReadonlySet<CatalogError["_tag"]> = new Set(["AccountLimitReached", "StoreRefused", "CarrierUnavailable", "UnicodeUnavailable", "RecipeRemoved", "Cooldown"]);

const helps = (error: CatalogError) => {
  if (error._tag === "StoreLocked") return error.keyringLocked === true;
  if (error._tag === "InputInvalid") return error.reason === "dataDeleting";
  return !helpless.has(error._tag);
};

export const canTryAgain = ({ step }: SignIn) => (step._tag === "Failed" ? step.again : step._tag === "Closed");

export const coolsUntil = ({ step }: SignIn) => (step._tag === "Failed" && step.error._tag === "Cooldown" && !step.again ? DateTime.toEpochMillis(step.error.until) : null);

const closed = (known: Known, account: string | null): Known => (known.screen === null ? known : { ...known, screen: null, left: { opener: known.screen.opener, account } });

const without = (known: Known, held: SignIn): Known => ({ ...known, signIns: known.signIns.filter((other) => other !== held) });

const changed = (known: Known, held: SignIn, change: Partial<SignIn>): Known => ({ ...known, signIns: known.signIns.map((other) => (other === held ? { ...held, ...change } : other)) });

const isOutdated = (known: Known, held: SignIn) => !isRunning(held) && !isShown(known, held) && (held.account === null ? holderOf(known, held.integration) !== null : stateOf(known, held.account) !== held.before);

const settled = (known: Known): Known => ({ ...known, signIns: known.signIns.filter((held) => !isOutdated(known, held)) });

const over = (known: Known, { attempt }: SignIn): Known => (attempt === null || known.over.includes(attempt) ? known : { ...known, over: [...known.over, attempt] });

const gone = (known: Known, held: SignIn, account: string | null) => {
  const shown = isShown(known, held);
  const left = without(over(known, held), held);
  return shown ? closed(left, account) : left;
};

const ended = (known: Known, held: SignIn, step: Step) => settled(changed(over(known, held), held, { step, cancelling: false }));

const stepAt = (phase: ConnectPhase): Step => (phase === "opening" ? { _tag: "Opening", busy: false } : phase === "waiting" ? { _tag: "Waiting", closesItself: false } : { _tag: "Checking" });

const order: { readonly [S in Step["_tag"]]?: number } = { Starting: 0, Opening: 1, Waiting: 2, Checking: 3 };

const isEarlier = (step: Step, than: Step) => (order[step._tag] ?? 4) < (order[than._tag] ?? 4);

const pointed = (known: Known, from: Target, to: Target): Known =>
  known.screen === null || known.screen.of === "sites" || !same(known.screen.of, from) ? known : { ...known, screen: { ...known.screen, of: { ...targetOf(to), asks: known.screen.of.asks } } };

const adopted = (known: Known, { attempt, integration, account: repaired, state }: RunningConnect): Known => {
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
  const added: SignIn = { integration, account, attempt, step: stepAt(state), cancelling: false, before: stateOf(known, account) };
  return { ...known, signIns: [...known.signIns.filter((one) => !same(one, added)), added] };
};

export const read = (known: Known, { accounts, asked, attempts, sites }: Listed): Known => settled(attempts.reduce(adopted, { ...known, accounts, asked, sites: sites ?? known.sites, unread: null }));

export const unread = (known: Known, why: Known["unread"]): Known => ({ ...known, unread: why });

export const noted = (known: Known, account: string, state: AccountState): Known => ({ ...known, accounts: known.accounts?.map((held) => (held.selector === account ? { ...held, state } : held)) ?? null });

export const asked = (known: Known, wanted: Target, opener: string): Known => {
  const held = signInOf(known, wanted);
  const asks = held === null || (!isRunning(held) && coolsUntil(held) === null);
  return { ...known, screen: { of: { ...targetOf(wanted), asks }, opener } };
};

export const shown = (known: Known, wanted: Target, opener: string): Known => (signInOf(known, wanted) === null ? known : { ...known, screen: { of: { ...targetOf(wanted), asks: false }, opener } });

export const adding = (known: Known, opener: string): Known => {
  const sites = connectable(known);
  const [only] = sites;
  if (only === undefined) return known;
  return sites.length === 1 ? asked(known, { integration: only.integration, account: null }, opener) : { ...known, screen: { of: "sites", opener } };
};

export const begun = (known: Known, wanted: Target, opener: string | null): Known => {
  const screen = { of: { ...targetOf(wanted), asks: false }, opener: opener ?? known.screen?.opener ?? "" };
  const held = signInOf(known, wanted);
  if (held !== null && (isRunning(held) || coolsUntil(held) !== null)) return { ...known, screen };
  const started: SignIn = { ...targetOf(wanted), attempt: null, step: { _tag: "Starting" }, cancelling: false, before: stateOf(known, wanted.account) };
  return { ...known, screen, signIns: [...known.signIns.filter((one) => one !== held), started] };
};

export const starting = (known: Known, wanted: Target) => known.signIns.find((held) => held.step._tag === "Starting" && same(held, wanted)) ?? null;

const withoutResult = (known: Known, held: SignIn, error: CatalogError): Known => {
  const arrived = held.account === null ? holderOf(known, held.integration)?.selector : usable(stateOf(known, held.account)) && !usable(held.before) ? held.account : undefined;
  return arrived === undefined ? ended(known, held, { _tag: "Failed", error, again: helps(error) }) : gone(known, held, arrived);
};

export const followed = (known: Known, attempt: string, end: FollowEnd): Known => {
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
      return moved(known, held, { _tag: "Waiting", closesItself: answer.finish === "automatic" });
    case "checking":
      return moved(known, held, { _tag: "Checking" });
    case "connected":
      if (held.account !== null && held.account !== answer.account && isShown(known, held)) return ended(known, held, { _tag: "Other", account: answer.account });
      return gone(known, held, answer.account);
    case "cancelled":
      return answer.by === "caller" ? gone(known, held, held.account) : ended(known, held, { _tag: "Closed", by: answer.by });
  }
};

const moved = (known: Known, held: SignIn, step: Step) => (isEarlier(step, held.step) ? known : changed(known, held, { step }));

export const answered = (known: Known, wanted: Target, answer: AccountConnectState): Known => {
  const held = starting(known, wanted);
  if (held === null) return known;
  const joined = known.signIns.find((one) => one.attempt === answer.attempt);
  const taken = joined !== undefined && held.account === null ? pointed(without(known, held), held, joined) : changed(joined === undefined ? known : without(known, joined), held, { attempt: answer.attempt });
  return followed(taken, answer.attempt, { _tag: "Answer", answer });
};

export const refused = (known: Known, wanted: Target, error: CatalogError): Known => {
  const held = starting(known, wanted);
  if (held === null) return known;
  return error._tag === "OutcomeUnknown" ? withoutResult(known, held, error) : ended(known, held, { _tag: "Failed", error, again: helps(error) });
};

export const cancelling = (known: Known, wanted: Target): Known => {
  const held = starting(known, wanted);
  return held === null ? known : changed(known, held, { cancelling: true });
};

export const cooled = (known: Known, wanted: Target): Known => {
  const held = signInOf(known, wanted);
  return held === null || held.step._tag !== "Failed" ? known : changed(known, held, { step: { ...held.step, again: true } });
};

export const dismissed = (known: Known, wanted: Target): Known => {
  const held = signInOf(known, wanted);
  return held === null || isRunning(held) ? known : without(known, held);
};

export const hidden = (known: Known, leaves: boolean): Known => {
  const held = shownSignIn(known);
  const account = known.screen === null || known.screen.of === "sites" ? null : known.screen.of.account;
  const left = closed(known, held?.step._tag === "Other" ? held.step.account : account);
  if (held === null || isRunning(held)) return left;
  const stays = held.step._tag !== "Other" && (leaves || held.account === null || coolsUntil(held) !== null);
  return settled(stays ? left : without(left, held));
};
