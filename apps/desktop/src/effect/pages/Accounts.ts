import { AccountList, AccountState } from "@ownmcp/contracts/grant";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { engine } from "$lib/shell.ts";
import { listKnownAccounts, readSite, Site } from "../access/contract.ts";
import { accountCopy, changing } from "../account-copy.ts";
import { removable, StateBadge, unmet } from "../account-state.ts";
import { failureText, places, resuming } from "../catalog.ts";
import { AtSignIcon } from "../icons.ts";
import { Logo } from "../logo.ts";
import { AccountMenu, menuStep, RemovalContent, RemovalStep } from "../removal.ts";
import { AppRoute } from "../routes.ts";
import { Button } from "../ui/button.ts";
import { Dialog } from "../ui/dialog.ts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { waitingOrFailure } from "./lines.ts";
import { inTurn, inTurnResult, rereading } from "./reads.ts";

const Sites = Schema.Record(Schema.String, Site);

const Listed = Schema.Struct({ accounts: AccountList.fields.accounts, sites: Sites });

type Listed = typeof Listed.Type;

const Focused = Schema.NullOr(Schema.Struct({ account: Schema.String, part: Schema.NullOr(Schema.String) }));

type Focused = typeof Focused.Type;

const AccountsMessage = UiSchema.TaggedEnum({
  Read: { accounts: AccountList.fields.accounts, sites: Sites, focused: Focused },
  Failed: { failure: Schema.NullOr(Schema.String) },
  ClickedResume: { account: Schema.String, label: Schema.String },
  Resumed: { account: Schema.String, state: AccountState, focused: Focused },
  FailedResume: { account: Schema.String, failure: Schema.String },
  ChangedMenu: { account: Schema.String, open: Schema.Boolean },
  PickedRemove: {},
  Dismissed: {},
  ClickedRemove: { account: Schema.String, label: Schema.String },
  Removed: { account: Schema.String, state: Schema.NullOr(AccountState), failure: Schema.NullOr(Schema.String), read: Schema.NullOr(Listed), focused: Focused },
  FocusedRow: {},
});

const Model = Schema.Struct({
  accounts: Schema.NullOr(AccountList.fields.accounts),
  sites: Sites,
  unread: Schema.NullOr(Schema.String),
  refusal: Schema.NullOr(Schema.Struct({ account: Schema.String, change: Schema.Literals(["resume", "disconnect"]), text: Schema.String })),
  pending: Schema.Array(Schema.String),
  asked: Schema.NullOr(Schema.String),
  step: RemovalStep,
  removing: Schema.Array(Schema.String),
});

type Model = typeof Model.Type;

const siteOf = (integration: string) => Effect.map(readSite(integration), (site) => (site === null ? [] : [[integration, site] as const]));

export const accountsWithSites = Effect.flatMap(listKnownAccounts, (accounts) =>
  Effect.map(Effect.forEach([...new Set(accounts.map(({ integration }) => integration))], siteOf), (sites): Listed => ({ accounts, sites: Object.fromEntries(sites.flat()) })),
);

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
    Effect.map(inTurn(Effect.scoped(Effect.flatMap(engine, (client) => client["account resume"]({ account }))), resuming(label)), (done) =>
      "failure" in done ? AccountsMessage.FailedResume({ account, failure: done.failure }) : AccountsMessage.Resumed({ account, state: done.answer.state, focused: focusedPart() }),
    ),
  );
}

class RemoveAccount extends Command.Service<RemoveAccount>()("ownmcp/RemoveAccount", {
  args: { account: Schema.String, label: Schema.String },
  success: AccountsMessage,
}) {
  static readonly layer = this.toLayer(({ account, label }) =>
    Effect.gen(function* () {
      const done = yield* Effect.result(Effect.scoped(Effect.flatMap(engine, (client) => client["account disconnect"]({ account }))));
      const read = yield* inTurnResult(accountsWithSites);
      return AccountsMessage.Removed({
        account,
        state: Result.isSuccess(done) ? done.success.state : null,
        failure: Result.isSuccess(done) ? null : failureText(done.failure, changing.disconnect(label)),
        read: Result.isSuccess(read) ? read.success : null,
        focused: focusedPart(),
      });
    }),
  );
}

