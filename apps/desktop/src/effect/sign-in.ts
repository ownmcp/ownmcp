import { StepCutoff, StepId, StepWay } from "@ownmcp.dev/contracts/connect";
import { Effect, Redacted, Result, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type * as View from "effect/ui/View";
import { LackBadge, StateBadge } from "./account-state.ts";
import { add, cancel, catchUp, change, check, choose, codeOf, coolDown, enter, follow, give, hide, known as knowns, present, reading, renewOnceSeen, rest, start, untilLoaded } from "./accounts.ts";
import { type CodeKind, CodeWell, isDrawable, kindOf, Shown } from "./code.ts";
import { connectCopy, entryCopy, endText, endTitle, pauseWords } from "./connect-copy.ts";
import { canTryAgain, checkBegun, coolsUntil, dismissed, holderOf, isRunning, isStepped, Known, lackBehind, nothingKnown, offersWay, pausesUntil, phaseOf, shown, shownLack, shownSignIn, type SignIn as Held, signInOf, Target, targetOf, wasLeft } from "./connecting.ts";
import { CopyText } from "./copy.ts";
import { againId, againWord, askingIn, Entry, entryIn, EntryWell, focusIn, isShort, repeated, shortTile, submitted, turned, typed, unsent, type Values } from "./entry.ts";
import { frame } from "./frame.ts";
import { failures, integrationCopy, lackSentence, lackWords, missingSites, newestLink, noteOf } from "./integration-copy.ts";
import { asksInSteps, isLoading, type Lack, lackOf, listedSites, listState, onlySite, siteIn, takesSeveral } from "./integration-state.ts";
import { Notice } from "./locked.ts";
import { Logo } from "./logo.ts";
import { timeOf } from "./catalog.ts";
import { Button } from "./ui/button.ts";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, dialogHeaderClass, type DialogParts, DialogTitle } from "./ui/dialog.ts";
import { Icon } from "./ui/icon.ts";
import { CheckIcon, ChevronRightIcon, CircleAlertIcon, InfoIcon, PlusIcon } from "./ui/icons.ts";
import { Skeleton } from "./ui/skeleton.ts";
import { cn } from "./ui/utils.ts";
import { type Offer, WayButtons, waysOf } from "./ways.ts";

const aimed = { target: Target };

const pressed = { target: Target, opener: Schema.String };

export const AskSignIn = Command.make("ownmcp/AskSignIn", { args: pressed }, ({ target, opener }) => enter(target, opener));

export const ShowSignIn = Command.make("ownmcp/ShowSignIn", { args: pressed }, ({ target, opener }) => change((held) => shown(held, target, opener)));

export const StartSignIn = Command.make("ownmcp/StartSignIn", { args: { target: Target, opener: Schema.NullOr(Schema.String) } }, ({ target, opener }) => start(target, opener));

export const DismissSignIn = Command.make("ownmcp/DismissSignIn", { args: aimed }, ({ target }) => change((held) => dismissed(held, target)));

export const HideSignIn = Command.make("ownmcp/HideSignIn", { args: { leaves: Schema.Boolean } }, ({ leaves }) => hide(leaves));

export const AddAccount = Command.make("ownmcp/AddAccount", { args: { opener: Schema.String } }, ({ opener }) => add(opener));

export const CheckIntegrations = Command.make("ownmcp/CheckIntegrations", {}, () => change(checkBegun));

export const CopyNewestLink = CopyText.make({ text: newestLink });

const CancelSignIn = Command.make("ownmcp/CancelSignIn", { args: aimed }, ({ target }) => cancel(target));

const ChooseWay = Command.make("ownmcp/ChooseWay", { args: { attempt: Schema.String, step: StepId, way: StepId } }, ({ attempt, step, way }) => choose(attempt, step, way));

const GiveValues = Command.make("ownmcp/GiveValues", { args: { attempt: Schema.String, step: StepId, values: Schema.Record(Schema.String, Schema.Redacted(Schema.String)) } }, ({ attempt, step, values }) => give(attempt, step, values));

const ShowWindow = Command.make("ownmcp/ShowWindow", { args: { attempt: Schema.String } }, ({ attempt }) => present(attempt));

export const openers = {
  header: "[data-part=add] button",
  page: "[data-slot=empty] button",
  add: "[data-slot=empty] button, [data-part=add] button",
  step: (account: string | null, integration: string) => `[data-sign-in="${CSS.escape(account ?? `new ${integration}`)}"] button`,
  more: (account: string) => `[data-account="${CSS.escape(account)}"] [data-part=more] button, header [data-part=more] button`,
};

