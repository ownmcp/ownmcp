import { UsedLimit } from "@ownmcp.dev/contracts/storage";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { mac, windows, YourKeyStore } from "$lib/platform.ts";
import { engine } from "$lib/shell.ts";
import { places } from "./catalog.ts";
import { newestLink, reachedNote } from "./integration-copy.ts";
import { readLimits } from "./limits.ts";
import { LockedNotice, Notice as PlainNotice, TryAgain } from "./locked.ts";
import { failureLine } from "./pages/lines.ts";
import { rereading } from "./pages/reads.ts";
import { PlaceName, Reached, ReachPlace } from "./places.ts";
import { assistantsUnloaded } from "./registration-words.ts";
import { dailySpentUntil, dataOf, journalIsNew, LostStore, type Notice, noticeOf, ownLimitsGone, sameLost, signInAgain, startedOf, stateOf, type Stores, subjectOf, usedText } from "./stores.ts";
import { followStores, RenewStores, Shared, sharedStores, tryStores } from "./stores-run.ts";
import { Button } from "./ui/button.ts";
import { DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, Dialog, type DialogParts, DialogTitle } from "./ui/dialog.ts";
import { InfoIcon } from "./ui/icons.ts";
import { NewestButton } from "./ways.ts";

const copy = {
  close: "Close",
  cancel: "Cancel",
  start: (count: number) => (count > 1 ? "Start without them" : "Start without it"),
  second: "A message that was already sent can be sent a second time.",
  lost: "Lost",
  limits: "Limits",
  then: "Then",
  stays: "Stays",
};

const facts = {
  journal: {
    missing: "If you moved the file, put it back instead. Then you keep everything. An older copy does not know what was sent after it.",
    key: "Nothing can open the old record without its key. OwnMCP puts it aside and deletes nothing.",
    damaged: "OwnMCP cannot read the old record. It puts the record aside and deletes nothing.",
    title: "Start with a new record?",
    lost: "The record of sent messages and used limits. OwnMCP also reads your messages and profiles from the sites again.",
    stays: "Your accounts, the limits you set and your active times.",
  },
  settings: {
    missing: "If you moved the file or have a backup, put it back instead. Then you keep your limits and active times.",
    key: "Nothing can open the old settings without their key. OwnMCP puts them aside and deletes nothing.",
    damaged: "OwnMCP cannot read the old settings. It puts them aside and deletes nothing.",
    title: "Start with new settings?",
    lost: "The limits you set, your active times and closed days, and their earlier values.",
    stays: "Your accounts, saved messages and the count of used limits.",
  },
  both: {
    missing: "If you moved the files, put them back instead. Then you keep everything. Older copies do not know what was sent after them.",
    key: "Nothing can open the old files without their keys. OwnMCP puts them aside and deletes nothing.",
    damaged: "OwnMCP cannot open the old files. It puts them aside and deletes nothing.",
    title: "Start with new files?",
    lost: "The record of sent messages and used limits, the limits you set, your active times and closed days.",
    stays: "Your accounts.",
  },
  registrations: {
    missing: "If you moved the file, put it back instead. Then these assistants stay signed in. With an older copy, assistants that you removed since then have access again.",
    key: "Nothing can open the old file without its key. OwnMCP puts it aside and deletes nothing.",
    damaged: "OwnMCP cannot read the old file. It puts the file aside and deletes nothing.",
    title: "Start with a new list of assistants?",
    lost: "The sign-ins and the rights of the assistants on your private network.",
    stays: "Your accounts, your limits and the assistants on this device.",
  },
};

const effects = {
  journal: { limits: true, then: null, sentTwice: true },
  settings: { limits: false, then: ownLimitsGone, sentTwice: false },
  both: { limits: true, then: ownLimitsGone, sentTwice: true },
  registrations: { limits: false, then: `${signInAgain} It can then read and write until you change it under Assistants.`, sentTwice: false },
} as const;

type Step = { readonly text: string; readonly after?: string };

