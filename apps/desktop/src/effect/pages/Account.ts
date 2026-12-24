import { AccountList, AccountState } from "@ownmcp/contracts/grant";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { engine } from "$lib/shell.ts";
import { Site } from "../access/contract.ts";
import { accountCopy, changing } from "../account-copy.ts";
import { inUse, nextSteps, removable, StateBadge, unmet } from "../account-state.ts";
import { known as knowns, note, now, readAccounts, readAgain } from "../accounts.ts";
import { failureText, places } from "../catalog.ts";
import { connectCopy, endTitle, rowText, stepWord } from "../connect-copy.ts";
import { canTryAgain, isRunning, Known, signInFor, Target } from "../connecting.ts";
import { CopyButton, CopyText } from "../copy.ts";
import { Hint } from "../hint.ts";
import { AtSignIcon } from "../icons.ts";
import { Limits } from "../limits.ts";
import { Logo } from "../logo.ts";
import { panel, row, status, texts } from "../panel.ts";
import { RemovalContent } from "../removal.ts";
import { AppRoute } from "../routes.ts";
import { AskSignIn, DismissSignIn, namedIn, openers, ShowSignIn, StartSignIn } from "../sign-in.ts";
import { Times } from "../times.ts";
import { Button, buttonVariants } from "../ui/button.ts";
import { Dialog, type DialogParts } from "../ui/dialog.ts";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { XIcon } from "../ui/icons.ts";
import { Switch } from "../ui/switch.ts";
import { cn } from "../ui/utils.ts";
import { unreadText, waitingOrFailure } from "./lines.ts";

const Found = Schema.Struct({ account: Schema.NullOr(AccountList.fields.accounts.value), site: Schema.NullOr(Site) });

type Found = typeof Found.Type;

const Part = Schema.NullOr(Schema.String);

const Change = Schema.Literals(["resume", "pause", "disconnect"]);

const AccountMessage = UiSchema.TaggedEnum({
  Read: { found: Found, known: Known, focused: Part },
  Failed: { failure: Schema.NullOr(Schema.String), known: Known },
  Toggled: { on: Schema.Boolean },
  ClickedRemove: {},
  Dismissed: {},
  Waited: {},
  Changed: { change: Change, state: Schema.NullOr(AccountState), failure: Schema.NullOr(Schema.String), found: Schema.NullOr(Found), focused: Part },
  ClickedSignIn: { target: Target },
  ClickedContinue: { target: Target },
  ClickedTryAgain: { target: Target },
  ClickedDismiss: { target: Target },
  ClickedCopy: {},
  Copied: { done: Schema.Boolean },
  Focused: {},
});

const AccountEvents = UiSchema.TaggedEnum({
  Named: { label: Schema.NullOr(Schema.String), removable: Schema.Boolean, renews: Schema.NullOr(Target) },
  Dismissed: {},
});

const Model = Schema.Struct({
  found: Schema.NullOr(Found),
  known: Schema.NullOr(Known),
  unread: Schema.NullOr(Schema.String),
  refusal: Schema.NullOr(Schema.Struct({ change: Change, text: Schema.String })),
  pending: Schema.NullOr(Change),
  late: Schema.Boolean,
  copied: Schema.NullOr(Schema.Boolean),
});

type Model = typeof Model.Type;

const foundIn = ({ accounts, sites }: Known, selector: string): Found | null => {
  if (accounts === null) return null;
  const account = accounts.find((held) => held.selector === selector) ?? null;
  const site = sites?.find(({ integration }) => integration === account?.integration);
  return { account, site: site === undefined ? null : { label: site.label, logo: site.logo } };
};

const messageOf = (known: Known, selector: string) => {
  if (known.unread !== null) return AccountMessage.Failed({ failure: unreadText(known.unread, places.account), known });
  const found = foundIn(known, selector);
  return found === null ? AccountMessage.Failed({ failure: null, known }) : AccountMessage.Read({ found, known, focused: focusedPart() });
};

const leaving: ReadonlySet<string | null> = new Set(["use", "more", "limits", "times", "hint"]);

const focusedPart = () => document.activeElement?.closest("[data-part]")?.getAttribute("data-part") ?? null;

