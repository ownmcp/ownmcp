import { needsPerson } from "@ownmcp.dev/contracts/need";
import { CheckedStore } from "@ownmcp.dev/contracts/storage";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import type * as View from "effect/ui/View";
import { changeAccount } from "../access/contract.ts";
import { accountCopy, changing } from "../account-copy.ts";
import { LackBadge, nextSteps, removable, type ShownState, StateBadge, unmet } from "../account-state.ts";
import { known as knowns, note, now, readAccounts, readAgain } from "../accounts.ts";
import { failureText, places, resuming } from "../catalog.ts";
import { connectCopy, rowText, stepWord } from "../connect-copy.ts";
import { accountLack, canTryAgain, holderOf, isRunning, Known, type SignIn, signInFor, Target, targetOf } from "../connecting.ts";
import { FolderButton, keptText } from "../deletion-files.ts";
import { AccountMenu, badgeOf, entriesFor, hasMenu, Offer, type Seen, withActivity } from "../deletion.ts";
import { allDeletions, Deleted, deletedLast, Deletion, FolderNote, forgetDeleted, OpenFolder } from "../deletion-run.ts";
import { Halted, halted } from "../halts.ts";
import { followHalts } from "../halts-run.ts";
import { AtSignIcon } from "../icons.ts";
import { type Lack, onlySite, siteIn } from "../integration-state.ts";
import { DoneNotice } from "../locked.ts";
import { Logo } from "../logo.ts";
import { menuStep, RemovalContent, RemovalStep } from "../removal.ts";
import { AppRoute } from "../routes.ts";
import { AddAccount, AskSignIn, DismissSignIn, FocusAfterSignIn, namedIn, openers, ShowSignIn, StartSignIn } from "../sign-in.ts";
import { StoresNotice } from "../stores-notice.ts";
import { sharedStores } from "../stores-run.ts";
import { accountsOpen, areOpen, explainsList } from "../stores.ts";
import { Button } from "../ui/button.ts";
import { Dialog } from "../ui/dialog.ts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { PlusIcon, XIcon } from "../ui/icons.ts";
import { unreadText, waitingOrFailure } from "./lines.ts";
import { inTurn } from "./reads.ts";

const Focused = Schema.NullOr(Schema.Struct({ account: Schema.String, part: Schema.NullOr(Schema.String) }));

type Focused = typeof Focused.Type;

const Deletions = Schema.Record(Schema.String, Deletion);

const AccountsEvents = UiSchema.TaggedEnum({ Picked: { account: Schema.String, offer: Offer } });

const AccountsMessage = UiSchema.TaggedEnum({
  Changed: { known: Known, focused: Focused },
  ClickedResume: { account: Schema.String, label: Schema.String },
  Resumed: { account: Schema.String, known: Known },
  FailedResume: { account: Schema.String, failure: Schema.String },
  ClickedAdd: {},
  ClickedSignIn: { target: Target, opener: Schema.String },
  ClickedContinue: { target: Target, opener: Schema.String },
  ClickedTryAgain: { target: Target, opener: Schema.String },
  ClickedForget: { target: Target },
  ChangedMenu: { account: Schema.String, open: Schema.Boolean },
  PickedOffer: { account: Schema.String, offer: Offer },
  SawDeletions: { deletions: Deletions },
  Dismissed: {},
  ClickedRemove: { account: Schema.String, label: Schema.String },
  Removed: { account: Schema.String, failure: Schema.NullOr(Schema.String), known: Known },
  FocusedRow: {},
  SawStores: { stores: Schema.NullOr(Schema.Array(CheckedStore)) },
  SawHalts: { halted: Halted },
  SawDeleted: { deleted: Schema.NullOr(Deleted) },
  ClosedDeleted: {},
  ClickedOpenFolder: { account: Schema.String },
  OpenedFolder: { account: Schema.String, result: OpenFolder.success },
});