const focusable = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].find((element) => !element.matches(":disabled, [aria-disabled=true]") && element.checkVisibility()) ?? null;

const framesForFocus = 120;

export const FocusAfterSignIn = Command.make("ownmcp/FocusAfterSignIn", { args: { opener: Schema.String, account: Schema.NullOr(Schema.String) } }, ({ opener, account }) =>
  Effect.gen(function* () {
    const own = account === null ? [] : [openers.step(account, ""), `[data-account="${CSS.escape(account)}"] a`, "[data-part=use]"];
    yield* frame;
    for (let tried = 0; tried < framesForFocus; tried++) {
      yield* frame;
      if (document.querySelector("[role=dialog][data-open]") !== null) return;
      const held = document.activeElement;
      if (held !== null && held !== document.body && held.closest("[role=dialog]") === null) return;
      for (const selector of [opener, ...own, "h1"]) {
        const found = selector === "" ? null : focusable(selector);
        if (found === null) continue;
        found.focus();
        if (document.activeElement === found) return;
        break;
      }
    }
  }),
);

const FocusFirstButton = Command.make("ownmcp/FocusFirstButton", {}, () =>
  Effect.gen(function* () {
    yield* frame;
    yield* frame;
    const dialog = document.querySelector("[role=dialog][data-open]");
    if (document.activeElement?.matches("[role=dialog] button") !== true) dialog?.querySelector<HTMLElement>("button")?.focus();
  }),
);

const ignored = (event: Event) => {
  event.preventDefault();
  event.stopImmediatePropagation();
};

const startsSignIn = "[data-sign-in], [data-part=add], [data-slot=empty]";

const IgnoreRepeatedPress = Mount.make("ownmcp/IgnoreRepeatedPress", {}, (element: HTMLElement) =>
  Effect.sync(() => {
    const holds = (target: EventTarget | null): target is Element => target instanceof Element && element.contains(target);
    window.addEventListener("click", (event) => void (event.detail > 1 && holds(event.target) && ignored(event)), true);
    window.addEventListener("keydown", (event) => void (event.repeat && event.key === "Enter" && (holds(event.target) || (event.target instanceof Element && event.target.closest(startsSignIn) !== null)) && ignored(event)), true);
    return Component.noop;
  }),
);

const Code = Schema.Struct({ attempt: Schema.String, step: StepId, action: Schema.String, ways: Schema.Array(StepWay), cutoff: Schema.toType(StepCutoff), shown: Schema.NullOr(Schema.Redacted(Schema.toType(Shown))) });

type Code = typeof Code.Type;

const Message = UiSchema.TaggedEnum({
  Coded: { code: Code },
  ClickedCode: { text: Schema.String },
  CopiedCode: { done: Schema.Boolean },
  Changed: { known: Known },
  Closed: {},
  PickedSite: { integration: Schema.String },
  ClickedStart: aimed,
  ClickedCancel: aimed,
  ClickedShow: { attempt: Schema.String },
  ClickedWay: { attempt: Schema.String, step: StepId, way: StepId },
  Typed: { name: Schema.String, text: Schema.Redacted(Schema.String) },
  TurnedEye: {},
  Submitted: {},
  ClickedAgain: aimed,
  Sent: { step: StepId, reached: Schema.Boolean },
  ClickedCheck: {},
  ClickedCopy: {},
  Copied: { done: Schema.Boolean },
});

type Named = { readonly site: string; readonly logo: string | null; readonly label: string | null; readonly holder: string | null; readonly lack: string | null; readonly inSteps: boolean };

export const namedIn = (known: Known, target: Target): Named => {
  const { integration, account } = target;
  const found = siteIn(known, integration);
  const site = found?.label ?? integration;
  const signIn = signInOf(known, target);
  const lack = signIn === null ? null : lackBehind(known, signIn);
  const labelOf = (selector: string | null) => known.accounts?.find((held) => held.selector === selector)?.label ?? null;
  return { site, logo: found?.logo ?? null, label: labelOf(account), holder: holderOf(known, integration)?.label ?? null, lack: lack === null ? null : lackSentence(lack, site, known.version), inSteps: asksInSteps(known, integration) };
};

