import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect, Result, Schema, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { readAccess, stdio } from "../access/contract.ts";
import { wordOf } from "../account-state.ts";
import { readInTurn } from "../accounts.ts";
import { anyOf } from "../assistant-dialog.ts";
import { nameOf, offeredPrograms } from "../assistant-programs.ts";
import { SiteLogo, UsedSite, usedSites } from "../assistant-sites.ts";
import { isListed, ListedProfile, readAssistants, SetupBadge, Standing, standingOf, useLine } from "../assistant-state.ts";
import { failureText, places } from "../catalog.ts";
import { ProgramLogo } from "../logo.ts";
import { AppRoute } from "../routes.ts";
import { Button } from "../ui/button.ts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { ChevronRightIcon, PlusIcon } from "../ui/icons.ts";
import { Tooltip } from "../ui/tooltip.ts";
import { cn } from "../ui/utils.ts";
import { waitingOrFailure } from "./lines.ts";
import { rereading } from "./reads.ts";

const Rows = Schema.Array(Schema.Struct({ profile: ListedProfile, standing: Standing, sites: Schema.NullOr(Schema.Array(UsedSite)), unanswered: Schema.Boolean }));

type Rows = typeof Rows.Type;

const AssistantsMessage = UiSchema.TaggedEnum({
  Read: { rows: Rows, failure: Schema.NullOr(Schema.String), at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String), at: Schema.Number },
  ChangedTip: { tip: Schema.String, open: Schema.Boolean },
  ClickedConnect: {},
});

const AssistantsEvents = UiSchema.TaggedEnum({
  Listed: { any: Schema.Boolean },
  AskedConnect: {},
});

export const connectLabel = "Connect assistant";

const isUnanswered = ({ _tag }: CatalogError) => _tag === "OutcomeUnknown" || _tag === "EngineStopped";

const list = Effect.gen(function* () {
  const { profiles, setup } = yield* readAssistants;
  const assistants = profiles.map((profile) => ({ profile, standing: standingOf(profile, setup) })).filter(({ profile, standing }) => isListed(profile, standing));
  const known = yield* Effect.result(readInTurn);
  const sitesOf = Effect.fnUntraced(function* ({ id, disconnected }: ListedProfile) {
    if (disconnected === true) return null;
    const held = yield* Effect.fromResult(known);
    const { grant } = yield* readAccess(stdio(id));
    return usedSites(grant, held);
  });
  const reads = yield* Effect.forEach(assistants, (assistant) => Effect.map(Effect.result(sitesOf(assistant.profile)), (read) => ({ ...assistant, read })));
  const [failure = null] = reads.flatMap(({ read }) => (Result.isFailure(read) ? [failureText(read.failure, places.assistants)] : []));
  return { rows: reads.map(({ profile, standing, read }) => ({ profile, standing, sites: Result.isSuccess(read) ? read.success : null, unanswered: Result.isFailure(read) && isUnanswered(read.failure) })), failure };
});

const none = <Msg>(h: Html.H<Msg>, onConnect: NoInfer<Msg>) =>
  Empty(h, { class: "max-md:px-0" }).children(
    EmptyHeader(h).children(
      EmptyMedia(h, { class: "gap-2" }).children(offeredPrograms.map(({ id }) => ProgramLogo(h, { id }))),
      EmptyTitle(h).children("Connect your first assistant"),
      EmptyDescription(h).children(`Add OwnMCP to ${anyOf(offeredPrograms.map(({ name }) => name))}. Your AI assistant can then work with your accounts.`),
    ),
    Button(h, { size: "sm", onPress: onConnect }).attr("aria-haspopup", "dialog").children(Icon(h, PlusIcon), connectLabel),
  );

const withKept = (rows: Rows, before: Rows | null): Rows => rows.map((row) => (row.unanswered ? { ...row, sites: before?.find(({ profile }) => profile.id === row.profile.id)?.sites ?? null } : row));

const tipOf = (profile: ListedProfile, { integration }: UsedSite) => `${profile.id}/${integration}`;

const fitting = (count: number, beside: number) => (count <= beside + 1 ? count : beside);