const Model = Schema.Struct({
  known: Schema.NullOr(Known),
  refusal: Schema.NullOr(Schema.Struct({ account: Schema.String, change: Schema.Literals(["resume", "disconnect"]), text: Schema.String })),
  pending: Schema.Array(Schema.String),
  asked: Schema.NullOr(Schema.String),
  step: RemovalStep,
  removing: Schema.Array(Schema.String),
  stores: Schema.NullOr(Schema.Array(CheckedStore)),
  halted: Halted,
  deleted: Schema.NullOr(Deleted),
  deletions: Deletions,
  folder: FolderNote,
});

type Model = typeof Model.Type;

const focusedPart = (): Focused => {
  const focused = document.activeElement;
  const account = focused?.closest("[data-account]")?.getAttribute("data-account") ?? null;
  return account === null ? null : { account, part: focused?.closest("[data-part]")?.getAttribute("data-part") ?? null };
};

class ResumeAccount extends Command.Service<ResumeAccount>()("ownmcp/ResumeAccount", {
  args: { account: Schema.String, label: Schema.String },
  success: AccountsMessage,
}) {
  static readonly layer = this.toLayer(({ account, label }) =>
    Effect.gen(function* () {
      const done = yield* inTurn(changeAccount("resume", account), resuming(label));
      if ("failure" in done) return AccountsMessage.FailedResume({ account, failure: done.failure });
      yield* note(account, done.answer.state);
      return AccountsMessage.Resumed({ account, known: now() });
    }),
  );
}

class RemoveAccount extends Command.Service<RemoveAccount>()("ownmcp/RemoveAccount", {
  args: { account: Schema.String, label: Schema.String },
  success: AccountsMessage,
}) {
  static readonly layer = this.toLayer(({ account, label }) =>
    Effect.gen(function* () {
      const done = yield* Effect.result(changeAccount("disconnect", account));
      if (Result.isSuccess(done)) yield* note(account, done.success.state);
      yield* Effect.ignore(readAccounts);
      return AccountsMessage.Removed({ account, failure: Result.isSuccess(done) ? null : failureText(done.failure, changing.disconnect(label)), known: now() });
    }),
  );
}

class CloseDeleted extends Command.Service<CloseDeleted>()("ownmcp/CloseDeleted", { args: {}, success: Schema.Boolean }) {
  static readonly layer = this.toLayer(() => Effect.as(Effect.andThen(Effect.sync(() => document.querySelector("h1")?.focus()), forgetDeleted), true));
}

const FocusDeleted = Mount.make("ownmcp/FocusDeleted", {}, (notice: HTMLElement) =>
  Effect.sync(() => {
    const held = document.activeElement;
    if (held === null || held === document.body || held.matches("h1")) notice.focus();
    return Component.noop;
  }),
);

const withoutDeleted = (known: Known | null, deleted: Model["deleted"]) => (known === null || known.accounts === null || deleted === null ? known : { ...known, accounts: known.accounts.filter(({ selector }) => selector !== deleted.account) });

const Row = Html.ref("Accounts.row", "a");

const IgnoreSecondClick = Mount.make("ownmcp/IgnoreSecondClick", {}, (link: HTMLElement) =>
  Effect.sync(() => {
    link.addEventListener("click", (event) => {
      if (event.detail > 1) event.preventDefault();
    });
    return Component.noop;
  }),
);

const empty = <Msg>(h: Html.H<Msg>, known: Known, waits: boolean, onAdd: NoInfer<Msg>) => {
  const only = onlySite(known);
  return Empty(h, { class: "max-md:px-0" }).children(
    EmptyHeader(h).children(
      EmptyMedia(h, { variant: "icon" }).children(only === null ? Icon(h, AtSignIcon) : Logo(h, only.logo, { class: "size-6" })),
      EmptyTitle(h).children(connectCopy.firstTitle),
      EmptyDescription(h).children(only === null ? connectCopy.firstTextAnySite : connectCopy.firstText(only.label)),
    ),
    Button(h, { size: "sm", props: { disabled: waits, focusableWhenDisabled: true }, onPress: onAdd }).children(Icon(h, PlusIcon), connectCopy.add),
  );
};

type Account = NonNullable<Known["accounts"]>[number];

type Line = { readonly target: Target; readonly account: Account | null; readonly signIn: SignIn | null; readonly lack: Lack | null };

