import { needWords } from "@ownmcp.dev/contracts/need";
import { CheckedStore } from "@ownmcp.dev/contracts/storage";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { known as knowns } from "../accounts.ts";
import { type ClockStyle, dayText, deviceClock, edgeBelow, groupsOf, isBelow, orderOf, type Place, timeText } from "../activity.ts";
import { activityCopy, aroundName } from "../activity-copy.ts";
import { Depth, Known, readActivity, type Row, settingsOf } from "../activity-reads.ts";
import { outOfDateText, restore, RestoreEnd, Undo } from "../activity-restore.ts";
import { places } from "../catalog.ts";
import { inNeed, type Known as Listed } from "../connecting.ts";
import { AtSignIcon, CirclePauseIcon, CirclePlayIcon, ClockIcon, HistoryIcon, LimitIcon, PlugIcon, RestoreIcon } from "../icons.ts";
import { Logo, ProgramLogo } from "../logo.ts";
import { AppRoute } from "../routes.ts";
import { namedIn } from "../sign-in.ts";
import { StoresNotice } from "../stores-notice.ts";
import { sharedStores } from "../stores-run.ts";
import { accountsOpen, statesOf } from "../stores.ts";
import { Button, buttonVariants } from "../ui/button.ts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon, type IconData } from "../ui/icon.ts";
import { ChevronDownIcon, ChevronUpIcon, SettingsIcon, UserIcon, XIcon } from "../ui/icons.ts";
import { cn } from "../ui/utils.ts";
import { besideData, failureLine, waitingOrFailure } from "./lines.ts";
import { rereading, takingTurn } from "./reads.ts";

const Edge = Schema.Struct({ time: Schema.Number, source: Schema.String, index: Schema.Number });

const Need = Schema.Struct({ account: Schema.String, title: Schema.String, label: Schema.String, several: Schema.Boolean, logo: Schema.NullOr(Schema.String) });

type Need = typeof Need.Type;

const ActivityMessage = UiSchema.TaggedEnum({
  Due: { at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String), at: Schema.Number },
  Read: { known: Known, at: Schema.Number },
  ClickedEarlier: {},
  Listed: { needs: Schema.Array(Need) },
  SawStores: { stores: Schema.NullOr(Schema.Array(CheckedStore)), at: Schema.Number },
  ClickedDetails: { key: Schema.String },
  ClickedRestore: { key: Schema.String, undo: Undo },
  Restored: { end: RestoreEnd, at: Schema.Number },
  Focused: {},
});

const Model = Schema.Struct({
  known: Schema.NullOr(Known),
  failure: Schema.NullOr(Schema.String),
  edges: Schema.Array(Edge),
  open: Schema.Array(Schema.String),
  now: Schema.Number,
  reading: Schema.Boolean,
  again: Schema.Boolean,
  earlier: Schema.Boolean,
  stores: Schema.NullOr(Schema.Array(CheckedStore)),
  needs: Schema.Array(Need),
  restoring: Schema.NullOr(Schema.Struct({ key: Schema.String, change: Schema.String })),
  end: Schema.NullOr(RestoreEnd),
  note: Schema.NullOr(Schema.Struct({ key: Schema.String, text: Schema.String, named: Schema.NullOr(Schema.String) })),
});

type Model = typeof Model.Type;

class ReadActivity extends Command.Service<ReadActivity>()("ownmcp/ReadActivity", {
  args: { depths: Schema.Record(Schema.String, Depth), further: Schema.NullOr(Schema.String), only: Schema.NullOr(Schema.String) },
  success: ActivityMessage,
}) {
  static readonly layer = this.toLayer((reach) => takingTurn(Effect.map(readActivity(reach), (known) => ActivityMessage.Read({ known, at: Date.now() }))));
}

class RestoreSetting extends Command.Service<RestoreSetting>()("ownmcp/RestoreSetting", { args: { undo: Undo }, success: ActivityMessage }) {
  static readonly layer = this.toLayer(({ undo }) => Effect.map(restore(undo), (end) => ActivityMessage.Restored({ end, at: Date.now() })));
}

const sourcesIn = (known: Known | null) => Object.entries(known?.sources ?? {}).map(([name, { entries, cursor }]) => ({ name, entries, more: cursor !== null }));

const depthsIn = (known: Known | null): Readonly<Record<string, Depth>> =>
  Object.fromEntries(
    Object.entries(known?.sources ?? {}).flatMap(([name, { entries }]) => {
      const last = entries.at(-1);
      return last === undefined ? [] : [[name, { count: entries.length, last: last.id }]];
    }),
  );