export const Assistants = Html.component({
  name: "Assistants",
  props: Schema.Struct({ waiting: Schema.NullOr(Schema.String), every: Schema.Number }),
  model: Schema.Struct({ rows: Schema.NullOr(Rows), failure: Schema.NullOr(Schema.String), now: Schema.Number, tip: Schema.NullOr(Schema.String) }),
  message: AssistantsMessage,
  events: AssistantsEvents,
}).make({
  init: () => ({ rows: null, failure: null, now: 0, tip: null }),
  update: ($, message) =>
    AssistantsMessage.match(message, {
      Read: ({ rows: read, failure, at }) => {
        const rows = withKept(read, $.model.rows);
        const light = rows.flatMap(({ profile, sites }) => (sites ?? []).filter(({ state }) => state !== "active").map((site) => tipOf(profile, site)));
        return $.evolve({ rows, failure, now: at, tip: light.find((tip) => tip === $.model.tip) ?? null }).emit(AssistantsEvents.Listed({ any: rows.length > 0 }));
      },
      Failed: ({ failure, at }) => $.evolve({ failure, now: at }),
      ChangedTip: ({ tip, open }) => (open ? $.evolve({ tip }) : tip === $.model.tip ? $.evolve({ tip: null }) : $),
      ClickedConnect: () => $.emit(AssistantsEvents.AskedConnect()),
    }),
  subscriptions: ({ props: { every } }) => [
    Subscription.make(
      `profiles ${every}`,
      rereading(list, places.assistants, every).pipe(Stream.map((read) => ("failure" in read ? AssistantsMessage.Failed(read) : AssistantsMessage.Read({ ...read.answer, at: read.at })))),
    ),
  ],
  view: (h, model) => {
    const icons = (profile: ListedProfile, sites: ReadonlyArray<UsedSite>, href: string) => {
      const narrow = fitting(sites.length, 5);
      const wide = fitting(sites.length, 10);
      const rest = (count: number, shown: string) => (count === 0 ? null : h.span.class(cn("text-muted-foreground text-sm leading-5 tabular-nums", shown)).children(`+${count}`));
      return [
        ...sites.slice(0, wide).map((site, index) => {
          const tip = tipOf(profile, site);
          return h.span.key(site.integration).class(index < narrow ? "flex" : "hidden @2xl:flex").children(
            site.state === "active"
              ? h.span.class("pointer-events-none flex").attrs({ role: "img", "aria-label": site.label }).children(SiteLogo(h, site))
              : Tooltip(h, {
                  key: tip,
                  open: model.tip === tip,
                  text: wordOf(site.state),
                  trigger: h.a
                    .class("focus-visible:ring-ring/50 relative flex rounded-xs outline-none focus-visible:ring-3")
                    .attrs({ href, "aria-label": `${site.label}, ${wordOf(site.state).toLowerCase()}` })
                    .children(SiteLogo(h, site)),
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
          ? none(h, AssistantsMessage.ClickedConnect())
          : h.ul.attr("role", "list").class("bg-background @container divide-y overflow-hidden rounded-[10px] border").children(
              model.rows.map(({ profile, standing, sites }) => {
                const href = AppRoute.Assistant.href({ params: { id: profile.id } });
                return h.li.key(profile.id).class("relative flex h-16 items-center gap-3 px-4").children(
                  h.a
                    .class("flex min-w-0 grow items-center gap-3 outline-none after:absolute after:inset-0 focus-visible:after:ring-3 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset")
                    .attr("href", href)
                    .children(
                      ProgramLogo(h, profile),
                      h.span.class("flex min-w-0 grow flex-col").children(
                        h.span.class("truncate text-sm leading-5 font-medium").children(nameOf(profile)),
                        h.span.class("text-muted-foreground truncate text-sm leading-5").children(useLine(profile, standing, model.now, null)),
                      ),
                      h.span.class("text-muted-foreground hidden w-28 shrink-0 text-sm leading-5 @2xl:block").children("This device"),
                    ),
                  h.span.class("flex w-36 shrink-0 items-center gap-2 @2xl:w-65").children(
                    ...(standing === "needsSetup" ? [SetupBadge(h)] : sites === null ? [] : sites.length === 0 ? [h.span.class("text-muted-foreground text-sm leading-5").children("No accounts")] : icons(profile, sites, href)),
                  ),
                  h.span.class("flex size-8 shrink-0 items-center justify-center").children(Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4" })),
                );
              }),
            ),
      waitingOrFailure(h, { loaded: model.rows !== null, waiting: h.props.waiting, failure: model.failure }),
    );
  },
});