const lines = (known: Known): ReadonlyArray<Line> => {
  const shown: Array<Line> = (known.accounts ?? []).map((account) => {
    const target = { integration: account.integration, account: account.selector };
    return { target, account, signIn: signInFor(known, target), lack: accountLack(known, account) };
  });
  for (const signIn of known.signIns) {
    const isListed = isRunning(signIn) && holderOf(known, signIn.integration) !== null;
    if (signIn.account !== null || signIn.dismissed || isListed) continue;
    const before = shown.findLastIndex(({ target }) => target.integration <= signIn.integration) + 1;
    shown.splice(before, 0, { target: targetOf(signIn), account: null, signIn, lack: null });
  }
  return shown;
};

const rowName = ({ integration, account }: Target) => account ?? `new ${integration}`;

const needsSignIn = ({ account, lack }: Line) => account !== null && lack === null && needsPerson(account.state);

const stateOf = ({ account, signIn }: Line, removing: ReadonlyArray<string>): ShownState => {
  if (account !== null && removing.includes(account.selector)) return "removing";
  if (signIn !== null && isRunning(signIn)) return "signingIn";
  return account?.state ?? "notConnected";
};

const deletingBadge = (seen: Seen & { readonly state: ShownState }) => badgeOf(seen, seen.deletion !== null && "held" in seen.deletion ? seen.deletion.held : null) ?? seen.state;

const stepOf = ({ target, account, signIn, lack }: Line, site: string) => {
  const aim = { target, opener: openers.step(target.account, target.integration) };
  if (signIn !== null && isRunning(signIn)) return { word: connectCopy.continue, onPress: AccountsMessage.ClickedContinue(aim) };
  if (signIn !== null) return canTryAgain(signIn) ? { word: connectCopy.tryAgain, onPress: AccountsMessage.ClickedTryAgain(aim) } : null;
  const next = account === null ? null : nextSteps[account.state];
  if (account === null || next === null || lack !== null) return null;
  return { word: stepWord(next, site), onPress: next === "resume" ? AccountsMessage.ClickedResume({ account: account.selector, label: account.label }) : AccountsMessage.ClickedSignIn(aim) };
};

const hasStep = (known: Known, account: Account) => {
  const target = { integration: account.integration, account: account.selector };
  return stepOf({ target, account, signIn: signInFor(known, target), lack: accountLack(known, account) }, "") !== null;
};

const standing = (refusal: Model["refusal"], known: Known) => (known.accounts?.some(({ selector, state }) => refusal !== null && selector === refusal.account && unmet(refusal.change, state)) === true ? refusal : null);

