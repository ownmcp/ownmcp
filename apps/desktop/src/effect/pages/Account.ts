import { AccountList, AccountState } from "@ownmcp/contracts/grant";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { engine } from "$lib/shell.ts";
import { listKnownAccounts, readSite, Site } from "../access/contract.ts";
import { accountCopy, switching } from "../account-copy.ts";
import { inUse, StateBadge } from "../account-state.ts";
import { failureText, places } from "../catalog.ts";
import { AtSignIcon } from "../icons.ts";
import { Logo } from "../logo.ts";
import { AppRoute } from "../routes.ts";
import { Button, buttonVariants } from "../ui/button.ts";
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

const Refusal = Schema.NullOr(Schema.Struct({ on: Schema.Boolean, text: Schema.String }));

const AccountMessage = UiSchema.TaggedEnum({
  Read: { found: Found, focused: Part },
  Failed: { failure: Schema.NullOr(Schema.String) },
  Toggled: { on: Schema.Boolean },
  Switched: { state: Schema.NullOr(AccountState), refusal: Refusal, found: Schema.NullOr(Found), focused: Part },
  ClickedCopy: {},
  Copied: { done: Schema.Boolean },
  Focused: {},
});

const AccountEvents = UiSchema.TaggedEnum({
  Named: { label: Schema.NullOr(Schema.String) },
});

const Model = Schema.Struct({
  found: Schema.NullOr(Found),
  unread: Schema.NullOr(Schema.String),
  refusal: Refusal,
  pending: Schema.NullOr(Schema.Boolean),
  copied: Schema.NullOr(Schema.Boolean),
});

type Model = typeof Model.Type;

const readAccount = (selector: string) =>
  Effect.flatMap(listKnownAccounts, (accounts): Effect.Effect<Found> => {
    const account = accounts.find((held) => held.selector === selector) ?? null;
    return account?.integrationInstalled !== true ? Effect.succeed({ account, site: null }) : Effect.map(readSite(account.integration), (site) => ({ account, site }));
  });

const focusedPart = () => document.activeElement?.closest("[data-part]")?.getAttribute("data-part") ?? null;

