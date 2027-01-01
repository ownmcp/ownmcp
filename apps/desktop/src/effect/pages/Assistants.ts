import { ClientRegistration } from "@ownmcp.dev/actions/registry";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Principal } from "@ownmcp.dev/contracts/grant";
import { Effect, Result, Schema, Stream, String as Text } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import type * as View from "effect/ui/View";
import { readAccess, stdio } from "../access/contract.ts";
import { readInTurn } from "../accounts.ts";
import { anyOf } from "../assistant-dialog.ts";
import { nameOf, offeredPrograms } from "../assistant-programs.ts";
import { SiteLogo, siteName, siteRuns, siteWord, UsedSite, usedSites } from "../assistant-sites.ts";
import { isListed, ListedProfile, readAssistants, SetupBadge, Standing, standingOf, useLine } from "../assistant-state.ts";
import { failureText, places } from "../catalog.ts";
import { Halted, halted } from "../halts.ts";
import { followHalts } from "../halts-run.ts";
import { ProgramLogo } from "../logo.ts";
import { afterRemoval, Older, OlderButton, OlderDialog, olderIn, toggled } from "../registration-older.ts";
import { readRegistrations, Removal, RemoveRegistrations, Unread } from "../registration-reads.ts";
import { unseen } from "../registration-seen.ts";
import { groupsOf, listLine, principalOf, signIns } from "../registration-state.ts";
import { LoadingLine, NeutralLogo, NewBadge, place, quoted, UnreadNotice } from "../registration-view.ts";
import { AppRoute } from "../routes.ts";
import { Button } from "../ui/button.ts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { ChevronRightIcon, PlusIcon } from "../ui/icons.ts";
import { Tooltip } from "../ui/tooltip.ts";
import { cn } from "../ui/utils.ts";
import { waitingOrFailure } from "./lines.ts";
import { rereading, rereadingAside, takingTurn } from "./reads.ts";

const reach = { sites: Schema.NullOr(Schema.Array(UsedSite)), unanswered: Schema.Boolean };

const Rows = Schema.Array(Schema.Struct({ profile: ListedProfile, standing: Standing, ...reach }));

type Rows = typeof Rows.Type;

const RemoteRows = Schema.Array(Schema.Struct({ registration: ClientRegistration, ...reach }));

const Remote = Schema.Union([Schema.Struct({ rows: RemoteRows }), Unread]);

type Remote = typeof Remote.Type;

const AssistantsMessage = UiSchema.TaggedEnum({
  Read: { rows: Rows, failure: Schema.NullOr(Schema.String), at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String), at: Schema.Number },
  ReadRemote: { remote: Remote, failure: Schema.NullOr(Schema.String), at: Schema.Number },
  FailedRemote: { failure: Schema.NullOr(Schema.String), at: Schema.Number },
  SawHalts: { halted: Halted },
  ChangedUnseen: { unseen: Schema.Array(Schema.String) },
  ChangedTip: { tip: Schema.String, open: Schema.Boolean },
  ClickedConnect: {},
  ClickedOlder: { name: Schema.String },
  ToggledOlder: { clientId: Schema.String },
  ClickedRemove: {},
  Removed: { removal: Removal },
  ClosesOlder: {},
  ClosedOlder: {},
  Focused: {},
});

const AssistantsEvents = UiSchema.TaggedEnum({
  Listed: { any: Schema.Boolean },
  AskedConnect: {},
});

export const connectLabel = "Connect assistant";

const isUnanswered = ({ _tag }: CatalogError) => _tag === "OutcomeUnknown" || _tag === "EngineStopped";

const reaching = <Item extends object>(items: ReadonlyArray<Item>, principalIn: (item: Item) => Principal | null) =>
  Effect.gen(function* () {
    const known = yield* Effect.result(readInTurn);
    const sitesOf = Effect.fnUntraced(function* (item: Item) {
      const principal = principalIn(item);
      if (principal === null) return null;
      const held = yield* Effect.fromResult(known);
      const { grant } = yield* readAccess(principal);
      return usedSites(grant, held);
    });
    const reads = yield* Effect.forEach(items, (item) => Effect.map(Effect.result(sitesOf(item)), (read) => ({ item, read })));
    const [failure = null] = reads.flatMap(({ read }) => (Result.isFailure(read) ? [failureText(read.failure, places.assistants)] : []));
    return { rows: reads.map(({ item, read }) => ({ ...item, sites: Result.isSuccess(read) ? read.success : null, unanswered: Result.isFailure(read) && isUnanswered(read.failure) })), failure };
  });