const joined = (before: Known | null, known: Known): Known => {
  if (before === null || known.unread.length === 0) return known;
  return { ...known, sources: { ...before.sources, ...known.sources }, accounts: { ...before.accounts, ...known.accounts }, sites: { ...before.sites, ...known.sites }, callers: { ...before.callers, ...known.callers } };
};

const keyOf = ({ source }: Place, { id }: Row) => `${source} ${id}`;

const Details = Html.ref("Activity.details", "button");

const icons: { readonly [K in Exclude<Row["kind"], "site">]: IconData } = { limit: LimitIcon, times: ClockIcon, restore: RestoreIcon, pause: CirclePauseIcon, resume: CirclePlayIcon, account: AtSignIcon, assistant: PlugIcon, device: SettingsIcon };

const iconOf = <Msg>(h: Html.H<Msg>, { kind, site }: Row, sites: Known["sites"]) => {
  const logo = site === null ? undefined : sites[site]?.logo;
  if (kind !== "site") return Icon(h, icons[kind], { class: "size-4" });
  return logo === undefined ? Icon(h, HistoryIcon, { class: "size-4" }) : Logo(h, logo, { class: "size-4" });
};

const accountText = ({ account }: Row, { accounts }: Known) => (account === null ? null : (accounts[account]?.label ?? activityCopy.goneAccount));

const severalOf = ({ accounts }: Known, { account }: Row) => {
  const integration = account === null ? undefined : accounts[account]?.integration;
  return integration !== undefined && Object.values(accounts).filter((held) => held.integration === integration).length > 1;
};

const factsOf = (row: Row, known: Known, clock: ClockStyle, now: number) => {
  const { facts } = activityCopy;
  const moment = (at: number) => `${dayText(at, now, clock)}, ${timeText(at, clock)}`;
  const ended = row.ended !== null && dayText(row.ended, now, clock) !== dayText(row.at, now, clock) ? moment(row.ended) : null;
  return ([[facts.account, accountText(row, known)], [facts.action, row.action === "" ? null : row.action], [facts.result, row.result], [facts.ended, ended]] as const).flatMap(([term, text]) => (text === null ? [] : [{ term, text }]));
};

const callerIn = ({ callers }: Known) => (caller: string) => callers[caller]?.name ?? activityCopy.you;

const noteOf = (row: Row, known: Known, { kind, text }: RestoreEnd, now: number) => {
  switch (kind) {
    case "changed": {
      const clock = deviceClock();
      const { text: said, caller } = outOfDateText(row, row.account === null ? [] : (known.sources[settingsOf(row.account)]?.entries ?? []), callerIn(known), (at) => activityCopy.outOfDate.moment(dayText(at, now, clock), timeText(at, clock)));
      return { text: said, named: caller === null ? null : (known.callers[caller]?.named ?? null) };
    }
    case "tooHigh":
      return { text: activityCopy.outOfDate.tooHigh, named: null };
    case "disconnected":
      return { text: activityCopy.outOfDate.disconnected, named: null };
    default:
      return text === null ? null : { text, named: null };
  }
};

const worded = <Msg>(h: Html.H<Msg>, text: string, named: string | null) => {
  const parts = aroundName(text, named);
  return parts === null ? [text] : [parts.before, h.bdi.children(parts.named), parts.after];
};

const undoIn = ({ accounts }: Known, { account, setting }: Row) => (account !== null && accounts[account]?.connected === true ? (setting?.undo ?? null) : null);

const chosen = <Msg>(h: Html.H<Msg>, known: Known, account: string, kept: boolean) => {
  const held = known.accounts[account];
  const gone = held === undefined && known.unread.length === 0;
  const site = held === undefined ? undefined : known.sites[held.integration];
  return [
    h.div.attr("data-part", "account").class("bg-muted flex h-8 max-w-full items-center gap-2 self-start rounded-full pr-1 pl-3 text-xs leading-4 font-medium").children(
      site === undefined ? Icon(h, AtSignIcon, { class: "size-3.5 shrink-0" }) : Logo(h, site.logo, { class: "size-3.5 shrink-0" }),
      h.span.class("min-w-0 truncate").children(held === undefined ? (gone ? activityCopy.removedAccount : activityCopy.oneAccount) : activityCopy.accountIs(site?.label ?? null, held.label)),
      h.a
        .class(cn(buttonVariants({ variant: "ghost-muted", size: "icon-xs" }), "rounded-full"))
        .attrs({ href: AppRoute.Activity.href(), "aria-label": activityCopy.everyAccount })
        .children(Icon(h, XIcon, { class: "size-3.5" })),
    ),
    gone ? h.p.class("text-muted-foreground text-sm").children(kept ? activityCopy.goneKept : activityCopy.goneText) : null,
  ];
};