const tile = <Msg>(h: Html.H<Msg>, logo: string | null, options: { readonly class?: string } = {}) =>
  h.span.class(cn("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg", options.class)).children(logo === null ? null : Logo(h, logo, { class: "size-5" }));

const arriving = "animate-in fade-in-0 motion-reduce:animate-none";

const wholeWords = <Msg>(h: Html.H<Msg>, text: string) => text.split(/(\S*-\S*)/).map((part) => (part.includes("-") ? h.span.class("inline-block max-w-full wrap-anywhere").children(part) : part));

const markers = {
  done: <Msg>(h: Html.H<Msg>) => h.span.class("bg-primary text-primary-foreground flex size-4 shrink-0 items-center justify-center rounded-full [&_svg]:stroke-[3.5]").children(Icon(h, CheckIcon, { class: "size-2.5" })),
  current: <Msg>(h: Html.H<Msg>) => h.span.class("border-primary flex size-4 shrink-0 items-center justify-center rounded-full border-[1.5px]").children(h.span.class("bg-primary size-1.5 rounded-full")),
  later: <Msg>(h: Html.H<Msg>) => h.span.class("border-muted-foreground/50 size-4 shrink-0 rounded-full border-[1.5px]"),
};

const steps = <Msg>(h: Html.H<Msg>, current: number) =>
  h.ol.attrs({ "aria-label": connectCopy.steps, role: "list" }).class(cn("bg-muted flex items-center gap-2 rounded-[10px] px-4 py-3", arriving)).children(
    connectCopy.done.flatMap((label, index) => {
      const kind = index < current ? "done" : index === current ? "current" : "later";
      const step = h.li
        .key(label)
        .attr("aria-current", kind === "current" ? "step" : undefined)
        .class(cn("flex items-center gap-1.5 text-xs leading-4 whitespace-nowrap", kind === "current" ? "font-medium" : "text-muted-foreground"))
        .children(markers[kind](h), kind === "current" ? (connectCopy.current[index] ?? label) : label);
      return index === 0 ? [step] : [h.li.key(`before ${label}`).attrs({ role: "presentation", "aria-hidden": "true" }).class("bg-foreground/15 h-px min-w-2 flex-1"), step];
    }),
  );

const progress = { opening: 0, waiting: 1, checking: 2 } as const;

type Words = { readonly title: string; readonly text: string; readonly unsent?: string | undefined };

const unsentText = { cancel: connectCopy.cancelUnsent, present: connectCopy.showUnsent } as const;

const runningWords = ({ step }: Held, { site }: Named): Words => {
  switch (step._tag) {
    case "Waiting":
      if (step.pause !== null) return pauseWords(step.pause, site);
      return { title: connectCopy.waitingTitle(site), text: step.closesItself ? connectCopy.closesText(site) : connectCopy.closeText(site) };
    case "Checking":
      return { title: connectCopy.checkingTitle, text: connectCopy.checkingText };
    default:
      return { title: connectCopy.openingTitle(site), text: step._tag === "Opening" && step.busy ? connectCopy.busyText : connectCopy.openingText };
  }
};

const codeWanted = (known: Known) => {
  const held = shownSignIn(known);
  if (held === null || held.attempt === null || held.step._tag !== "Stepping" || held.step.step.kind !== "display") return [];
  const { attempt } = held;
  const { cutoff, step } = held.step;
  return [
    Subscription.make("code", [attempt, step.id], ([attempt, id]) =>
      Stream.flatMap(Stream.fromEffect(codeOf(attempt, id)), (read) => {
        if (Result.isFailure(read) && read.failure._tag === "InputInvalid") return Stream.empty;
        const code = Result.isSuccess(read) ? Redacted.value(read.success).code : null;
        const shown = code === null || !isDrawable(code) ? null : Redacted.make(code);
        return Stream.succeed(Message.Coded({ code: { attempt, step: id, action: step.place.action, ways: step.ways ?? [], cutoff, shown } }));
      }),
    ),
  ];
};

const codeTitles: { readonly [K in CodeKind]: (site: string) => string } = { qr: connectCopy.scanTitle, text: connectCopy.typeTitle };

const giving = ({ attempt, step }: Entry, values: Values) => GiveValues.make({ attempt, step, values }).pipe(Command.map((reached) => Message.Sent({ step, reached })));

const skeletonNames = ["w-18", "w-14", "w-22"] as const;