export const AccountsNoDeps = Html.component({
  name: "Accounts",
  props: Schema.Struct({ waiting: Schema.NullOr(Schema.String) }),
  model: Model,
  message: AccountsMessage,
  events: AccountsEvents,
}).make({
  init: () => ({ known: null, refusal: null, pending: [], asked: null, step: "closed" as const, removing: [], stores: null, halted: {}, deleted: null, deletions: {}, folder: null }),
  update: ($, message) => {
    const { refusal, pending, asked, step, removing } = $.model;
    const listed = (known: Known, focused: Focused, change: Partial<Model>) => {
      const accounts = known.accounts ?? [];
      const evolved = $.evolve({
        ...change,
        known,
        refusal: known.accounts === null ? refusal : standing(change.refusal ?? refusal, known),
        step: accounts.some(({ selector, state }) => selector === asked && (step === "menu" ? hasMenu(state) : removable(state))) ? step : "closed",
      });
      const left = focused !== null && !lines(known).some(({ target }) => rowName(target) === focused.account);
      const next = accounts.find((held) => left && removable(held.state) && rowName({ integration: held.integration, account: null }) === focused?.account);
      const row = next ?? accounts.find((held) => held.selector === focused?.account && ((focused.part === "step" && !hasStep(known, held)) || (focused.part === "more" && !hasMenu(held.state)) || (focused.part === "about" && signInFor(known, { integration: held.integration, account: held.selector }) === null)));
      if (row !== undefined) return evolved.run(HtmlCommand.focus(Row.at(row.selector), () => AccountsMessage.FocusedRow()));
      return left ? evolved.run(FocusAfterSignIn.make({ opener: openers.add, account: null }).pipe(Command.asNoop)) : evolved;
    };
    return AccountsMessage.match(message, {
      Changed: ({ known, focused }) => listed(known, focused, {}),
      ClickedResume: ({ account, label }) => (pending.includes(account) ? $ : $.evolve({ pending: [...pending, account], refusal: null }).run(ResumeAccount.make({ account, label }))),
      Resumed: ({ account, known }) => listed(known, null, { pending: pending.filter((selector) => selector !== account) }),
      FailedResume: ({ account, failure }) => $.evolve({ refusal: { account, change: "resume", text: failure }, pending: pending.filter((selector) => selector !== account) }),
      ClickedAdd: () => $.evolve({}).run(AddAccount.make({ opener: openers.page }).pipe(Command.asNoop)),
      ClickedSignIn: (aim) => $.evolve({ step: "closed" }).run(AskSignIn.make(aim).pipe(Command.asNoop)),
      ClickedContinue: (aim) => $.evolve({}).run(ShowSignIn.make(aim).pipe(Command.asNoop)),
      ClickedTryAgain: (aim) => $.evolve({}).run(StartSignIn.make(aim).pipe(Command.asNoop)),
      ClickedForget: ({ target }) => $.evolve({}).run(DismissSignIn.make({ target }).pipe(Command.asNoop)),
      ChangedMenu: ({ account, open }) => (open || account === asked ? $.evolve({ asked: account, step: menuStep(step, open) }) : $),
      PickedOffer: ({ account, offer }) => (offer === "remove" ? $.evolve({ step: "dialog" }) : $.evolve({ step: "closed" }).emit(AccountsEvents.Picked({ account, offer }))),
      SawDeletions: ({ deletions }) => $.evolve({ deletions }),
      Dismissed: () => $.evolve({ step: "closed" }),
      ClickedRemove: ({ account, label }) =>
        step !== "dialog" || removing.includes(account) ? $ : $.evolve({ step: "closed", removing: [...removing, account], refusal: null }).run(RemoveAccount.make({ account, label })),
      Removed: ({ account, failure, known }) =>
        listed(known, null, {
          refusal: failure === null ? refusal : { account, change: "disconnect", text: failure },
          removing: removing.filter((selector) => selector !== account),
        }),
      FocusedRow: () => $,
      SawHalts: ({ halted }) => $.evolve({ halted }),
      SawStores: ({ stores }) => $.evolve({ stores }),
      SawDeleted: ({ deleted }) => $.evolve({ deleted, folder: null }),
      ClosedDeleted: () => $.evolve({}).run(CloseDeleted.make().pipe(Command.asNoop)),
      ClickedOpenFolder: ({ account }) => ($.model.folder === "opening" ? $ : $.evolve({ folder: "opening" }).run(OpenFolder.make({ account }).pipe(Command.map((result) => AccountsMessage.OpenedFolder({ account, result }))))),
      OpenedFolder: ({ account, result }) => ($.model.deleted?.account === account ? $.evolve({ folder: result }) : $),
    });
  },
  subscriptions: () => [
    Subscription.make("follow halts", followHalts),
    Subscription.make("halts", Stream.map(halted, (halted) => AccountsMessage.SawHalts({ halted }))),
    Subscription.make("stores", Stream.map(sharedStores, ({ stores }) => AccountsMessage.SawStores({ stores }))),
    Subscription.make("known", Stream.map(knowns, (known) => AccountsMessage.Changed({ known, focused: focusedPart() }))),
    Subscription.make("deletions", Stream.map(allDeletions, (all) => AccountsMessage.SawDeletions({ deletions: Object.fromEntries(all) }))),
    Subscription.make("deleted", Stream.ensuring(Stream.map(deletedLast, (deleted) => AccountsMessage.SawDeleted({ deleted })), forgetDeleted)),
    Subscription.make("again", Stream.drain(Stream.mapEffect(deletedLast, () => readAgain))),
  ],
  view: (h, { known: read, refusal, pending, asked, step, removing, stores, halted, deleted, deletions, folder }) => {
    const { waiting } = h.props;
    const known = withoutDeleted(read, deleted);
    const accounts = known?.accounts ?? null;
    const chosen = accounts?.find(({ selector }) => selector === asked);
    const shown = known === null ? [] : lines(known);
    const urgent = shown.find(needsSignIn);
    const siteOf = (integration: string) => (known === null ? null : siteIn(known, integration));
    const unread = known === null || known.unread === null ? null : unreadText(known.unread, places.accounts);
    const page = Dialog(h, {
      key: "remove",
      open: step === "dialog",
      onClose: AccountsMessage.Dismissed(),
      view: (dialog) => {
        const row = (known: Known, line: Line) => {
          const { target, account, signIn, lack } = line;
          const site = siteOf(target.integration);
          const named = namedIn(known, target);
          const state = stateOf(line, removing);
          const offers = account === null || state === "removing" ? [] : withActivity(entriesFor(account.state).filter((entry) => entry === "remove" || areOpen(stores, "accounts")));
          const kept = offers.length > 0;
          const next = state === "removing" ? null : stepOf(line, named.site);
          const about = signIn === null || state === "removing" ? null : rowText(signIn, named);
          const label = account?.label ?? connectCopy.newAccount;
          const title = site?.label ?? account?.label ?? target.integration;
          const name = [
            h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(site === null ? null : Logo(h, site.logo, { class: "size-5" })),
            h.div.class("flex min-w-0 grow flex-col gap-1 @xl:flex-row @xl:items-center @xl:gap-3").children(
              h.div.class("flex min-w-0 grow flex-col").children(
                h.p.class("truncate text-sm leading-5 font-medium").children(title),
                title === label ? null : h.p.class("text-muted-foreground truncate text-sm leading-5").children(label),
              ),
              h.span.class("text-muted-foreground hidden w-28 shrink-0 text-sm leading-5 @2xl:block").children("This device"),
              h.div.class("flex shrink-0 @xl:w-32").children(lack === null || state === "removing" || state === "signingIn" ? StateBadge(h, account === null || state !== "deleting" ? state : deletingBadge({ account, state, deletion: deletions[account.selector] ?? null }), { available: accountsOpen(stores), halt: account === null ? null : halted[account.selector] }) : LackBadge(h, lack)),
            ),
          ];
          const nameClass = "flex min-w-0 grow items-center gap-3";
          const linked = (selector: string) => {
            const link = h.a.ref(Row.at(selector));
            return (selector === asked && !kept ? dialog.finalFocus(link) : link)
              .onMount(IgnoreSecondClick())
              .attr("href", AppRoute.Account.href({ params: { selector } }))
              .class(`${nameClass} outline-none after:absolute after:inset-0 focus-visible:after:ring-3 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset`)
              .children(...name);
          };
          const more = (held: Account): View.Content<typeof AccountsMessage.Type> | null =>
            kept
              ? AccountMenu(h, {
                  key: held.selector,
                  label: accountCopy.moreFor(held.label),
                  offers,
                  step: held.selector === asked ? step : "closed",
                  onOpenChange: (open) => AccountsMessage.ChangedMenu({ account: held.selector, open }),
                  onSignIn: held.state === "active" && lack === null && signIn === null && waiting === null && accountsOpen(stores) ? AccountsMessage.ClickedSignIn({ target, opener: openers.more(held.selector) }) : null,
                  onPick: (offer) => AccountsMessage.PickedOffer({ account: held.selector, offer }),
                })
              : null;
          const over = signIn !== null && !isRunning(signIn);
          const cross = (size: "icon-sm" | "icon-xs", label: string) =>
            Button(h, { variant: "ghost", size, onPress: AccountsMessage.ClickedForget({ target }) }).attr("aria-label", label).children(Icon(h, XIcon));
          return h.li.key(rowName(target)).attr("data-account", rowName(target)).class("relative flex flex-col gap-1 px-4 py-2.5").children(
            h.div.class("flex min-h-11 items-center gap-3").children(
              account === null ? h.div.class(nameClass).children(...name) : linked(account.selector),
              h.div.class("flex shrink-0 flex-col-reverse items-end gap-1 self-start @xl:flex-row @xl:items-center @xl:gap-3 @xl:self-auto").children(
                h.div.attrs({ "data-part": "step", "data-sign-in": rowName(target) }).class("flex justify-end @xl:min-w-30").children(
                  next === null
                    ? null
                    : h.span.class("relative").children(
                        Button(h, {
                          variant: line === urgent ? "default" : "outline",
                          size: "sm",
                          props: { disabled: (target.account !== null && pending.includes(target.account)) || waiting !== null, focusableWhenDisabled: true },
                          onPress: next.onPress,
                        })
                          .attr("aria-label", `${next.word} ${account?.label ?? named.site}`)
                          .children(next.word),
                      ),
                ),
                h.div.attr("data-part", "more").class("relative @xl:w-8").children(account !== null ? more(account) : over ? cross("icon-sm", connectCopy.forget) : null),
              ),
            ),
            about === null
              ? null
              : h.div.attr("data-part", "about").class("flex items-start gap-3 pl-13").children(
                  h.p.attr("data-slot", "sign-in-about").class("text-muted-foreground grow pb-0.5 text-xs leading-4 text-pretty").children(about),
                  account === null || !over ? null : h.div.class("relative -my-1 flex w-8 shrink-0 justify-center").children(cross("icon-xs", `${connectCopy.dismiss} ${account.label}`)),
                ),
          );
        };
        return h.div.class("contents").children(
          known === null || accounts === null
            ? null
            : shown.length === 0
              ? empty(h, known, waiting !== null, AccountsMessage.ClickedAdd())
              : h.ul.attr("role", "list").class("bg-background @container divide-y overflow-hidden rounded-[10px] border").children(shown.map((line) => row(known, line))),
          waitingOrFailure(h, { loaded: accounts !== null, waiting, failure: (explainsList(stores) ? null : unread) ?? refusal?.text ?? null }),
          chosen === undefined
            ? null
            : RemovalContent(h, dialog, {
                label: chosen.label,
                site: siteOf(chosen.integration),
                waits: waiting !== null,
                onRemove: AccountsMessage.ClickedRemove({ account: chosen.selector, label: chosen.label }),
              }),
        );
      },
    });
    const which = deleted === null ? "" : deleted.site === null ? deleted.label : accountCopy.removeWhich(deleted.label, deleted.site);
    const kept = deleted?.kept === true ? keptText(folder) : null;
    const told = kept === null ? which : `${which}. ${kept.note ?? kept.text}`;
    const text = kept === null ? which : h.span.children(`${which}. `, kept.text, h.span.attr("role", "status").children(kept.note));
    const done =
      deleted === null
        ? null
        : h.div.key(`deleted ${deleted.account}`).onMount(FocusDeleted()).attrs({ role: "group", "aria-label": `${accountCopy.deleted}. ${told}`, tabindex: "-1" }).class("outline-none").children(
            DoneNotice(h, { title: accountCopy.deleted, text })(
              kept === null ? null : FolderButton(h, folder, AccountsMessage.ClickedOpenFolder({ account: deleted.account })),
              Button(h, { variant: "ghost", size: "icon-sm", onPress: AccountsMessage.ClosedDeleted() }).attr("aria-label", accountCopy.close).children(Icon(h, XIcon)),
            ),
          );
    const connected = (accounts ?? []).filter(({ state }) => removable(state)).map(({ selector }) => selector);
    const sites = (known?.sites ?? []).filter(({ integration }) => accounts?.some((held) => held.integration === integration) === true).map(({ label }) => label);
    return h.div.class("contents").children(StoresNotice(h, { key: "stores", props: { waits: waiting !== null, accounts: connected, sites, onAccount: false } }), done, page);
  },
});

export const Accounts = AccountsNoDeps.pipe(Component.provide([CloseDeleted.layer, OpenFolder.layer, ResumeAccount.layer, RemoveAccount.layer]));
