import { Effect, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type * as View from "effect/ui/View";
import { StateBadge } from "./account-state.ts";
import { cancel, catchUp, change, coolDown, follow, known as knowns, present, reading, rest, start } from "./accounts.ts";
import { connectCopy, endText, endTitle, pauseWords } from "./connect-copy.ts";
import { adding, asked, canAdd, canTryAgain, connectable, coolsUntil, dismissed, hidden, holderOf, isRunning, Known, nothingKnown, pausesUntil, phaseOf, shown, shownSignIn, type SignIn as Held, Target, targetOf } from "./connecting.ts";
import { Logo } from "./logo.ts";
import { Button } from "./ui/button.ts";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, type DialogParts, DialogTitle } from "./ui/dialog.ts";
import { Icon } from "./ui/icon.ts";
import { CheckIcon, ChevronRightIcon, PlusIcon } from "./ui/icons.ts";
import { cn } from "./ui/utils.ts";

const aimed = { target: Target };

const pressed = { target: Target, opener: Schema.String };

export const AskSignIn = Command.make("ownmcp/AskSignIn", { args: pressed }, ({ target, opener }) => change((held) => asked(held, target, opener)));

export const ShowSignIn = Command.make("ownmcp/ShowSignIn", { args: pressed }, ({ target, opener }) => change((held) => shown(held, target, opener)));

export const StartSignIn = Command.make("ownmcp/StartSignIn", { args: { target: Target, opener: Schema.NullOr(Schema.String) } }, ({ target, opener }) => start(target, opener));

export const DismissSignIn = Command.make("ownmcp/DismissSignIn", { args: aimed }, ({ target }) => change((held) => dismissed(held, target)));

export const HideSignIn = Command.make("ownmcp/HideSignIn", { args: { leaves: Schema.Boolean } }, ({ leaves }) => change((held) => hidden(held, leaves)));

export const AddAccount = Command.make("ownmcp/AddAccount", { args: { opener: Schema.String } }, ({ opener }) => change((held) => adding(held, opener)));

const CancelSignIn = Command.make("ownmcp/CancelSignIn", { args: aimed }, ({ target }) => cancel(target));

const ShowWindow = Command.make("ownmcp/ShowWindow", { args: { attempt: Schema.String } }, ({ attempt }) => present(attempt));

export const openers = {
  header: "[data-part=add] button",
  page: "[data-slot=empty] button",
  add: "[data-slot=empty] button, [data-part=add] button",
  step: (account: string | null, integration: string) => `[data-sign-in="${CSS.escape(account ?? `new ${integration}`)}"] button`,
  more: (account: string) => `[data-account="${CSS.escape(account)}"] [data-part=more] button, header [data-part=more] button`,
};

const focusable = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].find((element) => !element.matches(":disabled, [aria-disabled=true]") && element.checkVisibility()) ?? null;

const frame = Effect.promise(() => new Promise((done) => requestAnimationFrame(done)));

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

const Message = UiSchema.TaggedEnum({
  Changed: { known: Known },
  Closed: {},
  PickedSite: { integration: Schema.String },
  ClickedStart: aimed,
  ClickedCancel: aimed,
  ClickedShow: { attempt: Schema.String },
});

type Named = { readonly site: string; readonly logo: string | null; readonly label: string | null; readonly holder: string | null };

export const namedIn = (known: Known, { integration, account }: Target): Named => {
  const site = known.sites?.find((held) => held.integration === integration);
  const labelOf = (selector: string | null) => known.accounts?.find((held) => held.selector === selector)?.label ?? null;
  return { site: site?.label ?? integration, logo: site?.logo ?? null, label: labelOf(account), holder: holderOf(known, integration)?.label ?? null };
};

const tile = <Msg>(h: Html.H<Msg>, logo: string | null, options: { readonly class?: string } = {}) =>
  h.span.class(cn("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg", options.class)).children(logo === null ? null : Logo(h, logo, { class: "size-5" }));

const wholeWords = <Msg>(h: Html.H<Msg>, text: string) => text.split(/(\S*-\S*)/).map((part) => (part.includes("-") ? h.span.class("inline-block max-w-full wrap-anywhere").children(part) : part));