export const SignInNoDeps = Html.component({
  name: "SignIn",
  props: Schema.Struct({ waiting: Schema.Boolean }),
  model: Schema.Struct({ known: Known, drawn: Known, copied: Schema.NullOr(Schema.Boolean), code: Schema.NullOr(Code), codeCopied: Schema.NullOr(Schema.Boolean), entry: Schema.NullOr(Entry) }),
  message: Message,
}).make({
  init: () => ({ known: nothingKnown, drawn: nothingKnown, copied: null, code: null, codeCopied: null, entry: null }),
  update: ($, message) =>
    Message.match(message, {
      Changed: ({ known }) => {
        const before = $.model.known;
        const former = $.model.entry;
        const shown = entryIn(known, former, (integration) => siteIn(known, integration)?.label ?? integration);
        const isNew = shown !== null && known.screen !== null && (shown.step !== former?.step || (before.screen === null && shown.told !== null) || (shown.state === "over" && former.state !== "over"));
        const { entry, values } = isNew && shown.state === "again" ? submitted(shown) : { entry: shown, values: null };
        const next = $.evolve({ known, drawn: known.screen === null ? $.model.drawn : known, copied: known.screen === before.screen ? $.model.copied : null, ...(known.screen === null || before.screen !== null ? {} : { code: null, codeCopied: null }), entry });
        if (before.screen !== null && known.screen === null) return next.run(FocusAfterSignIn.make(known.left).pipe(Command.asNoop));
        if (entry !== null && isNew) return values === null ? next.run(focusIn(entry).pipe(Command.asNoop)) : next.run(giving(entry, values));
        return offersWay(before) && !offersWay(known) && (known.screen?.of === "sites" || shownSignIn(known) === null) ? next.run(FocusFirstButton.make({}).pipe(Command.asNoop)) : next;
      },
      Closed: () => $.evolve({}).run(HideSignIn.make({ leaves: false }).pipe(Command.asNoop)),
      PickedSite: ({ integration }) => $.evolve({}).run(AskSignIn.make({ target: { integration, account: null }, opener: $.model.known.screen?.opener ?? "" }).pipe(Command.asNoop)),
      ClickedStart: ({ target }) => $.evolve({}).run(StartSignIn.make({ target, opener: null }).pipe(Command.asNoop)),
      ClickedCancel: ({ target }) => $.evolve({}).run(CancelSignIn.make({ target }).pipe(Command.asNoop)),
      ClickedShow: ({ attempt }) => $.evolve({}).run(ShowWindow.make({ attempt }).pipe(Command.asNoop)),
      ClickedWay: (choice) => $.evolve({}).run(ChooseWay.make(choice).pipe(Command.asNoop)),
      Typed: ({ name, text }) => $.evolve({ entry: $.model.entry === null ? null : typed($.model.entry, name, text) }),
      TurnedEye: () => $.evolve({ entry: $.model.entry === null ? null : turned($.model.entry) }),
      Submitted: () => {
        if ($.model.entry === null || $.model.entry.sending || $.model.entry.state !== "open") return $.evolve({});
        const { entry, values } = submitted($.model.entry);
        const next = $.evolve({ entry });
        if (values === null) return next.run(focusIn(entry).pipe(Command.asNoop));
        return next.run(giving(entry, values));
      },
      ClickedAgain: ({ target }) => $.evolve({ entry: $.model.entry === null ? null : repeated($.model.entry) }).run(StartSignIn.make({ target, opener: null }).pipe(Command.asNoop)),
      Sent: ({ step, reached }) => {
        if (reached || $.model.entry?.step !== step) return $.evolve({});
        const entry = unsent($.model.entry);
        return $.evolve({ entry }).run(focusIn(entry).pipe(Command.asNoop));
      },
      ClickedCheck: () => $.evolve({ copied: null }).run(CheckIntegrations.make({}).pipe(Command.asNoop)),
      ClickedCopy: () => $.evolve({ copied: null }).run(CopyNewestLink.pipe(Command.map((done) => Message.Copied({ done })))),
      Copied: ({ done }) => $.evolve({ copied: done }),
      Coded: ({ code }) => $.evolve({ code, codeCopied: null }),
      ClickedCode: ({ text }) => $.evolve({ codeCopied: null }).run(CopyText.make({ text }).pipe(Command.map((done) => Message.CopiedCode({ done })))),
      CopiedCode: ({ done }) => $.evolve({ codeCopied: done }),
    }),
  subscriptions: ({ model: { known } }) => [
    ...codeWanted(known),
    Subscription.make("known", Stream.map(knowns, (known) => Message.Changed({ known }))),
    Subscription.make("reading", Stream.drain(reading)),
    ...(!known.checking ? [] : [Subscription.make("checking", Stream.drain(Stream.fromEffect(check)))]),
    ...(isLoading(known.registry) ? [Subscription.make("loading", Stream.drain(Stream.fromEffect(untilLoaded)))] : []),
    ...(known.behind ? [Subscription.make("behind", Stream.drain(Stream.fromEffect(catchUp)))] : []),
    ...known.signIns.flatMap((held) => (held.attempt === null || phaseOf(held) === undefined ? [] : [Subscription.make("follow", held.attempt, (attempt) => Stream.drain(Stream.fromEffect(follow(attempt))))])),
    ...known.signIns.flatMap((held) => (held.step._tag !== "Lapsed" ? [] : [Subscription.make("unseen", [held.integration, held.account ?? ""], ([integration, account]) => Stream.drain(Stream.fromEffect(renewOnceSeen({ integration, account: account === "" ? null : account }))))])),
    ...[...new Set(known.signIns.flatMap((held) => pausesUntil(held) ?? []))].map((until) => Subscription.make("pausing", until, (until) => Stream.drain(Stream.fromEffect(rest(until))))),
    ...known.signIns.flatMap((held) => (coolsUntil(held) === null ? [] : [Subscription.make("cooling", [held.integration, held.account ?? ""], ([integration, account]) => Stream.drain(Stream.fromEffect(coolDown({ integration, account: account === "" ? null : account }))))])),
  ],
  view: (h, { known, drawn, copied, code, codeCopied, entry }) => {
    const { waiting } = h.props;
    const { screen } = drawn;
    const quiet = { variant: "outline", size: "sm" } as const;
    const main = (label: string, onPress: typeof Message.Type) => Button(h, { size: "sm", class: arriving, props: { disabled: waiting, focusableWhenDisabled: true }, onPress }).children(label);

    const footer = (...buttons: ReadonlyArray<View.Content<typeof Message.Type> | null>) => DialogFooter(h).key("footer").children(...buttons);

    const ways = (offers: ReadonlyArray<Offer>, onCheck: typeof Message.Type = Message.ClickedCheck()) => WayButtons(h, offers, { trying: waiting || drawn.checking, copied, onCheck, onCopy: Message.ClickedCopy() });

    const steady = (leaving: View.Content<typeof Message.Type>, coming: View.Content<typeof Message.Type> | null = null) => DialogFooter(h, { apart: true }).key("footer").children(leaving, coming);

    const noted = (note: string | null, ...buttons: ReadonlyArray<View.Content<typeof Message.Type> | null>) =>
      footer(h.p.key("note").attr("role", "status").class("text-muted-foreground min-w-0 grow self-center text-xs leading-4 text-pretty").children(note), ...buttons);

    const list = () => h.ul.attr("role", "list").class("divide-y overflow-hidden rounded-[10px] border");

    const skeleton = () =>
      list().key("loading").attr("aria-busy", "true").children(
        skeletonNames.map((width) =>
          h.li.key(width).attr("aria-hidden", "true").class("flex h-16 items-center gap-3 px-4").children(
            Skeleton(h, { class: "size-10 shrink-0 rounded-lg" }),
            h.div.class("flex flex-col gap-2").children(Skeleton(h, { class: cn("h-3", width) }), Skeleton(h, { class: "h-3 w-37" })),
          ),
        ),
      );

    const sites = (dialog: DialogParts) => {
      const { registry } = drawn;
      const failure = registry?.failure;
      const listing = (text: string | null, shown: View.Content<typeof Message.Type>, footer: View.Content<typeof Message.Type> | null = null) =>
        DialogContent(
          h,
          dialog,
          { closeLabel: connectCopy.close, label: connectCopy.addTitle, below: "12rem", class: "max-w-[min(28rem,calc(100%-2rem))]", footer },
          DialogHeader(h).children(DialogTitle(h, dialog).class("pr-8").children(connectCopy.addTitle), text === null ? null : DialogDescription(h, dialog).attr("role", "status").children(text)),
          shown,
        );
      const state = listState(drawn);
      if (state === "loading") return listing(integrationCopy.getting, skeleton());
      if (state === "failed" && failure !== undefined) {
        const { title, text } = failures[failure];
        return listing(null, Notice(h, { role: "alert", icon: CircleAlertIcon, title, text, describes: dialog }), noted(noteOf(drawn, copied, "failure"), ...ways(waysOf({ _tag: "Failed", failure }))));
      }
      if (state === "empty")
        return listing(
          null,
          Notice(h, { role: "status", icon: InfoIcon, title: integrationCopy.emptyTitle, text: integrationCopy.emptyText, describes: dialog }),
          registry === null ? null : noted(noteOf(drawn, copied, "empty"), ...ways([{ way: "check", variant: "outline" }])),
        );
      const only = onlySite(drawn);
      return listing(
        only !== null && holderOf(drawn, only.integration) !== null ? connectCopy.onlyText(only.label) : connectCopy.addText,
        list().children(
          listedSites(drawn).map(({ integration, label, logo }) => {
            const holder = holderOf(drawn, integration);
            const lack = lackOf(drawn, integration);
            const badge = lack === null ? null : LackBadge(h, lack);
            const words = (text: string) => h.span.class("flex min-w-0 grow flex-col text-left").children(h.span.class("truncate text-sm leading-5 font-medium").children(label), h.span.class("text-muted-foreground truncate text-sm leading-5").children(text));
            return h.li.key(integration).children(
              holder === null || takesSeveral(drawn, integration)
                ? h.button
                    .attr("type", "button")
                    .class("hover:bg-muted/50 focus-visible:ring-ring/50 flex w-full items-center gap-3 px-4 py-3 outline-none focus-visible:ring-3 focus-visible:ring-inset")
                    .on("click", Message.PickedSite({ integration }))
                    .children(tile(h, logo), words(holder !== null ? connectCopy.another : asksInSteps(drawn, integration) ? connectCopy.opensHere : connectCopy.opensWindow), badge, Icon(h, ChevronRightIcon, { class: "text-muted-foreground -mr-1 -ml-1.5 size-4 shrink-0" }))
                : h.div.class("text-muted-foreground flex items-center gap-3 px-4 py-3").children(tile(h, logo, { class: "opacity-50" }), words(holder.label), badge ?? StateBadge(h, holder.state)),
            );
          }),
        ),
        failure === undefined ? null : noted(drawn.checking ? noteOf(drawn, copied, "failure") : [missingSites(failure), noteOf(drawn, copied, "failure")].filter((part) => part !== null).join(" "), ...ways([{ way: failures[failure].updates ? "copy" : "again", variant: "outline" }])),
      );
    };

    const lowerEdge = screen !== null && screen.of !== "sites" && asksInSteps(drawn, screen.of.integration) ? "16.25rem" : "9.25rem";

    const framed = (dialog: DialogParts, { logo }: Named, { title, text, unsent }: Words, buttons: View.Content<typeof Message.Type>, about: View.Content<typeof Message.Type> | null = null, tileClass = "") =>
      DialogContent(
        h,
        dialog,
        { closeLabel: connectCopy.close, label: title, below: lowerEdge, logo: tile(h, logo, { class: tileClass }), footer: buttons },
        DialogHeader(h).attr("aria-live", "polite").children(
          h.div.key([title, text, unsent].join(" ")).class(cn(dialogHeaderClass, arriving)).children(DialogTitle(h, dialog).children(title), DialogDescription(h, dialog).class("text-pretty").children(...wholeWords(h, text)), unsent === undefined ? null : h.p.key("unsent").attr("data-slot", "sign-in-unsent").class("text-destructive text-sm text-pretty").children(unsent)),
        ),
        about,
      );

    const leave = (dialog: DialogParts, label: string) => Button(h, { ...quiet, class: "min-w-18", element: dialog.close(h.button) }).key("leave").children(label);

    const ask = (dialog: DialogParts, target: Target, named: Named, lack: Lack | null) => {
      const { site, label } = named;
      const words = label === null ? { title: connectCopy.connectTitle(site), text: connectCopy.connectText(site) } : { title: connectCopy.repairTitle(site), text: connectCopy.repairText(label) };
      if (lack?._tag === "Failed")
        return framed(
          dialog,
          named,
          { title: connectCopy.notStartedTitle(site), text: lackSentence(lack, site, drawn.version) },
          noted(noteOf(drawn, copied, "failure"), leave(dialog, connectCopy.close), ...ways(waysOf(lack), Message.ClickedStart({ target }))),
        );
      if (lack?._tag === "NeedsUpdate" || lack?._tag === "SwitchedOff") {
        const { title, text } = lackWords(lack, site, drawn.version);
        return framed(
          dialog,
          named,
          words,
          noted(noteOf(drawn, copied, lack._tag === "SwitchedOff" ? "switchedOff" : "failure"), ...ways(waysOf(lack))),
          Notice(h, { role: "status", icon: InfoIcon, title, text: text ?? "" }).key("lack"),
        );
      }
      return framed(dialog, named, words, footer(main(label === null ? connectCopy.connect : connectCopy.repair, Message.ClickedStart({ target }))));
    };

    const running = (dialog: DialogParts, held: Held, named: Named) => {
      const { attempt } = held;
      return framed(
        dialog,
        named,
        { ...runningWords(held, named), unsent: held.unsent === null ? undefined : unsentText[held.unsent] },
        steady(
          Button(h, { ...quiet, class: "min-w-18", onPress: Message.ClickedCancel({ target: targetOf(held) }) }).key("leave").children(connectCopy.cancel),
          held.step._tag === "Waiting" && attempt !== null ? main(connectCopy.show, Message.ClickedShow({ attempt })) : null,
        ),
        steps(h, progress[phaseOf(held) ?? "opening"]),
      );
    };

    const stepped = (dialog: DialogParts, held: Held, named: Named) => {
      const { site, label } = named;
      const { step } = held;
      const withAccount = (text: string) => (label === null ? text : `${text} ${connectCopy.ofAccount(label)}`);
      const isLeft = wasLeft(held, step);
      const isOpening = step._tag === "Starting" || step._tag === "Opening" || step._tag === "Lapsed";
      const current = step._tag === "Stepping" || step._tag === "Checking" ? step.step : undefined;
      const isOver = step._tag === "Expired";
      const isAsked = entry?.state === "again" ? isOpening || isOver : isOver || (!isLeft && entry?.step === current?.id);
      const asks = entry !== null && isAsked ? entry : undefined;
      const offer = step._tag === "Stepping" || isLeft || asks !== undefined ? current : undefined;
      const isSending = asks !== undefined && (asks.sending || asks.state === "again" || step._tag === "Checking");
      const otherWays = (offer?.ways ?? (isOpening && asks === undefined ? code?.ways : undefined) ?? []).map(({ id, label }, index) =>
        Button(h, {
          size: "sm",
          variant: asks === undefined ? "outline" : "ghost",
          class: asks === undefined ? undefined : "text-muted-foreground max-sm:order-first max-sm:w-full sm:ml-auto",
          props: { disabled: waiting || isSending || step._tag !== "Stepping", focusableWhenDisabled: true },
          onPress: offer === undefined || held.attempt === null ? undefined : Message.ClickedWay({ attempt: held.attempt, step: offer.id, way: id }),
        }).key(`way ${index}`).children(label),
      );
      const continues = asks === undefined ? null : Button(h, { size: "sm", props: { disabled: waiting || isSending, focusableWhenDisabled: true }, onPress: isOver ? Message.ClickedAgain({ target: targetOf(held) }) : Message.Submitted() }).key("continue").attr("id", againId).children(isOver ? againWord(asks) : connectCopy.continue);
      const buttons = DialogFooter(h, { apart: true, wraps: asks !== undefined }).key("footer").children(leave(dialog, connectCopy.cancel), ...otherWays, continues);
      const unsent = held.unsent === "cancel" ? connectCopy.cancelUnsent : undefined;
      if (asks !== undefined) {
        const { title, text } = entryCopy.words(site, held.site ?? site, asks);
        return framed(
          dialog,
          named,
          { title, text: asks.kind === "unlock" ? text : withAccount(text), unsent },
          buttons,
          EntryWell(h, {
            entry: asks,
            asking: isSending ? askingIn(asks, site) : null,
            exposed: held.site?.startsWith("http:") === true,
            onType: (name, text) => Message.Typed({ name, text: Redacted.make(text) }),
            onTurn: Message.TurnedEye(),
            onSubmit: Message.Submitted(),
          }),
          isShort(asks) ? shortTile : "",
        );
      }
      const isCurrent = code !== null && code.attempt === held.attempt && step._tag === "Stepping" && step.step.id === code.step;
      if (isCurrent && code.shown === null) return framed(dialog, named, { title: connectCopy.unshownTitle, text: connectCopy.unshownText }, buttons);
      if (step._tag === "Stepping" && step.step.kind !== "display") return framed(dialog, named, { title: connectCopy.connectTitle(site), text: withAccount(step.step.place.action) }, buttons);
      const kind = code === null || code.shown === null ? "qr" : kindOf(Redacted.value(code.shown));
      const time = isCurrent && kind === "text" ? connectCopy.worksUntil(timeOf(code.cutoff.at)) : null;
      const note = time === null || codeCopied === null ? time : `${codeCopied ? connectCopy.codeCopied : connectCopy.codeUncopied} ${time}`;
      const words = (): Words => {
        if (isLeft) return { title: connectCopy.connectTitle(site), text: connectCopy.contactText(site) };
        if (step._tag === "Checking") return { title: step.step === undefined ? connectCopy.savingTitle : connectCopy.checkingTitle, text: connectCopy.checkingText };
        if (code === null || code.shown === null) return { title: connectCopy.connectTitle(site), text: step._tag === "Stepping" ? withAccount(step.step.place.action) : connectCopy.contactText(site) };
        return { title: codeTitles[kind](site), text: withAccount(step._tag === "Stepping" ? step.step.place.action : code.action) };
      };
      return framed(
        dialog,
        named,
        { ...words(), unsent },
        buttons,
        CodeWell(h, { kind, code: isCurrent ? code.shown : null, note, onCopy: (text) => Message.ClickedCode({ text }) }),
      );
    };

    const ended = (dialog: DialogParts, held: Held, named: Named) => {
      if (held.step._tag === "Other") {
        const connected = namedIn(drawn, { ...targetOf(held), account: held.step.account });
        return framed(dialog, named, { title: connectCopy.otherTitle(connected.label ?? named.site), text: connectCopy.otherText(named.site, named.label ?? named.site) }, steady(leave(dialog, connectCopy.finished)));
      }
      return framed(
        dialog,
        named,
        { title: endTitle(held, named), text: endText(held, named) ?? "" },
        steady(leave(dialog, connectCopy.close), canTryAgain(held) ? main(connectCopy.tryAgain, Message.ClickedStart({ target: targetOf(held) })) : null),
      );
    };

    const content = (dialog: DialogParts) => {
      if (screen === null) return null;
      if (screen.of === "sites") return sites(dialog);
      const named = namedIn(drawn, screen.of);
      const lack = shownLack(drawn);
      if (screen.of.asks || lack !== null) return ask(dialog, targetOf(screen.of), named, lack);
      const held = shownSignIn(drawn);
      if (held === null) return null;
      if (isStepped(drawn, held) || (held.step._tag === "Expired" && entry !== null && entry.state !== "open")) return stepped(dialog, held, named);
      return isRunning(held) ? running(dialog, held, named) : ended(dialog, held, named);
    };

    return Dialog(h, { key: "sign-in", open: known.screen !== null, returnsFocus: false, onClose: Message.Closed(), view: (dialog) => h.div.class("contents").onMount(IgnoreRepeatedPress()).children(content(dialog)) });
  },
});

