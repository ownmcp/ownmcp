import { AccountList, AccountState } from "@ownmcp/contracts/grant";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { engine } from "$lib/shell.ts";
import { listKnownAccounts, readSite, Site } from "../access/contract.ts";
import { accountCopy, changing } from "../account-copy.ts";
import { inUse, removable, StateBadge, unmet } from "../account-state.ts";
import { failureText, places } from "../catalog.ts";
import { AtSignIcon } from "../icons.ts";
import { Limits } from "../limits.ts";
import { Logo } from "../logo.ts";
import { RemovalContent } from "../removal.ts";
import { AppRoute } from "../routes.ts";
import { Button, buttonVariants } from "../ui/button.ts";
import { Dialog, type DialogParts } from "../ui/dialog.ts";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { CheckIcon, CopyIcon } from "../ui/icons.ts";
import { Switch } from "../ui/switch.ts";
import { cn } from "../ui/utils.ts";
import { waitingOrFailure } from "./lines.ts";
import { inTurnResult, rereading } from "./reads.ts";

const Found = Schema.Struct({ account: Schema.NullOr(AccountList.fields.accounts.value), site: Schema.NullOr(Site) });

type Found = typeof Found.Type;

const Part = Schema.NullOr(Schema.String);

const Change = Schema.Literals(["resume", "pause", "disconnect"]);

const AccountMessage = UiSchema.TaggedEnum({
  Read: { found: Found, focused: Part },
  Failed: { failure: Schema.NullOr(Schema.String) },
  Toggled: { on: Schema.Boolean },
  ClickedRemove: {},
  Dismissed: {},
  Waited: {},
  Changed: { change: Change, state: Schema.NullOr(AccountState), failure: Schema.NullOr(Schema.String), found: Schema.NullOr(Found), focused: Part },
  ClickedCopy: {},
  Copied: { done: Schema.Boolean },
  Focused: {},
});

const AccountEvents = UiSchema.TaggedEnum({
  Named: { label: Schema.NullOr(Schema.String), removable: Schema.Boolean },
  Dismissed: {},
});

const Model = Schema.Struct({
  found: Schema.NullOr(Found),
  unread: Schema.NullOr(Schema.String),
  refusal: Schema.NullOr(Schema.Struct({ change: Change, text: Schema.String })),
  pending: Schema.NullOr(Change),
  late: Schema.Boolean,
  copied: Schema.NullOr(Schema.Boolean),
});

type Model = typeof Model.Type;

const readAccount = (selector: string) =>
  Effect.flatMap(listKnownAccounts, (accounts): Effect.Effect<Found> => {
    const account = accounts.find((held) => held.selector === selector) ?? null;
    return account === null ? Effect.succeed({ account, site: null }) : Effect.map(readSite(account.integration), (site) => ({ account, site }));
  });

const focusedPart = () => document.activeElement?.closest("[data-part]")?.getAttribute("data-part") ?? null;

class ChangeAccount extends Command.Service<ChangeAccount>()("ownmcp/ChangeAccount", {
  args: { account: Schema.String, label: Schema.String, change: Change },
  success: AccountMessage,
}) {
  static readonly layer = this.toLayer(({ account, label, change }) =>
    Effect.gen(function* () {
      const done = yield* Effect.result(Effect.scoped(Effect.flatMap(engine, (client) => client[`account ${change}`]({ account }))));
      const read = yield* inTurnResult(readAccount(account));
      return AccountMessage.Changed({
        change,
        state: Result.isSuccess(done) ? done.success.state : null,
        failure: Result.isSuccess(done) ? null : failureText(done.failure, changing[change](label)),
        found: Result.isSuccess(read) ? read.success : null,
        focused: focusedPart(),
      });
    }),
  );
}

class CopySelector extends Command.Service<CopySelector>()("ownmcp/CopySelector", {
  args: { selector: Schema.String },
  success: AccountMessage,
}) {
  static readonly layer = this.toLayer(({ selector }) =>
    Effect.match(
      Effect.tryPromise(() => navigator.clipboard.writeText(selector)),
      { onFailure: () => AccountMessage.Copied({ done: false }), onSuccess: () => AccountMessage.Copied({ done: true }) },
    ),
  );
}

const Use = Html.ref("Account.use", "div");

const Back = Html.ref("Account.back", "a");

const nameOf = ({ account, site }: Found) => (account === null ? null : (site?.label ?? account.label));

const standing = (refusal: Model["refusal"], { account }: Found) => (refusal !== null && account !== null && unmet(refusal.change, account.state) ? refusal : null);

const named = (found: Found | null, pending: Model["pending"]) =>
  AccountEvents.Named({ label: found === null ? null : nameOf(found), removable: pending !== "disconnect" && found?.account != null && removable(found.account.state) });

const panel = <Msg>(h: Html.H<Msg>) => h.div.class("bg-background divide-y overflow-hidden rounded-[10px] border");

const row = <Msg>(h: Html.H<Msg>) => h.div.class("flex min-h-14 items-center gap-3 px-4 py-2");

const texts = <Msg>(h: Html.H<Msg>) => h.div.class("flex min-w-0 grow flex-col");