class ChangeAccount extends Command.Service<ChangeAccount>()("ownmcp/ChangeAccount", {
  args: { account: Schema.String, label: Schema.String, change: Change },
  success: AccountMessage,
}) {
  static readonly layer = this.toLayer(({ account, label, change }) =>
    Effect.gen(function* () {
      const done = yield* Effect.result(Effect.scoped(Effect.flatMap(engine, (client) => client[`account ${change}`]({ account }))));
      if (Result.isSuccess(done)) yield* note(account, done.success.state);
      yield* Effect.ignore(readAccounts);
      return AccountMessage.Changed({
        change,
        state: Result.isSuccess(done) ? done.success.state : null,
        failure: Result.isSuccess(done) ? null : failureText(done.failure, changing[change](label)),
        found: foundIn(now(), account),
        focused: focusedPart(),
      });
    }),
  );
}

const Use = Html.ref("Account.use", "div");

const Back = Html.ref("Account.back", "a");

const nameOf = ({ account, site }: Found) => (account === null ? null : (site?.label ?? account.label));

const standing = (refusal: Model["refusal"], { account }: Found) => (refusal !== null && account !== null && unmet(refusal.change, account.state) ? refusal : null);

const targetOf = ({ selector, integration }: NonNullable<Found["account"]>): Target => ({ integration, account: selector });

const named = (found: Found | null, pending: Model["pending"], known: Known | null) => {
  const account = found?.account ?? null;
  const settled = pending !== "disconnect" && account !== null;
  const renews = settled && account.state === "active" && known !== null && signInFor(known, targetOf(account)) === null ? targetOf(account) : null;
  return AccountEvents.Named({ label: found === null ? null : nameOf(found), removable: settled && removable(account.state), renews });
};

const signInRow = (h: Html.H<typeof AccountMessage.Type>, known: Known, account: NonNullable<Found["account"]>, waits: boolean) => {
  const target = targetOf(account);
  const signIn = signInFor(known, target);
  const next = nextSteps[account.state];
  if (signIn === null && (next === null || next === "resume")) return null;
  const named = namedIn(known, target);
  const { site } = named;
  const words = () => {
    if (signIn !== null) return { title: isRunning(signIn) ? connectCopy.runningTitle(site) : endTitle(signIn, site), text: rowText(signIn, named) };
    if (next === "signIn") return { title: connectCopy.signedOutTitle(site), text: connectCopy.signedOutText(site) };
    return next === "open" ? { title: connectCopy.checkTitle(site), text: connectCopy.checkText(site) } : { title: accountCopy.unusable, text: null };
  };
  const step = () => {
    if (signIn === null) return next === null ? null : { word: stepWord(next, site), onPress: AccountMessage.ClickedSignIn({ target }) };
    if (isRunning(signIn)) return { word: connectCopy.continue, onPress: AccountMessage.ClickedContinue({ target }) };
    return canTryAgain(signIn) ? { word: connectCopy.tryAgain, onPress: AccountMessage.ClickedTryAgain({ target }) } : null;
  };
  const { title, text } = words();
  const button = step();
  return row(h).key("sign-in").attr("data-sign-in", account.selector).children(
    texts(h).children(h.p.class("text-sm leading-5 font-medium").children(title), text === null ? null : h.p.class("text-muted-foreground text-xs leading-4 text-pretty").children(text)),
    button === null ? null : Button(h, { variant: next === "connect" ? "outline" : "default", size: "sm", props: { disabled: waits, focusableWhenDisabled: true }, onPress: button.onPress }).children(button.word),
    signIn === null || isRunning(signIn) ? null : Button(h, { variant: "ghost", size: "icon-sm", onPress: AccountMessage.ClickedDismiss({ target }) }).attr("aria-label", connectCopy.dismiss).children(Icon(h, XIcon)),
  );
};

const gone = <Msg>(h: Html.H<Msg>, dialog: DialogParts) =>
  Empty(h, { class: "max-md:px-0" }).children(
    EmptyHeader(h).children(EmptyMedia(h, { variant: "icon" }).children(Icon(h, AtSignIcon)), EmptyTitle(h).children(accountCopy.gone)),
    dialog.finalFocus(h.a.ref(Back)).class(cn(buttonVariants({ variant: "outline", size: "sm" }))).attr("href", AppRoute.Accounts.href()).children(accountCopy.back),
  );