const steps = {
  open: mac
    ? "In Finder, choose Go, then Go to Folder, and paste this path. Then open the selected file."
    : windows
      ? "Press Windows and R together, and paste this path:"
      : "In your file manager, press Ctrl and L together, and paste this path. Then open the file.",
  quit: `Quit OwnMCP from its ${mac ? "menu bar" : "tray"} icon.`,
  guide: "Open the guide",
  unopened: "The guide did not open.",
  copy: "Copy path",
  copied: "Copied",
  uncopied: "Copying did not work. Select the path and copy it yourself.",
};

const openGuide: Step = { text: "Open the guide.", after: 'Go to the part "If an entry is not a key".' };

const damaged = {
  button: "Show how",
  about: `${YourKeyStore} has more entries of OwnMCP, and they look alike. Each of them opens a part of your data.`,
  ...(mac
    ? {
        title: (count: number) => (count > 1 ? "Ask us about the damaged entries" : "Ask us about the damaged entry"),
        only: () => "Remove nothing.",
        exactly: () => "Remove nothing and ask us first, as the guide shows.",
        steps: (count: number, data: string): ReadonlyArray<Step> => [openGuide, { text: `Ask us about the ${count > 1 ? "entries" : "entry"} for ${data}, as the guide shows.` }],
      }
    : {
        title: (count: number) => (count > 1 ? "Remove the damaged entries" : "Remove the damaged entry"),
        only: (count: number) => (count > 1 ? "Remove only these entries." : "Remove only this one entry."),
        exactly: (count: number) => `Remove exactly ${count > 1 ? "these entries" : "this entry"}, as the guide shows.`,
        steps: (count: number, data: string): ReadonlyArray<Step> => [
          openGuide,
          { text: steps.quit },
          { text: `Remove the ${count > 1 ? "entries" : "entry"} for ${data}, as the guide shows.` },
          { text: "Open OwnMCP again. It then shows you how to go on." },
        ],
      }),
};

const fresh = {
  button: "Start fresh",
  title: "Start fresh?",
  about: "OwnMCP then works like a new installation.",
  lost: "Your accounts in OwnMCP, saved messages, your limits and active times, the rights of your assistants, and the record of sent messages and used limits.",
  stays: (sites: ReadonlyArray<string>) => `Everything on ${sites.length === 1 ? sites[0] : "the sites"}. Your old data stays on your device.`,
  steps: (guided: boolean): ReadonlyArray<Step> => [
    ...(guided ? [{ text: "Open the guide first." }] : []),
    { text: steps.quit },
    { text: guided ? "Move its data folder away, as the guide shows." : "Move its data folder away. The folder is named dev.ownmcp.desktop." },
    { text: "Open OwnMCP. Add your accounts and connect your assistants again.", after: "Each assistant can then read and write until you change it under Assistants." },
  ],
};

const Asking = Schema.Struct({ way: Schema.Literals(["without", "fresh", "remove"]), lost: Schema.Array(LostStore) });

type Asking = typeof Asking.Type;

const StoresMessage = UiSchema.TaggedEnum({
  Saw: { shared: Shared, at: Schema.Number, focused: Schema.Boolean },
  ReadSpent: { until: Schema.NullOr(Schema.Number) },
  ReadUsed: { limits: Schema.Array(UsedLimit) },
  ReadGuide: { path: Schema.NullOr(Schema.String) },
  ClickedAgain: {},
  Checked: {},
  ClickedWay: { asking: Asking },
  Dismissed: {},
  Confirmed: { lost: Schema.Array(LostStore) },
  ClickedPlace: { place: PlaceName, address: Schema.String },
  ReachedPlace: { reached: Reached },
  Focused: {},
});

class CheckStores extends Command.Service<CheckStores>()("ownmcp/CheckStores", { args: {}, success: StoresMessage }) {
  static readonly layer = this.toLayer(() => Effect.as(tryStores, StoresMessage.Checked()));
}

const Place = Html.ref("Stores.place", "div");

const part = "stores";

const isFocused = () => document.activeElement?.closest(`[data-part=${part}]`) != null;

const readUsed = Effect.scoped(Effect.flatMap(engine, (client) => client["storage renew"]({}))).pipe(
  Effect.map(({ usedLimits }) => usedLimits),
  Effect.orElseSucceed(() => []),
);