const status = <Msg>(h: Html.H<Msg>) => h.p.attr("role", "status").class("text-muted-foreground text-xs leading-4 text-pretty");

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
  init: () => ({ found: null, unread: null, refusal: null, pending: null, late: false, copied: null }),
  update: ($, message) => {
    const { found: before, refusal, pending } = $.model;
    const show = (read: Found, focused: string | null, change: Partial<Model>) => {
      const found = { account: read.account, site: read.site ?? before?.site ?? null };
      const evolved = $.evolve({ ...change, found, refusal: standing(change.refusal ?? refusal, found) }).emit(named(found, change.pending === undefined ? pending : change.pending));
      const settled = () => AccountMessage.Focused();
      if (found.account === null) return focused === null ? evolved : evolved.run(HtmlCommand.focus(Back, settled));
      return (focused === "use" || focused === "more" || focused === "limits") && !removable(found.account.state) ? evolved.run(HtmlCommand.focus(Use, settled)) : evolved;
    };
    const begin = (account: AccountList["accounts"][number], change: typeof Change.Type) =>
      $.evolve({ pending: change, late: false, refusal: null }).run(ChangeAccount.make({ account: account.selector, label: account.label, change }));
    return AccountMessage.match(message, {
      Read: ({ found, focused }) => show(found, focused, { unread: null }),
      Failed: ({ failure }) => $.evolve({ unread: failure }).emit(named(before, pending)),
      Toggled: ({ on }) => {
        const account = before?.account ?? null;
        return account === null || pending !== null ? $ : begin(account, on ? "resume" : "pause");
      },
      ClickedRemove: () => {
        const account = before?.account ?? null;
        return account === null || pending === "disconnect" ? $ : begin(account, "disconnect").emit(named(before, "disconnect"));
      },
      Dismissed: () => $.evolve({}).emit(AccountEvents.Dismissed()),
      Waited: () => $.evolve({ late: true }),
      Changed: ({ change, state, failure, found, focused }) => {
        const account = before?.account ?? null;
        const answered: Found = { account: account === null ? null : { ...account, state: state ?? account.state }, site: null };
        return show(found ?? answered, focused, { unread: null, refusal: failure === null ? null : { change, text: failure }, pending: pending === change ? null : pending });
      },
      ClickedCopy: () => $.evolve({ copied: null }).run(CopySelector.make({ selector: $.props.selector })),
      Copied: ({ done }) => $.evolve({ copied: done }),
      Focused: () => $,
    });
  },
  subscriptions: ({ props: { selector }, model: { pending, late } }) => [
    Subscription.make(
      `account ${selector}`,
      rereading(readAccount(selector), places.account).pipe(Stream.map((read) => ("failure" in read ? AccountMessage.Failed({ failure: read.failure }) : AccountMessage.Read({ found: read.answer, focused: focusedPart() })))),
    ),
    ...(pending === "disconnect" && !late ? [Subscription.make("late", Stream.fromEffect(Effect.as(Effect.sleep("10 seconds"), AccountMessage.Waited())))] : []),
  ],
  view: (h, { found, unread, refusal, pending, late, copied }) => {
    const { waiting, asking } = h.props;
    const account = found?.account ?? null;
    const site = found?.site ?? null;
    const state = account === null ? null : pending === "disconnect" ? "removing" : account.state;
    const use = state === null ? null : inUse(state);
    const page = (dialog: DialogParts) => {
      const usePanel = panel(h).key("use").ref(Use);
      return h.div.class("contents").children(
        found !== null && account === null ? gone(h, dialog) : null,
        account === null || state === null
          ? null
          : h.div.key("head").class("flex items-center gap-3").children(
              h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(site === null ? null : Logo(h, site.logo, { class: "size-5" })),
              texts(h).children(
                h.div.class("flex min-w-0 items-center gap-2").children(h.p.class("truncate text-sm leading-5 font-medium").children(site?.label ?? account.label), StateBadge(h, state)),
                site === null ? null : h.p.class("text-muted-foreground truncate text-sm leading-5").children(account.label),
              ),
            ),
        account === null
          ? null
          : (use === null ? dialog.finalFocus(usePanel) : usePanel).class("outline-none").attrs({ "data-part": "use", tabindex: "-1" }).children(
              state === "removing"
                ? row(h).key("removing").children(texts(h).children(h.p.class("text-sm leading-5 font-medium").children(accountCopy.removing), status(h).children(late ? accountCopy.removingLate : accountCopy.removingSoon)))
                : use === null
                  ? row(h).key("unusable").children(h.p.class("text-sm leading-5 font-medium").children(accountCopy.unusable))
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
                  Button(h, { variant: "ghost", size: "icon-sm", onPress: AccountMessage.ClickedCopy() }).attr("aria-label", accountCopy.copy).children(Icon(h, copied === true ? CheckIcon : CopyIcon)),
                ),
              ),
            ),
        waitingOrFailure(h, found === null ? waiting : null, unread ?? refusal?.text ?? null),
        account === null ? null : RemovalContent(h, dialog, { label: account.label, site, waits: waiting !== null, onRemove: AccountMessage.ClickedRemove() }),
      );
    };
    return Dialog(h, { key: "remove", open: asking && use !== null, onClose: AccountMessage.Dismissed(), view: page });
  },
});

export const Account = AccountNoDeps.pipe(Component.provide([ChangeAccount.layer, CopySelector.layer]));
