import { AccountList, AccountState } from "@ownmcp/contracts/grant";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { engine } from "$lib/shell.ts";
import { listKnownAccounts, readSite, Site } from "../access/contract.ts";
import { StateBadge } from "../account-state.ts";
import { places, resuming } from "../catalog.ts";
import { AtSignIcon } from "../icons.ts";
import { Logo } from "../logo.ts";
import { AppRoute } from "../routes.ts";
import { Button } from "../ui/button.ts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { waitingOrFailure } from "./lines.ts";
import { inTurn, rereading } from "./reads.ts";

const Sites = Schema.Record(Schema.String, Site);

const Focused = Schema.NullOr(Schema.String);

const AccountsMessage = UiSchema.TaggedEnum({
  Read: { accounts: AccountList.fields.accounts, sites: Sites, focused: Focused },
  Failed: { failure: Schema.NullOr(Schema.String) },
  ClickedResume: { account: Schema.String, label: Schema.String },
  Resumed: { account: Schema.String, state: AccountState, focused: Focused },
  FailedResume: { account: Schema.String, failure: Schema.String },
  FocusedRow: {},
});

const Model = Schema.Struct({
  accounts: Schema.NullOr(AccountList.fields.accounts),
  sites: Sites,
  unread: Schema.NullOr(Schema.String),
  refusal: Schema.NullOr(Schema.Struct({ account: Schema.String, text: Schema.String })),
  pending: Schema.Array(Schema.String),
});

type Model = typeof Model.Type;

const siteOf = (integration: string) => Effect.map(readSite(integration), (site) => (site === null ? [] : [[integration, site] as const]));

const list = Effect.flatMap(listKnownAccounts, (accounts) =>
  Effect.map(Effect.forEach([...new Set(accounts.flatMap(({ integration, integrationInstalled }) => (integrationInstalled ? [integration] : [])))], siteOf), (sites) => ({ accounts, sites: Object.fromEntries(sites.flat()) })),
);

const focusedAccount = () => document.activeElement?.closest("[data-account]")?.getAttribute("data-account") ?? null;

class ResumeAccount extends Command.Service<ResumeAccount>()("ownmcp/ResumeAccount", {
  args: { account: Schema.String, label: Schema.String },
  success: AccountsMessage,
}) {
  static readonly layer = this.toLayer(({ account, label }) =>
    Effect.map(inTurn(Effect.scoped(Effect.flatMap(engine, (client) => client["account resume"]({ account }))), resuming(label)), (done) =>
      "failure" in done ? AccountsMessage.FailedResume({ account, failure: done.failure }) : AccountsMessage.Resumed({ account, state: done.answer.state, focused: focusedAccount() }),
    ),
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

export const AccountsNoDeps = Html.component({
  name: "Accounts",
  props: Schema.Struct({ waiting: Schema.NullOr(Schema.String) }),
  model: Model,
  message: AccountsMessage,
}).make({
  init: () => ({ accounts: null, sites: {}, unread: null, refusal: null, pending: [] }),
  update: ($, message) => {
    const { accounts: before, sites: known, refusal, pending } = $.model;
    const listed = (accounts: AccountList["accounts"], focused: string | null, change: Partial<Model>) => {
      const evolved = $.evolve({ ...change, accounts });
      const row = accounts.find((held) => held.selector === focused && !isPaused(held));
      return row === undefined ? evolved : evolved.run(HtmlCommand.focus(Row.at(row.selector), () => AccountsMessage.FocusedRow()));
    };
    return AccountsMessage.match(message, {
      Read: ({ accounts, sites, focused }) =>
        listed(accounts, focused, { sites: { ...known, ...sites }, unread: null, refusal: accounts.some((held) => held.selector === refusal?.account && isPaused(held)) ? refusal : null }),
      Failed: ({ failure }) => $.evolve({ unread: failure }),
      ClickedResume: ({ account, label }) => (pending.includes(account) ? $ : $.evolve({ pending: [...pending, account], refusal: null }).run(ResumeAccount.make({ account, label }))),
      Resumed: ({ account, state, focused }) =>
        listed((before ?? []).map((held) => (held.selector === account ? { ...held, state } : held)), focused, { pending: pending.filter((selector) => selector !== account) }),
      FailedResume: ({ account, failure }) => $.evolve({ unread: null, refusal: { account, text: failure }, pending: pending.filter((selector) => selector !== account) }),
      FocusedRow: () => $,
    });
  },
  subscriptions: () => [
    Subscription.make(
      "accounts",
      rereading(list, places.accounts).pipe(Stream.map((read) => ("failure" in read ? AccountsMessage.Failed({ failure: read.failure }) : AccountsMessage.Read({ ...read.answer, focused: focusedAccount() })))),
    ),
  ],
  view: (h, { accounts, sites, unread, refusal, pending }) => {
    const { waiting } = h.props;
    return h.div.class("contents").children(
      accounts === null
        ? null
        : accounts.length === 0
          ? none(h)
          : h.ul.attr("role", "list").class("bg-background @container divide-y overflow-hidden rounded-[10px] border").children(
              accounts.map(({ selector, label, integration, integrationInstalled, state }) => {
                const site = integrationInstalled ? sites[integration] : undefined;
                return h.li.key(selector).attr("data-account", selector).class("relative flex min-h-16 items-center gap-3 px-4 py-2.5").children(
                  h.a
                    .ref(Row.at(selector))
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
                        h.div.class("flex shrink-0 @2xl:w-36").children(StateBadge(h, { state, integrationInstalled })),
                      ),
                    ),
                  h.div.class("flex shrink-0 justify-end @2xl:w-28").children(
                    state === "paused"
                      ? h.span.class("relative").children(
                          Button(h, { variant: "outline", size: "sm", props: { disabled: pending.includes(selector) || waiting !== null, focusableWhenDisabled: true }, onPress: AccountsMessage.ClickedResume({ account: selector, label }) })
                            .attr("aria-label", `Resume ${label}`)
                            .children("Resume"),
                        )
                      : null,
                  ),
                );
              }),
            ),
      waitingOrFailure(h, accounts === null ? waiting : null, unread ?? refusal?.text ?? null),
    );
  },
});

export const Accounts = AccountsNoDeps.pipe(Component.provide([ResumeAccount.layer]));