const readGuide = Effect.scoped(Effect.flatMap(engine, (client) => client["status show"]({}))).pipe(
  Effect.map(({ guides }) => guides?.startFresh ?? null),
  Effect.orElseSucceed(() => null),
);

const readSpent = (accounts: ReadonlyArray<string>) => Effect.map(Effect.forEach(accounts, readLimits), (limits) => dailySpentUntil(limits.flat()));

const isOffered = (asking: Asking | null, stores: Stores | null) => {
  const notice = noticeOf(stores);
  return asking !== null && notice?.way === asking.way && sameLost(asking.lost, notice.lost);
};

const isGuided = (notice: Notice | null) => notice?.way === "fresh" || notice?.way === "remove";

const buttonsOf = (stores: Stores | null) => {
  const notice = noticeOf(stores);
  return `${notice?.way ?? ""} ${notice?.again ?? false}`;
};

const factList = <Msg>(h: Html.H<Msg>, rows: ReadonlyArray<readonly [string, string]>) =>
  h.dl.class("grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 leading-5").children(rows.flatMap(([term, text]) => [h.dt.key(term).class("font-medium").children(term), h.dd.key(`${term} text`).class("text-muted-foreground text-pretty").children(text)]));

const bold = <Msg>(h: Html.H<Msg>, text: string) => h.p.class("leading-5 font-medium text-pretty").children(text);

const WithoutContent = <Msg>(h: Html.H<Msg>, dialog: DialogParts, { lost, used, waits, onStart }: { readonly lost: ReadonlyArray<LostStore>; readonly used: string; readonly waits: boolean; readonly onStart: NoInfer<Msg> }) => {
  const subject = subjectOf(lost);
  if (subject === "register") return null;
  const state = stateOf(lost);
  const told = facts[subject];
  const { limits, then, sentTwice } = effects[subject];
  const title = state !== "missing" ? told.title : `Start without the missing ${lost.length > 1 ? "files" : "file"}?`;
  const about = state === "missing" ? told.missing : state === "key_missing" ? told.key : told.damaged;
  return DialogContent(
    h,
    dialog,
    { closeLabel: copy.close },
    DialogHeader(h).class("pr-6").children(DialogTitle(h, dialog).class("leading-5").children(title), DialogDescription(h, dialog).class("leading-5 text-pretty").children(about)),
    DialogBody(
      h,
      { key: "facts", label: title },
      factList(h, [[copy.lost, told.lost], ...(limits ? [[copy.limits, used] as const] : []), ...(then === null ? [] : [[copy.then, then] as const]), [copy.stays, told.stays]]),
    ),
    h.div.class("contents").children(sentTwice ? bold(h, copy.second) : null),
    DialogFooter(h).children(
      Button(h, { variant: "outline", size: "sm", element: dialog.close(h.button) }).children(copy.cancel),
      Button(h, { size: "sm", props: { disabled: waits, focusableWhenDisabled: true }, onPress: onStart }).children(copy.start(lost.length)),
    ),
  );
};

const foldersOf = (path: string) => path.match(/[^\\/]*[\\/]|[^\\/]+$/gu) ?? [];