const list = Effect.gen(function* () {
  const { profiles, setup } = yield* readAssistants;
  const assistants = profiles.map((profile) => ({ profile, standing: standingOf(profile, setup) })).filter(({ profile, standing }) => isListed(profile, standing));
  return yield* reaching(assistants, ({ profile: { id, disconnected } }) => (disconnected === true ? null : stdio(id)));
});

const remoteList = Effect.gen(function* () {
  const read = yield* readRegistrations;
  if ("unread" in read) return { remote: read, failure: null };
  if (read.registrations.length === 0) return { remote: { rows: [] }, failure: null };
  const { rows, failure } = yield* takingTurn(reaching(read.registrations.map((registration) => ({ registration })), ({ registration }) => principalOf(registration)));
  return { remote: { rows }, failure };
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

const Entry = Html.ref("Assistants.entry", "a");

const idOf = (row: Rows[number] | (typeof RemoteRows.Type)[number]) => ("profile" in row ? row.profile.id : row.registration.clientId);

const withKept = <Row extends Rows[number] | (typeof RemoteRows.Type)[number]>(rows: ReadonlyArray<Row>, before: ReadonlyArray<Row>): ReadonlyArray<Row> =>
  rows.map((row) => (row.unanswered ? { ...row, sites: before.find((held) => idOf(held) === idOf(row))?.sites ?? null } : row));

const tipOf = (id: string, { integration }: UsedSite) => `${id}/${integration}`;

const remoteIn = (remote: Remote | null) => (remote !== null && "rows" in remote ? remote.rows : []);

const keptTip = (tip: string | null, rows: Rows, remote: Remote | null, halted: Halted) =>
  [...rows, ...remoteIn(remote)].some((row) => (row.sites ?? []).some((site) => !siteRuns(site, halted) && tipOf(idOf(row), site) === tip)) ? tip : null;

const fitting = (count: number, beside: number) => (count <= beside + 1 ? count : beside);

const isEmpty = (rows: Rows, remote: Remote | null) => rows.length === 0 && remote !== null && "rows" in remote && remote.rows.length === 0;

export const AssistantsNoDeps = Html.component({
  name: "Assistants",
  props: Schema.Struct({ waiting: Schema.NullOr(Schema.String), every: Schema.Number }),
  model: Schema.Struct({
    rows: Schema.NullOr(Rows),
    failure: Schema.NullOr(Schema.String),
    remote: Schema.NullOr(Remote),
    remoteFailure: Schema.NullOr(Schema.String),
    unseen: Schema.Array(Schema.String),
    halted: Halted,
    removals: Schema.Number,
    now: Schema.Number,
    tip: Schema.NullOr(Schema.String),
    older: Schema.NullOr(Older),
    asksOlder: Schema.Boolean,
  }),
  message: AssistantsMessage,
  events: AssistantsEvents,
}).make({
  init: () => ({ rows: null, failure: null, remote: null, remoteFailure: null, unseen: [], halted: {}, removals: 0, now: 0, tip: null, older: null, asksOlder: false }),
  update: ($, message) => {
    const { rows: listed, remote: others, tip: shownTip, older } = $.model;
    return AssistantsMessage.match(message, {
      Read: ({ rows: read, failure, at }) => {
        const rows = withKept(read, listed ?? []);
        const evolved = $.evolve({ rows, failure, now: at, tip: keptTip(shownTip, rows, others, $.model.halted) });
        return rows.length === 0 && others === null ? evolved : evolved.emit(AssistantsEvents.Listed({ any: !isEmpty(rows, others) }));
      },
      Failed: ({ failure, at }) => $.evolve({ failure, now: at }),
      ReadRemote: ({ remote: read, failure, at }) => {
        const remote = "rows" in read ? { rows: withKept(read.rows, remoteIn(others)) } : read;
        return $.evolve({ remote, remoteFailure: failure, now: at, tip: keptTip(shownTip, listed ?? [], remote, $.model.halted) }).emit(AssistantsEvents.Listed({ any: !isEmpty(listed ?? [], remote) }));
      },
      FailedRemote: ({ failure, at }) => {
        const evolved = $.evolve({ remoteFailure: failure, now: at });
        return failure === null ? evolved : evolved.emit(AssistantsEvents.Listed({ any: !isEmpty(listed ?? [], others) }));
      },
      SawHalts: ({ halted }) => $.evolve({ halted, tip: keptTip(shownTip, listed ?? [], others, halted) }),
      ChangedUnseen: ({ unseen }) => $.evolve({ unseen }),
      ChangedTip: ({ tip, open }) => (open ? $.evolve({ tip }) : tip === shownTip ? $.evolve({ tip: null }) : $),
      ClickedConnect: () => $.emit(AssistantsEvents.AskedConnect()),
      ClickedOlder: ({ name }) => {
        const group = groupsOf(remoteIn(others)).find((held) => held.name === name);
        return group === undefined ? $ : $.evolve({ older: olderIn(name, group.entries.map(({ registration }) => registration), $.model.now), asksOlder: true });
      },
      ToggledOlder: ({ clientId }) => (older === null || older.removing ? $ : $.evolve({ older: toggled(older, clientId) })),
      ClickedRemove: () =>
        older === null || older.removing || older.checked.length === 0
          ? $
          : $.evolve({ older: { ...older, removing: true, failure: null } }).run(RemoveRegistrations.make({ registrations: older.checked }).pipe(Command.map((removal) => AssistantsMessage.Removed({ removal })))),
      Removed: ({ removal }) =>
        $.evolve({
          remote: others === null || "unread" in others ? others : { rows: others.rows.filter(({ registration }) => !removal.removed.includes(registration.clientId)) },
          removals: $.model.removals + 1,
          older: older === null ? null : afterRemoval(older, removal),
          asksOlder: $.model.asksOlder && removal.error !== null,
        }),
      ClosesOlder: () => $.evolve({ asksOlder: false }),
      ClosedOlder: () => {
        const closed = $.evolve({ older: null });
        const group = groupsOf(remoteIn(others)).find(({ name }) => name === older?.name);
        const [first, ...rest] = group?.entries ?? [];
        return first === undefined || rest.length > 0 ? closed : closed.run(HtmlCommand.focus(Entry.at(first.registration.clientId), () => AssistantsMessage.Focused()));
      },
      Focused: () => $,
    });
  },
  subscriptions: ({ props: { every }, model: { rows, removals } }) => [
    Subscription.make("follow halts", followHalts),
    Subscription.make("halts", Stream.map(halted, (halted) => AssistantsMessage.SawHalts({ halted }))),
    Subscription.make("unseen", Stream.map(unseen, (unseen) => AssistantsMessage.ChangedUnseen({ unseen }))),
    Subscription.make(
      `profiles ${every}`,
      rereading(list, places.assistants, every).pipe(Stream.map((read) => ("failure" in read ? AssistantsMessage.Failed(read) : AssistantsMessage.Read({ ...read.answer, at: read.at })))),
    ),
    ...(rows === null
      ? []
      : [
          Subscription.make(
            `registrations ${removals}`,
            rereadingAside(remoteList, places.assistants).pipe(Stream.map((read) => ("failure" in read ? AssistantsMessage.FailedRemote(read) : AssistantsMessage.ReadRemote({ ...read.answer, at: read.at })))),
          ),
        ]),
  ],
  view: (h, model) => {
    const { rows, remote, now, older, halted } = model;
    const { waiting } = h.props;
    const icons = (id: string, sites: ReadonlyArray<UsedSite>, href: string) => {
      const narrow = fitting(sites.length, 5);
      const wide = fitting(sites.length, 10);
      const rest = (count: number, shown: string) => (count === 0 ? null : h.span.class(cn("text-muted-foreground text-sm leading-5 tabular-nums", shown)).children(`+${count}`));
      return [
        ...sites.slice(0, wide).map((site, index) => {
          const tip = tipOf(id, site);
          return h.span.key(site.integration).class(index < narrow ? "flex" : "hidden @2xl:flex").children(
            siteRuns(site, halted)
              ? h.span.class("pointer-events-none flex").attrs({ role: "img", "aria-label": siteName(site, halted) }).children(SiteLogo(h, site, halted))
              : Tooltip(h, {
                  key: tip,
                  open: model.tip === tip,
                  text: siteWord(site, halted),
                  trigger: h.a
                    .class("focus-visible:ring-ring/50 relative flex rounded-xs outline-none focus-visible:ring-3")
                    .attrs({ href, "aria-label": siteName(site, halted) })
                    .children(SiteLogo(h, site, halted)),
                  onOpenChange: (open) => AssistantsMessage.ChangedTip({ tip, open }),
                }),
          );
        }),
        rest(sites.length - narrow, "@2xl:hidden"),
        rest(sites.length - wide, "hidden @2xl:inline"),
      ];
    };
    const most = Math.max(0, ...[...(rows ?? []), ...remoteIn(remote)].map(({ sites }) => sites?.length ?? 0));
    const besides = cn(most > 4 || (rows ?? []).some(({ standing }) => standing === "needsSetup") ? "w-36" : "w-24", most > 8 ? "@2xl:w-65" : "@2xl:w-50");
    type Content = View.Content<typeof AssistantsMessage.Type>;
    type Shown = { readonly id: string; readonly href: string; readonly logo: Content; readonly name: Content | string; readonly mark?: Content; readonly line: string; readonly narrowLine?: string; readonly where: string; readonly sites: ReadonlyArray<UsedSite> | null; readonly badge?: Content };
    const entry = ({ id, href, logo, name, mark, line, narrowLine, where, sites, badge }: Shown) =>
      h.li.key(id).class("relative flex h-16 items-center gap-3 px-4").children(
        h.a
          .ref(Entry.at(id))
          .class("flex min-w-0 grow items-center gap-3 outline-none after:absolute after:inset-0 focus-visible:after:ring-3 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset")
          .attr("href", href)
          .children(
            logo,
            h.span.class("flex min-w-0 grow flex-col").children(
              h.span.class("flex min-w-0 items-center gap-2").children(h.span.class("truncate text-sm leading-5 font-medium").children(name), mark ?? null),
              h.span.class(cn("text-muted-foreground truncate text-sm leading-5", narrowLine !== undefined && "hidden @2xl:block")).children(line),
              narrowLine === undefined ? null : h.span.class("text-muted-foreground truncate text-sm leading-5 @2xl:hidden").children(narrowLine),
            ),
            h.span.class("text-muted-foreground hidden w-32 shrink-0 text-sm leading-5 @2xl:block").children(where),
          ),
        h.span.class(cn("flex shrink-0 items-center gap-2", besides)).children(
          ...(badge !== undefined ? [badge] : sites === null ? [] : sites.length === 0 ? [h.span.class("text-muted-foreground text-sm leading-5").children("No accounts")] : icons(id, sites, href)),
        ),
        h.span.class("flex size-8 shrink-0 items-center justify-center").children(Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4" })),
      );
    const local = (rows ?? []).map(({ profile, standing, sites }) =>
      entry({
        id: profile.id,
        href: AppRoute.Assistant.href({ params: { id: profile.id } }),
        logo: ProgramLogo(h, profile),
        name: nameOf(profile),
        line: useLine(profile, standing, now, null),
        where: "This device",
        sites,
        ...(standing === "needsSetup" ? { badge: SetupBadge(h) } : {}),
      }),
    );
    const others = groupsOf(remoteIn(remote)).flatMap(({ name, entries }) => [
      ...entries.map(({ registration, sites }) => {
        const line = listLine(registration, now);
        return entry({
          id: registration.clientId,
          href: AppRoute.Registration.href({ params: { registration: registration.clientId } }),
          logo: NeutralLogo(h),
          name: h.bdi.children(name),
          ...(model.unseen.includes(registration.clientId) ? { mark: NewBadge(h) } : {}),
          line,
          narrowLine: `${place}, ${Text.uncapitalize(line)}`,
          where: place,
          sites,
        });
      }),
      ...(entries.length === 1
        ? []
        : [
            h.li.key(`older ${name}`).class("flex min-h-12 items-center gap-3 py-2 pr-4 pl-17").children(
              h.p.class("text-muted-foreground min-w-0 grow text-sm leading-5 text-pretty wrap-anywhere").children(`${signIns(entries.length)} use the name `, quoted(h, name)),
              OlderButton(h, { name, onPress: AssistantsMessage.ClickedOlder({ name }) }),
            ),
          ]),
    ]);
    return h.div.class("contents").children(
      rows === null
        ? null
        : isEmpty(rows, remote)
          ? none(h, AssistantsMessage.ClickedConnect())
          : local.length + others.length === 0
            ? null
            : h.ul.key("assistants").attr("role", "list").class("bg-background @container divide-y overflow-hidden rounded-[10px] border").children(...local, ...others),
      rows !== null && remote === null && model.remoteFailure === null ? LoadingLine(h) : null,
      remote !== null && "unread" in remote ? UnreadNotice(h, { unread: remote.unread, waits: waiting !== null }) : null,
      waitingOrFailure(h, { loaded: rows !== null, waiting, failure: model.failure ?? model.remoteFailure }),
      OlderDialog(h, {
        older,
        open: model.asksOlder,
        onToggle: (clientId) => AssistantsMessage.ToggledOlder({ clientId }),
        onRemove: AssistantsMessage.ClickedRemove(),
        onClose: AssistantsMessage.ClosesOlder(),
        onClosed: AssistantsMessage.ClosedOlder(),
      }),
    );
  },
});

export const Assistants = AssistantsNoDeps.pipe(Component.provide([RemoveRegistrations.layer]));