const markers = {
  done: <Msg>(h: Html.H<Msg>) => h.span.class("bg-primary text-primary-foreground flex size-4 shrink-0 items-center justify-center rounded-full [&_svg]:stroke-[3.5]").children(Icon(h, CheckIcon, { class: "size-2.5" })),
  current: <Msg>(h: Html.H<Msg>) => h.span.class("border-primary flex size-4 shrink-0 items-center justify-center rounded-full border-[1.5px]").children(h.span.class("bg-primary size-1.5 rounded-full")),
  later: <Msg>(h: Html.H<Msg>) => h.span.class("border-muted-foreground/50 size-4 shrink-0 rounded-full border-[1.5px]"),
};

const steps = <Msg>(h: Html.H<Msg>, current: number) =>
  h.ol.attrs({ "aria-label": connectCopy.steps, role: "list" }).class("bg-muted flex items-center gap-2 rounded-[10px] px-4 py-3").children(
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

export const SignIn = Html.component({
  name: "SignIn",
  props: Schema.Struct({ waiting: Schema.Boolean }),
  model: Schema.Struct({ known: Known, drawn: Known }),
  message: Message,
}).make({
  init: () => ({ known: nothingKnown, drawn: nothingKnown }),
  update: ($, message) =>
    Message.match(message, {
      Changed: ({ known }) => {
        const next = $.evolve({ known, drawn: known.screen === null ? $.model.drawn : known });
        return $.model.known.screen !== null && known.screen === null ? next.run(FocusAfterSignIn.make(known.left).pipe(Command.asNoop)) : next;
      },
      Closed: () => $.evolve({}).run(HideSignIn.make({ leaves: false }).pipe(Command.asNoop)),
      PickedSite: ({ integration }) => $.evolve({}).run(AskSignIn.make({ target: { integration, account: null }, opener: $.model.known.screen?.opener ?? "" }).pipe(Command.asNoop)),
      ClickedStart: ({ target }) => $.evolve({}).run(StartSignIn.make({ target, opener: null }).pipe(Command.asNoop)),
      ClickedCancel: ({ target }) => $.evolve({}).run(CancelSignIn.make({ target }).pipe(Command.asNoop)),
      ClickedShow: ({ attempt }) => $.evolve({}).run(ShowWindow.make({ attempt }).pipe(Command.asNoop)),
    }),
  subscriptions: ({ model: { known } }) => [
    Subscription.make("known", Stream.map(knowns, (known) => Message.Changed({ known }))),
    Subscription.make("reading", Stream.drain(reading)),
    ...(known.behind ? [Subscription.make("behind", Stream.drain(Stream.fromEffect(catchUp)))] : []),
    ...known.signIns.flatMap((held) => (held.attempt === null || phaseOf(held) === undefined ? [] : [Subscription.make("follow", held.attempt, (attempt) => Stream.drain(Stream.fromEffect(follow(attempt))))])),
    ...[...new Set(known.signIns.flatMap((held) => pausesUntil(held) ?? []))].map((until) => Subscription.make("pausing", until, (until) => Stream.drain(Stream.fromEffect(rest(until))))),
    ...known.signIns.flatMap((held) => (coolsUntil(held) === null ? [] : [Subscription.make("cooling", [held.integration, held.account ?? ""], ([integration, account]) => Stream.drain(Stream.fromEffect(coolDown({ integration, account: account === "" ? null : account }))))])),
  ],
  view: (h, { known, drawn }) => {
    const { waiting } = h.props;
    const { screen } = drawn;
    const quiet = { variant: "outline", size: "sm" } as const;
    const main = (label: string, onPress: typeof Message.Type) => Button(h, { size: "sm", props: { disabled: waiting, focusableWhenDisabled: true }, onPress }).children(label);

    const sites = (dialog: DialogParts) =>
      DialogContent(
        h,
        dialog,
        { closeLabel: connectCopy.close, class: "max-w-[min(28rem,calc(100%-2rem))]" },
        DialogHeader(h).children(DialogTitle(h, dialog).class("pr-8").children(connectCopy.addTitle), DialogDescription(h, dialog).children(connectCopy.addText)),
        h.ul.attr("role", "list").class("divide-y overflow-hidden rounded-[10px] border").children(
          connectable(drawn).map(({ integration, label, logo }) => {
            const holder = holderOf(drawn, integration);
            const words = (text: string) => h.span.class("flex min-w-0 grow flex-col text-left").children(h.span.class("truncate text-sm leading-5 font-medium").children(label), h.span.class("text-muted-foreground truncate text-sm leading-5").children(text));
            return h.li.key(integration).children(
              holder === null
                ? h.button
                    .attr("type", "button")
                    .class("hover:bg-muted/50 focus-visible:ring-ring/50 flex w-full items-center gap-3 px-4 py-3 outline-none focus-visible:ring-3 focus-visible:ring-inset")
                    .on("click", Message.PickedSite({ integration }))
                    .children(tile(h, logo), words(connectCopy.opensWindow), Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4 shrink-0" }))
                : h.div.class("text-muted-foreground flex items-center gap-3 px-4 py-3").children(tile(h, logo, { class: "opacity-50" }), words(holder.label), StateBadge(h, holder.state)),
            );
          }),
        ),
      );

    const framed = (dialog: DialogParts, { logo }: Named, { title, text, unsent }: Words, ...rest: ReadonlyArray<View.Content<typeof Message.Type>>) =>
      DialogContent(
        h,
        dialog,
        { closeLabel: connectCopy.close },
        tile(h, logo),
        DialogHeader(h).attr("aria-live", "polite").children(DialogTitle(h, dialog).children(title), DialogDescription(h, dialog).class("text-pretty").children(...wholeWords(h, text)), unsent === undefined ? null : h.p.key("unsent").attr("data-slot", "sign-in-unsent").class("text-destructive text-sm text-pretty").children(unsent)),
        ...rest,
      );

    const footer = (...buttons: ReadonlyArray<View.Content<typeof Message.Type> | null>) => DialogFooter(h).key("footer").children(...buttons);

    const leave = (dialog: DialogParts, label: string) => Button(h, { ...quiet, element: dialog.close(h.button) }).children(label);

    const ask = (dialog: DialogParts, target: Target, named: Named) => {
      const { site, label } = named;
      const words = label === null ? { title: connectCopy.connectTitle(site), text: connectCopy.connectText(site) } : { title: connectCopy.repairTitle(site), text: connectCopy.repairText(label) };
      return framed(dialog, named, words, footer(main(label === null ? connectCopy.connect : connectCopy.repair, Message.ClickedStart({ target }))));
    };

    const running = (dialog: DialogParts, held: Held, named: Named) => {
      const { attempt } = held;
      return framed(
        dialog,
        named,
        { ...runningWords(held, named), unsent: held.unsent === null ? undefined : unsentText[held.unsent] },
        steps(h, progress[phaseOf(held) ?? "opening"]),
        footer(
          Button(h, { ...quiet, onPress: Message.ClickedCancel({ target: targetOf(held) }) }).children(connectCopy.cancel),
          held.step._tag === "Waiting" && attempt !== null ? main(connectCopy.show, Message.ClickedShow({ attempt })) : null,
        ),
      );
    };

    const ended = (dialog: DialogParts, held: Held, named: Named) => {
      if (held.step._tag === "Other") {
        const connected = namedIn(drawn, { ...targetOf(held), account: held.step.account });
        return framed(dialog, named, { title: connectCopy.otherTitle(connected.label ?? named.site), text: connectCopy.otherText(named.site, named.label ?? named.site) }, footer(leave(dialog, connectCopy.finished)));
      }
      return framed(
        dialog,
        named,
        { title: endTitle(held, named.site), text: endText(held, named) ?? "" },
        footer(leave(dialog, connectCopy.close), canTryAgain(held) ? main(connectCopy.tryAgain, Message.ClickedStart({ target: targetOf(held) })) : null),
      );
    };

    const content = (dialog: DialogParts) => {
      if (screen === null) return null;
      if (screen.of === "sites") return sites(dialog);
      const named = namedIn(drawn, screen.of);
      if (screen.of.asks) return ask(dialog, targetOf(screen.of), named);
      const held = shownSignIn(drawn);
      if (held === null) return null;
      return isRunning(held) ? running(dialog, held, named) : ended(dialog, held, named);
    };

    return Dialog(h, { key: "sign-in", open: known.screen !== null, returnsFocus: false, onClose: Message.Closed(), view: (dialog) => h.div.class("contents").onMount(IgnoreRepeatedPress()).children(content(dialog)) });
  },
});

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
  subscriptions: () => [Subscription.make("known", Stream.map(knowns, (known) => AddMessage.Changed({ shown: canAdd(known) && (known.accounts?.length ?? 0) + known.signIns.filter(({ dismissed }) => !dismissed).length > 0 })))],
  view: (h, { shown }) =>
    h.div.attr("data-part", "add").class("ml-auto shrink-0").children(
      shown ? Button(h, { variant: "outline", size: "sm", props: { disabled: h.props.waiting, focusableWhenDisabled: true }, onPress: AddMessage.Clicked() }).children(Icon(h, PlusIcon), connectCopy.add) : null,
    ),
});