const needsIn = (listed: Listed): ReadonlyArray<Need> =>
  inNeed(listed).map(({ selector, label, integration, state }) => {
    const { site, logo } = namedIn(listed, { integration, account: selector });
    return { account: selector, title: needWords[state](site).title, label, several: (listed.accounts ?? []).filter((held) => held.integration === integration).length > 1, logo };
  });

const needed = <Msg>(h: Html.H<Msg>, needs: ReadonlyArray<Need>, only: string | null) =>
  h.ul.attrs({ role: "list", "data-part": "needs" }).class("bg-background divide-y overflow-hidden rounded-[10px] border").children(
    needs.map(({ account, title, label, several, logo }) =>
      h.li.key(account).class("flex min-h-12 items-center gap-3 px-4 py-2 max-md:items-start max-md:py-3").children(
        h.span.class("flex min-h-5 shrink-0 items-center").children(logo === null ? Icon(h, AtSignIcon, { class: "size-4" }) : Logo(h, logo, { class: "size-4" })),
        h.div.class("flex min-h-8 min-w-0 grow items-center justify-between gap-3 max-md:min-h-5 max-md:flex-col max-md:items-start max-md:gap-1").children(
          h.div.class("min-w-0").children(
            h.p.class("text-sm leading-5 text-pretty wrap-break-word").children(title),
            only === null && several ? h.p.class("text-muted-foreground text-xs leading-4 wrap-break-word").children(label) : null,
          ),
          h.a
            .class(cn(buttonVariants({ variant: "outline", size: "sm" }), "max-md:mt-1"))
            .attrs({ href: AppRoute.Account.href({ params: { selector: account } }), "aria-label": activityCopy.openAccountOf(label) })
            .children(activityCopy.openAccount),
        ),
      ),
    ),
  );

const none = <Msg>(h: Html.H<Msg>) =>
  Empty(h, { class: "max-md:px-0" }).children(
    EmptyHeader(h).children(EmptyMedia(h, { variant: "icon" }).children(Icon(h, HistoryIcon)), EmptyTitle(h).children(activityCopy.empty.title), EmptyDescription(h).children(activityCopy.empty.text)),
  );