const GuidedContent = <Msg>(
  h: Html.H<Msg>,
  dialog: DialogParts,
  { asking: { way, lost }, sites, guide, reached, onGuide }: { readonly asking: Asking; readonly sites: ReadonlyArray<string>; readonly guide: string | null; readonly reached: Reached; readonly onGuide: (path: string) => NoInfer<Msg> },
) => {
  const removes = way === "remove";
  const title = removes ? damaged.title(lost.length) : fresh.title;
  const byHand = (at: number) => guide !== null && at === 0 && reached !== null;
  const listed = removes ? damaged.steps(lost.length, dataOf(lost)) : fresh.steps(guide !== null);
  return DialogContent(
    h,
    dialog,
    { closeLabel: copy.close },
    DialogHeader(h).class("pr-6").children(DialogTitle(h, dialog).class("leading-5").children(title), DialogDescription(h, dialog).class("leading-5 text-pretty").children(removes ? damaged.about : fresh.about)),
    DialogBody(
      h,
      { key: "facts", label: title },
      h.div.class("flex flex-col gap-6").children(
        removes
          ? null
          : factList(h, [
              [copy.lost, fresh.lost],
              [copy.stays, fresh.stays(sites)],
            ]),
        bold(h, removes ? damaged.only(lost.length) : copy.second),
        h.ol.attr("role", "list").class("flex flex-col gap-2.5 leading-5").children(
          listed.map(({ text, after }, at) =>
            h.li.key(text).class("grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2").children(
              h.span.class("font-medium tabular-nums").children(`${at + 1}.`),
              h.div.class("text-muted-foreground flex min-w-0 flex-col gap-2").children(
                h.p.class("text-pretty").children(byHand(at) ? `${text} ${steps.open}` : text),
                guide === null || !byHand(at) ? null : h.p.attr("data-slot", "guide-path").class("selectable bg-muted text-foreground rounded-md px-2.5 py-2 text-xs leading-4 wrap-anywhere").children(...foldersOf(guide).flatMap((folder) => [folder, h.wbr])),
                guide === null || at > 0 ? null : h.p.attr("role", "status").class(reached === "unopened" || reached === "uncopied" ? "text-xs leading-4" : "sr-only").children(reached === null ? null : steps[reached]),
                after === undefined ? null : h.p.class("text-foreground text-pretty").children(after),
              ),
            ),
          ),
        ),
      ),
    ),
    DialogFooter(h).children(
      Button(h, { variant: "outline", size: "sm", element: dialog.close(h.button) }).children(copy.close),
      guide === null ? null : Button(h, { size: "sm", onPress: onGuide(guide) }).children(reached === null ? steps.guide : reached === "copied" ? steps.copied : steps.copy),
    ),
  );
};