class SwitchAccount extends Command.Service<SwitchAccount>()("ownmcp/SwitchAccount", {
  args: { account: Schema.String, label: Schema.String, on: Schema.Boolean },
  success: AccountMessage,
}) {
  static readonly layer = this.toLayer(({ account, label, on }) =>
    Effect.gen(function* () {
      const done = yield* Effect.result(Effect.scoped(Effect.flatMap(engine, (client) => client[on ? "account resume" : "account pause"]({ account }))));
      const read = yield* inTurnResult(readAccount(account));
      return AccountMessage.Switched({
        state: Result.isSuccess(done) ? done.success.state : null,
        refusal: Result.isSuccess(done) ? null : { on, text: failureText(done.failure, switching(label, on)) },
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

const standing = (refusal: Model["refusal"], { account }: Found) => (refusal !== null && account !== null && inUse(account.state) === !refusal.on ? refusal : null);

const panel = <Msg>(h: Html.H<Msg>) => h.div.class("bg-background divide-y overflow-hidden rounded-[10px] border");

const row = <Msg>(h: Html.H<Msg>) => h.div.class("flex min-h-14 items-center gap-3 px-4 py-2");

const texts = <Msg>(h: Html.H<Msg>) => h.div.class("flex min-w-0 grow flex-col");

const status = <Msg>(h: Html.H<Msg>) => h.p.attr("role", "status").class("text-muted-foreground text-xs leading-4 text-pretty");

const gone = <Msg>(h: Html.H<Msg>) =>
  Empty(h, { class: "max-md:px-0" }).children(
    EmptyHeader(h).children(EmptyMedia(h, { variant: "icon" }).children(Icon(h, AtSignIcon)), EmptyTitle(h).children(accountCopy.gone)),
    h.a.ref(Back).class(cn(buttonVariants({ variant: "outline", size: "sm" }))).attr("href", AppRoute.Accounts.href()).children(accountCopy.back),
  );

export const AccountNoDeps = Html.component({
  name: "Account",
  props: Schema.Struct({ selector: Schema.String, waiting: Schema.NullOr(Schema.String) }),
  model: Model,
  message: AccountMessage,
  events: AccountEvents,
}).make({
  init: () => ({ found: null, unread: null, refusal: null, pending: null, copied: null }),
  update: ($, message) => {
    const { found: before, refusal, pending } = $.model;
    const show = (read: Found, focused: string | null, change: Partial<Model>) => {
      const found = { account: read.account, site: read.account?.integrationInstalled === false ? null : (read.site ?? before?.site ?? null) };
      const evolved = $.evolve({ ...change, found, refusal: standing(change.refusal ?? refusal, found) }).emit(AccountEvents.Named({ label: nameOf(found) }));
      const settled = () => AccountMessage.Focused();
      if (found.account === null) return focused === null ? evolved : evolved.run(HtmlCommand.focus(Back, settled));
      return focused === "use" && inUse(found.account.state) === null ? evolved.run(HtmlCommand.focus(Use, settled)) : evolved;
    };
    return AccountMessage.match(message, {
      Read: ({ found, focused }) => show(found, focused, { unread: null }),
      Failed: ({ failure }) => $.evolve({ unread: failure }).emit(AccountEvents.Named({ label: before === null ? null : nameOf(before) })),
      Toggled: ({ on }) => {
        const account = before?.account ?? null;
        return account === null || pending !== null ? $ : $.evolve({ pending: on, refusal: null }).run(SwitchAccount.make({ account: account.selector, label: account.label, on }));
      },
      Switched: ({ state, refusal, found, focused }) => {
        const account = before?.account ?? null;
        const answered: Found = { account: account === null ? null : { ...account, state: state ?? account.state }, site: null };
        return show(found ?? answered, focused, { unread: null, refusal, pending: null });
      },
      ClickedCopy: () => $.evolve({ copied: null }).run(CopySelector.make({ selector: $.props.selector })),
      Copied: ({ done }) => $.evolve({ copied: done }),
      Focused: () => $,
    });
  },
  subscriptions: ({ props: { selector } }) => [
    Subscription.make(
      `account ${selector}`,
      rereading(readAccount(selector), places.account).pipe(Stream.map((read) => ("failure" in read ? AccountMessage.Failed({ failure: read.failure }) : AccountMessage.Read({ found: read.answer, focused: focusedPart() })))),
    ),
  ],
  view: (h, { found, unread, refusal, pending, copied }) => {
    const { waiting } = h.props;
    const account = found?.account ?? null;
    const site = found?.site ?? null;
    const use = account === null ? null : inUse(account.state);
    return h.div.class("contents").children(
      found !== null && account === null ? gone(h) : null,
      account === null
        ? null
        : h.div.key("head").class("flex items-center gap-3").children(
            h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(site === null ? null : Logo(h, site.logo, { class: "size-5" })),
            texts(h).children(
              h.div.class("flex min-w-0 items-center gap-2").children(h.p.class("truncate text-sm leading-5 font-medium").children(site?.label ?? account.label), StateBadge(h, account)),
              site === null ? null : h.p.class("text-muted-foreground truncate text-sm leading-5").children(account.label),
            ),
          ),
      account === null
        ? null
        : panel(h).key("use").ref(Use).class("outline-none").attrs({ "data-part": "use", tabindex: "-1" }).children(
            use === null
              ? row(h).key("unusable").children(h.p.class("text-sm leading-5 font-medium").children(accountCopy.unusable))
              : row(h).key("usable").children(
                  texts(h).children(h.label.attr("for", "account-use").class("text-sm leading-5 font-medium").children(accountCopy.use), status(h).children(pending === false ? accountCopy.ending : null)),
                  Switch(h, {
                    props: { checked: use, readOnly: pending !== null || waiting !== null },
                    onToggle: ({ checked }) => AccountMessage.Toggled({ on: checked }),
                    class: "data-readonly:cursor-not-allowed data-readonly:opacity-50",
                  }).attr("id", "account-use"),
                ),
          ),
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
    );
  },
});

export const Account = AccountNoDeps.pipe(Component.provide([SwitchAccount.layer, CopySelector.layer]));