export const SignIn = SignInNoDeps.pipe(Component.provide([CopyText.layer]));

const AddMessage = UiSchema.TaggedEnum({ Changed: { shown: Schema.Boolean }, Clicked: {} });

export const AddButton = Html.component({
  name: "AddButton",
  props: Schema.Struct({ waiting: Schema.Boolean }),
  model: Schema.Struct({ shown: Schema.Boolean }),
  message: AddMessage,
}).make({
  init: () => ({ shown: false }),
  update: ($, message) =>
    AddMessage.match(message, {
      Changed: ({ shown }) => $.evolve({ shown }),
      Clicked: () => $.evolve({}).run(AddAccount.make({ opener: openers.header }).pipe(Command.asNoop)),
    }),
  subscriptions: () => [Subscription.make("known", Stream.map(knowns, (known) => AddMessage.Changed({ shown: known.accounts !== null && known.accounts.length + known.signIns.filter(({ dismissed }) => !dismissed).length > 0 })))],
  view: (h, { shown }) =>
    h.div.attr("data-part", "add").class("ml-auto shrink-0").children(
      shown ? Button(h, { variant: "outline", size: "sm", props: { disabled: h.props.waiting, focusableWhenDisabled: true }, onPress: AddMessage.Clicked() }).children(Icon(h, PlusIcon), h.span.children(connectCopy.addParts[0], h.span.class("max-[30rem]:sr-only").children(connectCopy.addParts[1]))) : null,
    ),
});