export const StoresNoticeNoDeps = Html.component({
  name: "StoresNotice",
  props: Schema.Struct({ waits: Schema.Boolean, accounts: Schema.Array(Schema.String), sites: Schema.Array(Schema.String), onAccount: Schema.Boolean, hidesAssistants: Schema.optionalKey(Schema.Boolean) }),
  model: Schema.Struct({
    ...Shared.fields,
    now: Schema.Number,
    trying: Schema.Boolean,
    asking: Schema.NullOr(Asking),
    open: Schema.Boolean,
    used: Schema.Array(UsedLimit),
    guide: Schema.NullOr(Schema.String),
    reached: Reached,
    spent: Schema.NullOr(Schema.Number),
  }),
  message: StoresMessage,
}).make({
  init: () => ({ stores: null, renewing: false, failure: null, now: Date.now(), trying: false, asking: null, open: false, used: [], guide: null, reached: null, spent: null }),
  update: ($, message) => {
    const { stores: before, renewing, trying, asking, open } = $.model;
    const busy = renewing || trying || $.props.waits;
    return StoresMessage.match(message, {
      Saw: ({ shared, at, focused }) => {
        const evolved = $.evolve({ ...shared, now: at, open: open && isOffered(asking, shared.stores) });
        return focused && buttonsOf(before) !== buttonsOf(shared.stores) ? evolved.run(HtmlCommand.focus(Place, () => StoresMessage.Focused())) : evolved;
      },
      ReadSpent: ({ until }) => $.evolve({ spent: until }),
      ReadUsed: ({ limits }) => $.evolve({ used: limits }),
      ReadGuide: ({ path }) => $.evolve({ guide: path }),
      ClickedAgain: () => (busy ? $ : $.evolve({ trying: true }).run(CheckStores.make({}))),
      Checked: () => $.evolve({ trying: false }),
      ClickedWay: ({ asking }) => (busy || !isOffered(asking, before) ? $ : $.evolve({ asking, open: true, used: [], reached: null })),
      Dismissed: () => $.evolve({ open: false }),
      Confirmed: ({ lost }) => (busy || !open || asking?.way !== "without" || !sameLost(asking.lost, lost) ? $ : $.evolve({ open: false }).run(RenewStores.make({ lost }).pipe(Command.asNoop))),
      ClickedPlace: ({ place, address }) => $.run(ReachPlace.make({ place, address, reached: $.model.reached }).pipe(Command.map((reached) => StoresMessage.ReachedPlace({ reached })))),
      ReachedPlace: ({ reached }) => $.evolve({ reached }),
      Focused: () => $,
    });
  },
  subscriptions: ({ props: { accounts }, model: { stores, asking, open, now } }) => [
    Subscription.make("check", followStores),
    Subscription.make("stores", Stream.map(sharedStores, (shared) => StoresMessage.Saw({ shared, at: Date.now(), focused: isFocused() }))),
    ...(isGuided(noticeOf(stores)) ? [Subscription.make("guide", Stream.map(Stream.fromEffect(readGuide), (path) => StoresMessage.ReadGuide({ path })))] : []),
    ...(open && asking?.way === "without" && asking.lost.some(({ store }) => store === "journal") ? [Subscription.make("used", Stream.map(Stream.fromEffect(readUsed), (limits) => StoresMessage.ReadUsed({ limits })))] : []),
    ...(noticeOf(stores) === null && journalIsNew(stores, now) && accounts.length > 0
      ? [
          Subscription.make(
            `spent ${accounts.join(" ")}`,
            rereading(readSpent(accounts), places.account).pipe(Stream.flatMap((read) => ("failure" in read ? Stream.empty : Stream.succeed(StoresMessage.ReadSpent({ until: read.answer }))))),
          ),
        ]
      : []),
  ],
  view: (h, { stores, renewing, failure, now, trying, asking, open, used, guide, reached, spent }) => {
    const { waits, sites, onAccount, hidesAssistants = false } = h.props;
    const notice = noticeOf(stores);
    const started = notice === null ? startedOf(stores, { now, spent, onAccount }) : null;
    const disabled = renewing || trying || waits;
    return Dialog(h, {
      key: "stores",
      open,
      onClose: StoresMessage.Dismissed(),
      view: (dialog) => {
        const place = h.div.key("place").ref(Place).attrs({ "data-part": part, tabindex: "-1" }).class(notice === null && started === null && failure === null ? "absolute" : "flex flex-col gap-2 outline-none");
        const told = (notice?.way === asking?.way ? place : dialog.finalFocus(place)).children(
          notice === null
            ? null
            : LockedNotice(h, { text: notice.way === "remove" && guide !== null ? `${notice.text} ${damaged.exactly(notice.lost.length)}` : notice.way === "newest" && reached !== null ? `${notice.text} ${reachedNote(reached)}` : notice.text })(
                notice.way === null || (notice.way === "remove" && guide === null)
                  ? null
                  : notice.way === "newest"
                  ? NewestButton(h, { reached, onPress: StoresMessage.ClickedPlace({ place: "newestVersion", address: newestLink }) }).key("newest")
                  : Button(h, {
                      variant: "outline",
                      size: "sm",
                      props: { disabled, focusableWhenDisabled: true },
                      onPress: StoresMessage.ClickedWay({ asking: { way: notice.way, lost: notice.lost } }),
                    }).key(notice.way).children(notice.way === "without" ? copy.start(notice.lost.length) : notice.way === "fresh" ? fresh.button : damaged.button),
                notice.again ? TryAgain(h, { trying: disabled, onPress: StoresMessage.ClickedAgain() }).key("again") : null,
              ).key("notice"),
          started === null
            ? null
            : PlainNotice(h, { role: "status", icon: InfoIcon, title: started.title, text: started.text }).key("started"),
          failure === null ? null : failureLine(h, failure).key("failure"),
        );
        return h.div.class("contents").children(
          told,
          hidesAssistants && notice?.about.includes("registrations") !== true ? h.p.key("hidden").attr("role", "status").class("text-muted-foreground text-sm").children(assistantsUnloaded) : null,
          asking === null
            ? null
            : asking.way === "without"
              ? WithoutContent(h, dialog, { lost: asking.lost, used: usedText(used, now), waits: disabled, onStart: StoresMessage.Confirmed({ lost: asking.lost }) })
              : GuidedContent(h, dialog, { asking, sites, guide, reached, onGuide: (path) => StoresMessage.ClickedPlace({ place: "freshStartGuide", address: path }) }),
        );
      },
    });
  },
});

export const StoresNotice = StoresNoticeNoDeps.pipe(Component.provide([CheckStores.layer, RenewStores.layer]));
