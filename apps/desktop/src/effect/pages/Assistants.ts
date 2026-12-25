import { ClientProfile } from "@ownmcp/actions/registry";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { AccountState, type Grant } from "@ownmcp/contracts/grant";
import { defaultProfile } from "@ownmcp/contracts/profile";
import { DateTime, Effect, Result, Schema, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { usedAgo } from "$lib/used.ts";
import { engine } from "$lib/shell.ts";
import { readAccess, stdio } from "../access/contract.ts";
import { levelOf } from "../access/draft.ts";
import { firstOf, wordOf } from "../account-state.ts";
import { readInTurn } from "../accounts.ts";
import { failureText, places } from "../catalog.ts";
import { PlugIcon } from "../icons.ts";
import { Logo, nameOf, ProgramLogo } from "../logo.ts";
import { AppRoute } from "../routes.ts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { ChevronRightIcon } from "../ui/icons.ts";
import { Tooltip } from "../ui/tooltip.ts";
import { cn } from "../ui/utils.ts";
import { waitingOrFailure } from "./lines.ts";
import { rereading } from "./reads.ts";

const UsedSite = Schema.Struct({ integration: Schema.String, label: Schema.String, logo: Schema.NullOr(Schema.String), state: AccountState });

type UsedSite = typeof UsedSite.Type;

const Rows = Schema.Array(Schema.Struct({ profile: ClientProfile, sites: Schema.NullOr(Schema.Array(UsedSite)), unanswered: Schema.Boolean }));

type Rows = typeof Rows.Type;

const AssistantsMessage = UiSchema.TaggedEnum({
  Read: { rows: Rows, failure: Schema.NullOr(Schema.String), at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String), at: Schema.Number },
  ChangedTip: { tip: Schema.String, open: Schema.Boolean },
});

const listProfiles = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["client list"]({}), (answer) => answer.profiles.filter((profile) => profile.id !== defaultProfile || profile.usedAt !== undefined))));

const usedSites = (grant: Grant, { accounts, sites }: Effect.Success<typeof readInTurn>): ReadonlyArray<UsedSite> =>
  [...new Set(accounts.map(({ integration }) => integration))].flatMap((integration) => {
    const usable = accounts.filter((held) => held.integration === integration && levelOf(grant, { kind: "account", account: held.selector, integration }) !== "none");
    const state = firstOf(usable.map((held) => held.state));
    const site = sites.find((held) => held.integration === integration);
    return state === undefined ? [] : [{ integration, label: site?.label ?? integration, logo: site?.logo ?? null, state }];
  });

const isUnanswered = ({ _tag }: CatalogError) => _tag === "OutcomeUnknown" || _tag === "EngineStopped";

const list = Effect.gen(function* () {
  const profiles = yield* listProfiles;
  const known = yield* Effect.result(readInTurn);
  const sitesOf = Effect.fnUntraced(function* ({ id, disconnected }: ClientProfile) {
    if (disconnected === true) return null;
    const held = yield* Effect.fromResult(known);
    const { grant } = yield* readAccess(stdio(id));
    return usedSites(grant, held);
  });
  const reads = yield* Effect.forEach(profiles, (profile) => Effect.map(Effect.result(sitesOf(profile)), (read) => ({ profile, read })));
  const [failure = null] = reads.flatMap(({ read }) => (Result.isFailure(read) ? [failureText(read.failure, places.assistants)] : []));
  return { rows: reads.map(({ profile, read }) => ({ profile, sites: Result.isSuccess(read) ? read.success : null, unanswered: Result.isFailure(read) && isUnanswered(read.failure) })), failure };
});

const none = <Msg>(h: Html.H<Msg>) =>
  Empty(h).children(
    EmptyHeader(h).children(
      EmptyMedia(h, { variant: "icon" }).children(Icon(h, PlugIcon)),
      EmptyTitle(h).children("No assistants yet"),
      EmptyDescription(h).children("When you connect an assistant, it shows up here so you can see what it can do."),
    ),
  );

const lastUse = (profile: ClientProfile, now: number) => (profile.disconnected === true ? wordOf("disconnected") : usedAgo(profile.usedAt === undefined ? undefined : DateTime.toDateUtc(profile.usedAt), new Date(now)));

const withKept = (rows: Rows, before: Rows | null): Rows => rows.map((row) => (row.unanswered ? { ...row, sites: before?.find(({ profile }) => profile.id === row.profile.id)?.sites ?? null } : row));

export const useLine = (profile: ClientProfile, now: number, setup: string | null) => {
  const how = profile.id === defaultProfile ? "Set up by hand" : setup;
  return how === null ? lastUse(profile, now) : `${how}, ${lastUse(profile, now).toLowerCase()}`;
};

const tipOf = (profile: ClientProfile, { integration }: UsedSite) => `${profile.id}/${integration}`;

const fitting = (count: number, beside: number) => (count <= beside + 1 ? count : beside);