export const AccountNoDeps = Html.component({
  name: "Account",
  props: Schema.Struct({ selector: Schema.String, waiting: Schema.NullOr(Schema.String), asking: Schema.Boolean }),
  model: Model,
  message: AccountMessage,
  events: AccountEvents,
}).make({
  init: () => ({ found: null, known: null, unread: null, refusal: null, pending: null, late: false, copied: null }),
  update: ($, message) => {
    const { found: before, known, unread, refusal, pending } = $.model;
    const show = (read: Found, focused: string | null, change: Partial<Model>) => {
      const found = { account: read.account, site: read.site ?? before?.site ?? null };
      const evolved = $.evolve({ ...change, found, refusal: standing(change.refusal ?? refusal, found) }).emit(named(found, change.pending === undefined ? pending : change.pending, change.known ?? known));
      const settled = () => AccountMessage.Focused();
      if (found.account === null) return focused === null ? evolved : evolved.run(HtmlCommand.focus(Back, settled));
      const wasRemovable = before !== null && before.account !== null && removable(before.account.state);
      return leaving.has(focused) && wasRemovable && !removable(found.account.state) ? evolved.run(HtmlCommand.focus(Use, settled)) : evolved;
    };
    const begin = (account: AccountList["accounts"][number], change: typeof Change.Type) =>
      $.evolve({ pending: change, late: false, refusal: null }).run(ChangeAccount.make({ account: account.selector, label: account.label, change }));
    return AccountMessage.match(message, {
      Read: ({ found, known, focused }) => show(found, focused, { known, unread: null }),
      Failed: ({ failure, known }) => (failure === null && before === null && unread === null ? $ : $.evolve({ unread: failure, known }).emit(named(before, pending, known))),
      Toggled: ({ on }) => {
        const account = before?.account ?? null;
        return account === null || pending !== null ? $ : begin(account, on ? "resume" : "pause");
      },
      ClickedRemove: () => {
        const account = before?.account ?? null;
        return account === null || pending === "disconnect" ? $ : begin(account, "disconnect").emit(named(before, "disconnect", known));
      },
      Dismissed: () => $.evolve({}).emit(AccountEvents.Dismissed()),
      Waited: () => $.evolve({ late: true }),
      Changed: ({ change, state, failure, found, focused }) => {
        const account = before?.account ?? null;
        const answered: Found = { account: account === null ? null : { ...account, state: state ?? account.state }, site: null };
        return show(found ?? answered, focused, { unread: null, refusal: failure === null ? null : { change, text: failure }, pending: pending === change ? null : pending });
      },
      ClickedSignIn: ({ target }) => $.evolve({}).run(AskSignIn.make({ target, opener: openers.step(target.account, target.integration) }).pipe(Command.asNoop)),
      ClickedContinue: ({ target }) => $.evolve({}).run(ShowSignIn.make({ target, opener: openers.step(target.account, target.integration) }).pipe(Command.asNoop)),
      ClickedTryAgain: ({ target }) => $.evolve({}).run(StartSignIn.make({ target, opener: openers.step(target.account, target.integration) }).pipe(Command.asNoop)),
      ClickedDismiss: ({ target }) => $.evolve({}).run(DismissSignIn.make({ target }).pipe(Command.asNoop), HtmlCommand.focus(Use, () => AccountMessage.Focused())),
      ClickedCopy: () => $.evolve({ copied: null }).run(CopyText.make({ text: $.props.selector }).pipe(Command.map((done) => AccountMessage.Copied({ done })))),
      Copied: ({ done }) => $.evolve({ copied: done }),
      Focused: () => $,
    });
  },
  subscriptions: ({ props: { selector }, model: { pending, late } }) => [
    Subscription.make(
      `account ${selector}`,
      Stream.map(knowns, (known) => messageOf(known, selector)),
    ),
    Subscription.make("again", Stream.drain(Stream.fromEffect(readAgain))),
    ...(pending === "disconnect" && !late ? [Subscription.make("late", Stream.fromEffect(Effect.as(Effect.sleep("10 seconds"), AccountMessage.Waited())))] : []),
  ],
  view: (h, { found, known, unread, refusal, pending, late, copied }) => {
    const { waiting, asking } = h.props;
    const account = found?.account ?? null;
    const site = found?.site ?? null;
    const state = account === null ? null : pending === "disconnect" ? "removing" : account.state;
    const use = state === null ? null : inUse(state);
    const page = (dialog: DialogParts) => {
      const signingIn = account === null || known === null || state === "removing" ? null : signInRow(h, known, account, waiting !== null);
      const held = account === null || known === null ? null : signInFor(known, targetOf(account));
      const badge = state !== null && state !== "removing" && held !== null && isRunning(held) ? "signingIn" : state;
      const usePanel = panel(h).key("use").ref(Use);
      return h.div.class("contents").children(
        found !== null && account === null ? gone(h, dialog) : null,
        account === null || badge === null
          ? null
          : h.div.key("head").class("flex items-center gap-3").children(
              h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(site === null ? null : Logo(h, site.logo, { class: "size-5" })),
              texts(h).children(
                h.div.class("flex min-w-0 items-center gap-2").children(h.p.class("truncate text-sm leading-5 font-medium").children(site?.label ?? account.label), StateBadge(h, badge)),
                site === null ? null : h.p.class("text-muted-foreground truncate text-sm leading-5").children(account.label),
              ),
            ),
        account === null
          ? null
          : (use === null ? dialog.finalFocus(usePanel) : usePanel).class("outline-none").attrs({ "data-part": "use", tabindex: "-1" }).children(
              signingIn,
              state === "removing"
                ? row(h).key("removing").children(texts(h).children(h.p.class("text-sm leading-5 font-medium").children(accountCopy.removing), status(h).children(late ? accountCopy.removingLate : accountCopy.removingSoon)))
                : use === null
                  ? signingIn !== null && account.state === "disconnected" ? null : row(h).key("unusable").children(h.p.class("text-sm leading-5 font-medium").children(accountCopy.unusable))
                  : row(h).key("usable").children(
                      texts(h).children(h.label.attr("for", "account-use").class("text-sm leading-5 font-medium").children(accountCopy.use), status(h).children(pending === "pause" ? accountCopy.ending : null)),
                      Switch(h, {
                        props: { checked: use, readOnly: pending !== null || waiting !== null },
                        onToggle: ({ checked }) => AccountMessage.Toggled({ on: checked }),
                        class: "data-readonly:cursor-not-allowed data-readonly:opacity-50",
                      }).attr("id", "account-use"),
                    ),
            ),
        account === null || site === null ? null : Limits(h, { key: `limits ${account.selector}`, props: { account: account.selector, state: account.state } }),
        account === null || site === null ? null : Times(h, { key: `times ${account.selector}`, props: { account: account.selector, state: account.state, waits: waiting !== null } }),
        account === null
          ? null
          : h.section.key("details").attrs({ "aria-labelledby": "account-details", "data-part": "details" }).class("flex flex-col gap-2").children(
              h.h2.attr("id", "account-details").class("text-muted-foreground text-xs leading-4 font-medium").children(accountCopy.details),
              panel(h).children(
                row(h).children(h.p.class("min-w-0 grow text-sm leading-5 font-medium").children(accountCopy.runsOn), h.p.class("text-muted-foreground shrink-0 text-sm leading-5").children(accountCopy.device)),
                row(h).children(
                  texts(h).children(
                    h.p.class("text-sm leading-5 font-medium").children(accountCopy.identifier),
                    status(h).children(copied === null ? null : copied ? accountCopy.copied : accountCopy.uncopied),
                  ),
                  h.p.class("selectable text-muted-foreground shrink-0 text-sm leading-5").attr("data-slot", "account-selector").children(account.selector),
                  CopyButton(h, { label: accountCopy.copy, copied, onCopy: AccountMessage.ClickedCopy() }),
                ),
              ),
            ),
        waitingOrFailure(h, found === null ? waiting : null, unread ?? refusal?.text ?? null),
        use === null || site === null ? null : Hint(h, { key: "hint", props: { sentence: accountCopy.hint(site.label) } }),
        account === null ? null : RemovalContent(h, dialog, { label: account.label, site, waits: waiting !== null, onRemove: AccountMessage.ClickedRemove() }),
      );
    };
    return Dialog(h, { key: "remove", open: asking && use !== null, onClose: AccountMessage.Dismissed(), view: page });
  },
});

export const Account = AccountNoDeps.pipe(Component.provide([ChangeAccount.layer, CopyText.layer]));