const Row = Html.ref("Accounts.row", "a");

const IgnoreSecondClick = Mount.make("ownmcp/IgnoreSecondClick", {}, (link: HTMLElement) =>
  Effect.sync(() => {
    link.addEventListener("click", (event) => {
      if (event.detail > 1) event.preventDefault();
    });
    return Component.noop;
  }),
);

const none = <Msg>(h: Html.H<Msg>) =>
  Empty(h, { class: "max-md:px-0" }).children(
    EmptyHeader(h).children(
      EmptyMedia(h, { variant: "icon" }).children(Icon(h, AtSignIcon)),
      EmptyTitle(h).children("No accounts connected yet"),
      EmptyDescription(h).children("OwnMCP lets your AI assistant read and reply on LinkedIn for you. Your connected accounts on this device show up here."),
    ),
  );

const isPaused = ({ state }: { readonly state: AccountState }) => state === "paused";

const standing = (refusal: Model["refusal"], accounts: AccountList["accounts"]) => (accounts.some(({ selector, state }) => refusal !== null && selector === refusal.account && unmet(refusal.change, state)) ? refusal : null);

export const AccountsNoDeps = Html.component({
  name: "Accounts",
  props: Schema.Struct({ waiting: Schema.NullOr(Schema.String) }),
  model: Model,
  message: AccountsMessage,
}).make({
  init: () => ({ accounts: null, sites: {}, unread: null, refusal: null, pending: [], asked: null, step: "closed" as const, removing: [] }),
  update: ($, message) => {
    const { accounts: before, sites: known, refusal, pending, asked, step, removing } = $.model;
    const listed = (accounts: AccountList["accounts"], focused: Focused, change: Partial<Model>) => {
      const evolved = $.evolve({
        ...change,
        accounts,
        refusal: standing(change.refusal ?? refusal, accounts),
        step: accounts.some(({ selector, state }) => selector === asked && removable(state)) ? step : "closed",
      });
      const row = accounts.find((held) => held.selector === focused?.account && ((focused.part === "resume" && !isPaused(held)) || (focused.part === "more" && !removable(held.state))));
      return row === undefined ? evolved : evolved.run(HtmlCommand.focus(Row.at(row.selector), () => AccountsMessage.FocusedRow()));
    };
    return AccountsMessage.match(message, {
      Read: ({ accounts, sites, focused }) => listed(accounts, focused, { sites: { ...known, ...sites }, unread: null }),
      Failed: ({ failure }) => $.evolve({ unread: failure }),
      ClickedResume: ({ account, label }) => (pending.includes(account) ? $ : $.evolve({ pending: [...pending, account], refusal: null }).run(ResumeAccount.make({ account, label }))),
      Resumed: ({ account, state, focused }) =>
        listed((before ?? []).map((held) => (held.selector === account ? { ...held, state } : held)), focused, { pending: pending.filter((selector) => selector !== account) }),
      FailedResume: ({ account, failure }) => $.evolve({ unread: null, refusal: { account, change: "resume", text: failure }, pending: pending.filter((selector) => selector !== account) }),
      ChangedMenu: ({ account, open }) => (open || account === asked ? $.evolve({ asked: account, step: menuStep(step, open) }) : $),
      PickedRemove: () => $.evolve({ step: "dialog" }),
      Dismissed: () => $.evolve({ step: "closed" }),
      ClickedRemove: ({ account, label }) =>
        removing.includes(account) ? $ : $.evolve({ step: "closed", removing: [...removing, account], refusal: null }).run(RemoveAccount.make({ account, label })),
      Removed: ({ account, state, failure, read, focused }) =>
        listed(read?.accounts ?? (before ?? []).map((held) => (held.selector === account ? { ...held, state: state ?? held.state } : held)), focused, {
          sites: { ...known, ...read?.sites },
          unread: null,
          refusal: failure === null ? refusal : { account, change: "disconnect", text: failure },
          removing: removing.filter((selector) => selector !== account),
        }),
      FocusedRow: () => $,
    });
  },
  subscriptions: () => [
    Subscription.make(
      "accounts",
      rereading(accountsWithSites, places.accounts).pipe(Stream.map((read) => ("failure" in read ? AccountsMessage.Failed({ failure: read.failure }) : AccountsMessage.Read({ ...read.answer, focused: focusedPart() })))),
    ),
  ],
  view: (h, { accounts, sites, unread, refusal, pending, asked, step, removing }) => {
    const { waiting } = h.props;
    const chosen = accounts?.find(({ selector }) => selector === asked);
    return Dialog(h, {
      key: "remove",
      open: step === "dialog",
      onClose: AccountsMessage.Dismissed(),
      view: (dialog) =>
        h.div.class("contents").children(
          accounts === null
            ? null
            : accounts.length === 0
              ? none(h)
              : h.ul.attr("role", "list").class("bg-background @container divide-y overflow-hidden rounded-[10px] border").children(
                  accounts.map((held) => {
                    const { selector, label, integration } = held;
                    const site = sites[integration];
                    const state = removing.includes(selector) ? "removing" : held.state;
                    const link = h.a.ref(Row.at(selector));
                    return h.li.key(selector).attr("data-account", selector).class("relative flex min-h-16 items-center gap-3 px-4 py-2.5").children(
                      (selector === asked && !removable(state) ? dialog.finalFocus(link) : link)
                        .onMount(IgnoreSecondClick())
                        .attr("href", AppRoute.Account.href({ params: { selector } }))
                        .class("flex min-w-0 grow items-center gap-3 outline-none after:absolute after:inset-0 focus-visible:after:ring-3 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset")
                        .children(
                          h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(site === undefined ? null : Logo(h, site.logo, { class: "size-5" })),
                          h.div.class("flex min-w-0 grow flex-col gap-1 @2xl:flex-row @2xl:items-center @2xl:gap-3").children(
                            h.div.class("flex min-w-0 grow flex-col").children(
                              h.p.class("truncate text-sm leading-5 font-medium").children(site?.label ?? label),
                              site === undefined ? null : h.p.class("text-muted-foreground truncate text-sm leading-5").children(label),
                            ),
                            h.span.class("text-muted-foreground hidden w-28 shrink-0 text-sm leading-5 @2xl:block").children("This device"),
                            h.div.class("flex shrink-0 @2xl:w-32").children(StateBadge(h, state)),
                          ),
                        ),
                      h.div.class("flex shrink-0 flex-col-reverse items-end gap-1 self-start @2xl:flex-row @2xl:items-center @2xl:gap-3 @2xl:self-auto").children(
                        h.div.attr("data-part", "resume").class("flex justify-end @2xl:w-28").children(
                          state === "paused"
                            ? h.span.class("relative").children(
                                Button(h, { variant: "outline", size: "sm", props: { disabled: pending.includes(selector) || waiting !== null, focusableWhenDisabled: true }, onPress: AccountsMessage.ClickedResume({ account: selector, label }) })
                                  .attr("aria-label", `Resume ${label}`)
                                  .children("Resume"),
                              )
                            : null,
                        ),
                        h.div.attr("data-part", "more").class("relative @2xl:w-8").children(
                          removable(state)
                            ? AccountMenu(h, {
                                key: selector,
                                label: accountCopy.moreFor(label),
                                step: selector === asked ? step : "closed",
                                onOpenChange: (open) => AccountsMessage.ChangedMenu({ account: selector, open }),
                                onRemove: AccountsMessage.PickedRemove(),
                              })
                            : null,
                        ),
                      ),
                    );
                  }),
                ),
          waitingOrFailure(h, accounts === null ? waiting : null, unread ?? refusal?.text ?? null),
          chosen === undefined
            ? null
            : RemovalContent(h, dialog, {
                label: chosen.label,
                site: sites[chosen.integration] ?? null,
                waits: waiting !== null,
                onRemove: AccountsMessage.ClickedRemove({ account: chosen.selector, label: chosen.label }),
              }),
        ),
    });
  },
});

export const Accounts = AccountsNoDeps.pipe(Component.provide([ResumeAccount.layer, RemoveAccount.layer]));