const siteLogo = <Msg>(h: Html.H<Msg>, { logo }: UsedSite, tone: string) => (logo === null ? h.span.class(cn("size-4 rounded-xs", tone)).attr("aria-hidden", "true") : Logo(h, logo, { class: cn("size-4", tone) }));

export const Assistants = Html.component({
  name: "Assistants",
  props: Schema.Struct({ waiting: Schema.NullOr(Schema.String) }),
  model: Schema.Struct({ rows: Schema.NullOr(Rows), failure: Schema.NullOr(Schema.String), now: Schema.Number, tip: Schema.NullOr(Schema.String) }),
  message: AssistantsMessage,
}).make({
  init: () => ({ rows: null, failure: null, now: 0, tip: null }),
  update: ($, message) =>
    AssistantsMessage.match(message, {
      Read: ({ rows: read, failure, at }) => {
        const rows = withKept(read, $.model.rows);
        const light = rows.flatMap(({ profile, sites }) => (sites ?? []).filter(({ state }) => state !== "active").map((site) => tipOf(profile, site)));
        return $.evolve({ rows, failure, now: at, tip: light.find((tip) => tip === $.model.tip) ?? null });
      },
      Failed: ({ failure, at }) => $.evolve({ failure, now: at }),
      ChangedTip: ({ tip, open }) => (open ? $.evolve({ tip }) : tip === $.model.tip ? $.evolve({ tip: null }) : $),
    }),
  subscriptions: () => [
    Subscription.make(
      "profiles",
      rereading(list, places.assistants).pipe(Stream.map((read) => ("failure" in read ? AssistantsMessage.Failed(read) : AssistantsMessage.Read({ ...read.answer, at: read.at })))),
    ),
  ],
  view: (h, model) => {
    const icons = (profile: ClientProfile, sites: ReadonlyArray<UsedSite>, href: string) => {
      const narrow = fitting(sites.length, 5);
      const wide = fitting(sites.length, 10);
      const rest = (count: number, shown: string) => (count === 0 ? null : h.span.class(cn("text-muted-foreground text-sm leading-5 tabular-nums", shown)).children(`+${count}`));
      return [
        ...sites.slice(0, wide).map((site, index) => {
          const tip = tipOf(profile, site);
          return h.span.key(site.integration).class(index < narrow ? "flex" : "hidden @2xl:flex").children(
            site.state === "active"
              ? h.span.class("pointer-events-none flex").attrs({ role: "img", "aria-label": site.label }).children(siteLogo(h, site, "bg-foreground"))
              : Tooltip(h, {
                  key: tip,
                  open: model.tip === tip,
                  text: wordOf(site.state),
                  trigger: h.a
                    .class("focus-visible:ring-ring/50 relative flex rounded-xs outline-none focus-visible:ring-3")
                    .attrs({ href, "aria-label": `${site.label}, ${wordOf(site.state).toLowerCase()}` })
                    .children(siteLogo(h, site, "bg-ring")),
                  onOpenChange: (open) => AssistantsMessage.ChangedTip({ tip, open }),
                }),
          );
        }),
        rest(sites.length - narrow, "@2xl:hidden"),
        rest(sites.length - wide, "hidden @2xl:inline"),
      ];
    };
    return h.div.class("contents").children(
      model.rows === null
        ? null
        : model.rows.length === 0
          ? none(h)
          : h.ul.attr("role", "list").class("bg-background @container divide-y overflow-hidden rounded-[10px] border").children(
              model.rows.map(({ profile, sites }) => {
                const href = AppRoute.Assistant.href({ params: { id: profile.id } });
                return h.li.key(profile.id).class("relative flex h-16 items-center gap-3 px-4").children(
                  h.a
                    .class("flex min-w-0 grow items-center gap-3 outline-none after:absolute after:inset-0 focus-visible:after:ring-3 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset")
                    .attr("href", href)
                    .children(
                      ProgramLogo(h, profile),
                      h.span.class("flex min-w-0 grow flex-col").children(
                        h.span.class("truncate text-sm leading-5 font-medium").children(nameOf(profile)),
                        h.span.class("text-muted-foreground truncate text-sm leading-5").children(useLine(profile, model.now, null)),
                      ),
                      h.span.class("text-muted-foreground hidden w-28 shrink-0 text-sm leading-5 @2xl:block").children("This device"),
                    ),
                  h.span.class("flex w-36 shrink-0 items-center gap-2 @2xl:w-65").children(
                    ...(sites === null ? [] : sites.length === 0 ? [h.span.class("text-muted-foreground text-sm leading-5").children("No accounts")] : icons(profile, sites, href)),
                  ),
                  h.span.class("flex size-8 shrink-0 items-center justify-center").children(Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4" })),
                );
              }),
            ),
      waitingOrFailure(h, model.rows === null ? h.props.waiting : null, model.failure),
    );
  },
});