export const ActivityNoDeps = Html.component({
  name: "Activity",
  props: Schema.Struct({ waiting: Schema.NullOr(Schema.String), account: Schema.NullOr(Schema.String) }),
  model: Model,
  message: ActivityMessage,
}).make({
  init: () => ({ known: null, failure: null, edges: [], open: [], now: Date.now(), reading: false, again: false, earlier: false, stores: null, needs: [], restoring: null, end: null, note: null }),
  update: ($, message) => {
    const { model } = $;
    const read = (change: Partial<Model>, further: string | null = null) => $.evolve({ ...change, reading: true, again: false }).run(ReadActivity.make({ depths: depthsIn(model.known), further, only: $.props.account }));
    const due = (at: number, change: Partial<Model> = {}) => (model.reading ? $.evolve({ ...change, now: at, again: true }) : read({ ...change, now: at, failure: null }));
    return ActivityMessage.match(message, {
      Due: ({ at }) => due(at),
      Failed: ({ failure, at }) => $.evolve({ failure, now: at }),
      Read: ({ known, at }) => {
        const kept = joined(model.known, known);
        const order = orderOf(sourcesIn(kept));
        const pressed = model.again || model.end === null ? undefined : order.entries.find(({ entry, place }) => keyOf(place, entry) === model.restoring?.key);
        const said = pressed === undefined || model.end === null ? null : noteOf(pressed.entry, kept, model.end, at);
        const ended = model.again || model.end === null ? {} : { restoring: null, end: null, note: pressed === undefined || said === null ? null : { key: keyOf(pressed.place, pressed.entry), ...said } };
        const evolved = $.evolve({ known: kept, now: at, reading: model.again, again: false, earlier: false, failure: null, ...ended });
        const settled = model.again ? evolved.run(ReadActivity.make({ depths: depthsIn(kept), further: null, only: $.props.account })) : evolved;
        const restored = pressed === undefined || model.end?.kind === "changed" ? undefined : order.entries.find(({ entry }) => entry.setting?.reverses === model.restoring?.change);
        const moved = restored ?? (pressed !== undefined && undoIn(kept, pressed.entry) === null ? pressed : undefined);
        if (moved !== undefined) return settled.run(HtmlCommand.focus(Details.at(keyOf(moved.place, moved.entry)), () => ActivityMessage.Focused()));
        const edge = model.edges.at(-1);
        const first = !model.earlier || order.next !== null || edge === undefined ? undefined : order.entries.find(({ place }) => isBelow(place, edge));
        return first === undefined ? settled : settled.run(HtmlCommand.focus(Details.at(keyOf(first.place, first.entry)), () => ActivityMessage.Focused()));
      },
      ClickedEarlier: () => {
        const { entries, next } = orderOf(sourcesIn(model.known));
        const edge = edgeBelow(entries);
        if (next === null || edge === null || model.reading) return $;
        return read({ edges: model.known?.stuck === true ? model.edges : [...model.edges, edge], earlier: true }, next);
      },
      Listed: ({ needs }) => $.evolve({ needs }),
      SawStores: ({ stores, at }) => (stores === null || model.stores === null || statesOf(stores) === statesOf(model.stores) ? $.evolve({ stores }) : due(at, { stores })),
      ClickedDetails: ({ key }) => $.evolve({ open: model.open.includes(key) ? model.open.filter((held) => held !== key) : [...model.open, key] }),
      ClickedRestore: ({ key, undo }) => (model.restoring === null ? $.evolve({ restoring: { key, change: undo.change }, note: null }).run(RestoreSetting.make({ undo })) : $),
      Restored: ({ end, at }) => due(at, { end }),
      Focused: () => $,
    });
  },
  subscriptions: () => [
    Subscription.make("stores", Stream.map(sharedStores, ({ stores }) => ActivityMessage.SawStores({ stores, at: Date.now() }))),
    Subscription.make("needs", Stream.map(knowns, (listed) => ActivityMessage.Listed({ needs: needsIn(listed) }))),
    Subscription.make(
      "activity",
      rereading(Effect.void, places.account).pipe(Stream.map((due) => ("failure" in due ? ActivityMessage.Failed({ failure: due.failure, at: due.at }) : ActivityMessage.Due({ at: due.at })))),
    ),
  ],
  view: (h, { known, failure, edges, open, now, earlier, stores, needs, restoring, note }) => {
    const { waiting, account } = h.props;
    const connected = Object.entries(known?.accounts ?? {}).flatMap(([selector, account]) => (account.connected ? [{ selector, site: known?.sites[account.integration]?.label ?? null }] : []));
    const notice = StoresNotice(h, {
      key: "stores",
      props: { waits: waiting !== null, accounts: connected.map(({ selector }) => selector), sites: [...new Set(connected.flatMap(({ site }) => (site === null ? [] : [site])))], onAccount: false },
    });
    if (known === null) return h.div.class("contents").children(notice, waitingOrFailure(h, { loaded: false, waiting, failure }));
    const clock = deviceClock();
    const columns = clock.hourCycle === "h11" || clock.hourCycle === "h12" ? "grid-cols-[68px_16px_minmax(0,1fr)_24px]" : "grid-cols-[40px_16px_minmax(0,1fr)_24px]";
    const { entries, next } = orderOf(sourcesIn(known));
    const groups = groupsOf(entries, edges, (at) => dayText(at, now, clock));
    const keys = new Map(entries.map(({ entry, place }) => [entry, keyOf(place, entry)]));
    const since = known.since === null || next !== null ? null : activityCopy.since(dayText(known.since, now, clock));
    const urgent = needs.filter((need) => account === null || need.account === account);
    const lines = failure === null ? known.unread.filter(({ closed }) => !closed || accountsOpen(stores)).map(({ text }) => text) : [besideData(failure)];
    return h.div.class("contents").children(
      notice,
      ...(account === null ? [] : chosen(h, known, account, entries.length > 0)),
      ...lines.map((text) => failureLine(h, text)),
      urgent.length === 0 ? null : needed(h, urgent, account),
      entries.length === 0 && known.unread.length === 0 && since === null && (account === null || known.accounts[account] !== undefined) ? none(h) : null,
      ...groups.map(({ caller, day, entries: rows }) => {
        const assistant = known.callers[caller];
        return h.section.key(rows.map((row) => keys.get(row)).at(-1) ?? caller).attr("data-part", "group").class("flex flex-col gap-2").children(
          h.h2.class("text-muted-foreground flex items-center gap-2 text-xs leading-4 font-medium").children(
            assistant === undefined ? Icon(h, UserIcon, { class: "size-3.5" }) : ProgramLogo(h, assistant, { tile: "size-3.5 rounded-none bg-transparent", logo: "size-3.5 bg-muted-foreground" }),
            ...(assistant === undefined || assistant.named === null
              ? [`${assistant?.name ?? activityCopy.you}, ${day}`]
              : [h.span.class("flex min-w-0").children(h.span.class("truncate").children(...worded(h, assistant.name, assistant.named)), h.span.class("shrink-0 whitespace-pre").children(`, ${day}`))]),
          ),
          h.ul.attr("role", "list").class("bg-background divide-y overflow-hidden rounded-[10px] border").children(
            rows.map((row) => {
              const key = keys.get(row) ?? row.id;
              const shown = open.includes(key);
              const undo = undoIn(known, row);
              return h.li.key(key).attr("data-entry", key).class(`grid min-h-12 ${columns} content-center gap-x-3 px-4 py-2 max-md:py-3`).children(
                h.span.class("text-muted-foreground flex min-h-5 items-center self-center text-sm leading-5 whitespace-nowrap tabular-nums max-md:self-start").children(timeText(row.at, clock)),
                h.span.class("flex min-h-5 items-center self-center max-md:self-start").children(iconOf(h, row, known.sites)),
                h.div.class("flex min-h-8 min-w-0 items-center justify-between gap-3 max-md:min-h-5 max-md:flex-col max-md:items-start max-md:gap-1").children(
                  h.div.class("min-w-0").children(
                    h.p.class("text-sm leading-5 text-pretty wrap-break-word").children(...worded(h, row.sentence, row.named)),
                    account === null && severalOf(known, row) ? h.p.class("text-muted-foreground text-xs leading-4 wrap-break-word").children(accountText(row, known)) : null,
                    note?.key === key ? h.p.attr("role", "status").class("text-muted-foreground mt-1 text-xs leading-4 text-pretty wrap-break-word").children(...worded(h, note.text, note.named)) : null,
                  ),
                  row.word === null ? null : h.span.class("shrink-0 text-sm leading-5 font-medium whitespace-nowrap").children(row.word),
                  undo === null
                    ? null
                    : Button(h, { variant: "outline", size: "sm", props: { disabled: restoring !== null || waiting !== null, focusableWhenDisabled: true }, onPress: ActivityMessage.ClickedRestore({ key, undo }) })
                        .attr("aria-label", activityCopy.restoreOf(row.sentence))
                        .class("max-md:mt-1")
                        .children(activityCopy.restore),
                ),
                Button(h, { variant: "ghost-muted", size: "icon-xs", onPress: ActivityMessage.ClickedDetails({ key }) })
                  .ref(Details.at(key))
                  .attrs({ "aria-expanded": shown ? "true" : "false", "aria-label": activityCopy.details(row.sentence) })
                  .class("self-center max-md:self-start")
                  .children(Icon(h, shown ? ChevronUpIcon : ChevronDownIcon, { class: "size-4" })),
                shown
                  ? h.dl.class("col-span-2 col-start-3 mt-2 grid grid-cols-[56px_minmax(0,1fr)] gap-y-1 pb-1 text-xs leading-4").children(
                      factsOf(row, known, clock, now).flatMap(({ term, text }) => [
                        h.dt.class("text-muted-foreground").children(term),
                        h.dd.class(term === activityCopy.facts.action ? "font-mono wrap-break-word" : "text-pretty wrap-break-word").children(text),
                      ]),
                    )
                  : null,
              );
            }),
          ),
        );
      }),
      known.stuck ? failureLine(h, activityCopy.unreadEarlier) : null,
      next === null
        ? null
        : h.div.class("flex justify-center").children(
            Button(h, { variant: "outline", size: "sm", props: { disabled: earlier || waiting !== null, focusableWhenDisabled: true }, onPress: ActivityMessage.ClickedEarlier() }).children(activityCopy.earlier),
          ),
      since === null ? null : h.p.class("text-muted-foreground text-center text-xs leading-4 text-pretty").children(since),
    );
  },
});

export const Activity = ActivityNoDeps.pipe(Component.provide([ReadActivity.layer, RestoreSetting.layer]));
