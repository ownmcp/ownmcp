import { RouteShown } from "@ownmcp.dev/contracts/tailscale";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import type * as View from "effect/ui/View";
import { waitingText } from "$lib/current.ts";
import { enginePhases } from "$lib/shell.ts";
import { copyLine } from "../assistant-dialog.ts";
import { elsewhereProgram } from "../assistant-elsewhere.ts";
import { nameOf } from "../assistant-programs.ts";
import { failureText, places, turningRoute } from "../catalog.ts";
import { CopyButton, CopyText } from "../copy.ts";
import { integrationCopy, pasted } from "../integration-copy.ts";
import { ProgramLogo } from "../logo.ts";
import { guideAddress, networkCopy, type RouteButton, type RouteView, stillSame, titleOf, viewOf } from "../private-network.ts";
import { routeReadsOften, turnRoute } from "../private-network-run.ts";
import { Counted, countedLine } from "../registration-count.ts";
import { readRegistrations } from "../registration-reads.ts";
import { AppRoute } from "../routes.ts";
import { Button } from "../ui/button.ts";
import { Icon } from "../ui/icon.ts";
import { CheckIcon, ChevronRightIcon } from "../ui/icons.ts";
import { Label } from "../ui/label.ts";
import { Switch } from "../ui/switch.ts";
import { cn } from "../ui/utils.ts";
import { failureLine, quietLine, waitingOrFailure } from "./lines.ts";
import { rereadingAside } from "./reads.ts";

const Control = Schema.Literals(["address", "command", "link", "again", "setUp", "guide"]);

type Control = typeof Control.Type;

const NetworkMessage = UiSchema.TaggedEnum({
  ChangedEngine: { phase: Schema.String },
  Read: { shown: RouteShown, held: Schema.NullOr(Control) },
  Failed: { failure: Schema.NullOr(Schema.String) },
  Pressed: { on: Schema.Boolean, button: Schema.NullOr(Schema.String) },
  Turned: { shown: RouteShown, held: Schema.NullOr(Control), at: Schema.Number },
  Refused: { failure: Schema.String },
  ClickedCopy: { control: Control, text: Schema.String },
  Copied: { control: Control, done: Schema.Boolean },
  Focused: {},
  Counted: { counted: Counted },
  FailedCount: { failure: Schema.NullOr(Schema.String) },
  ClickedSetUp: {},
});

const NetworkEvents = UiSchema.TaggedEnum({ AskedSetUp: {} });

const Model = Schema.Struct({
  phase: Schema.NullOr(Schema.String),
  shown: Schema.NullOr(RouteShown),
  failure: Schema.NullOr(Schema.String),
  pending: Schema.NullOr(Schema.Struct({ on: Schema.Boolean, button: Schema.NullOr(Schema.String) })),
  refusal: Schema.NullOr(Schema.String),
  same: Schema.NullOr(Schema.Number),
  copied: Schema.NullOr(Schema.Struct({ control: Control, done: Schema.Boolean })),
  counted: Schema.NullOr(Counted),
  countFailure: Schema.NullOr(Schema.String),
});

type Model = typeof Model.Type;

const heldControl = () => Control.literals.find((control) => control === document.activeElement?.closest("[data-control]")?.getAttribute("data-control")) ?? null;

class TurnRoute extends Command.Service<TurnRoute>()("ownmcp/TurnRoute", {
  args: { on: Schema.Boolean, button: Schema.NullOr(Schema.String) },
  success: NetworkMessage,
}) {
  static readonly layer = this.toLayer(({ on, button }) =>
    Effect.match(turnRoute(on), {
      onFailure: (error) => NetworkMessage.Refused({ failure: failureText(error, turningRoute(on, button)) }),
      onSuccess: (shown) => NetworkMessage.Turned({ shown, held: heldControl(), at: Date.now() }),
    }),
  );
}

const counting = Effect.map(readRegistrations, (read): Counted => ("unread" in read ? read : { count: read.registrations.length }));

const StateRow = Html.ref("PrivateNetwork.state", "div");

const isMoved = (before: RouteShown | null, { on, state, address }: RouteShown) => before === null || before.on !== on || before.state !== state || before.address !== address;

const controlsOf = ({ address, command, button }: RouteView): ReadonlyArray<Control> => ["guide", ...(address === null ? [] : (["address", "setUp"] as const)), ...(command === null ? [] : ["command" as const]), ...(button === null ? [] : [button.kind])];

const linkNote = (copied: boolean | null, address: string) => (copied === null ? null : pasted(copied, address.replace("https://", "")));

const row = "flex min-h-14 items-center px-4";

const title = "text-sm leading-5 font-medium";

const line = "text-muted-foreground text-xs leading-4 text-pretty wrap-break-word";

const stateId = "route-state";

const switchId = "tailscale-https";

const reachId = "tailscale-https-reach";

const guideId = "network-guide";

const card = "bg-background divide-y overflow-hidden rounded-[10px] border";

export const PrivateNetworkNoDeps = Html.component({
  name: "PrivateNetwork",
  props: Schema.Struct({ every: Schema.Number }),
  model: Model,
  message: NetworkMessage,
  events: NetworkEvents,
}).make({
  init: () => ({ phase: null, shown: null, failure: null, pending: null, refusal: null, same: null, copied: null, counted: null, countFailure: null }),
  update: ($, message) => {
    const arrive = (shown: RouteShown, held: Control | null, change: Partial<Model> = {}) => {
      const moved = isMoved($.model.shown, shown);
      const evolved = $.evolve({ shown, failure: null, ...(moved ? { refusal: null, same: null, copied: $.model.copied?.control === "guide" ? $.model.copied : null } : {}), ...change });
      return held === null || controlsOf(viewOf(shown)).includes(held) ? evolved : evolved.run(HtmlCommand.focus(StateRow, () => NetworkMessage.Focused()));
    };
    return NetworkMessage.match(message, {
      ChangedEngine: ({ phase }) => $.evolve({ phase }),
      Read: ({ shown, held }) => ($.model.pending === null ? arrive(shown, held) : $),
      Failed: ({ failure }) => $.evolve({ failure }),
      Pressed: ({ on, button }) => ($.model.pending !== null || $.model.phase !== "running" ? $ : $.evolve({ pending: { on, button }, refusal: null, same: null }).run(TurnRoute.make({ on, button }))),
      Turned: ({ shown, held, at }) => arrive(shown, held, { pending: null, ...($.model.pending?.button == null || isMoved($.model.shown, shown) ? {} : { same: at }) }),
      Refused: ({ failure }) => $.evolve({ pending: null, refusal: failure }),
      ClickedCopy: ({ control, text }) => $.evolve({ copied: null }).run(CopyText.make({ text }).pipe(Command.map((done) => NetworkMessage.Copied({ control, done })))),
      Copied: ({ control, done }) => $.evolve({ copied: { control, done } }),
      Focused: () => $,
      Counted: ({ counted }) => $.evolve({ counted, countFailure: null }),
      FailedCount: ({ failure }) => $.evolve({ countFailure: failure }),
      ClickedSetUp: () => $.emit(NetworkEvents.AskedSetUp()),
    });
  },
  subscriptions: ({ props: { every }, model }) => [
    Subscription.make(
      `assistants ${every}`,
      rereadingAside(counting, places.assistants, every).pipe(Stream.map((read) => ("failure" in read ? NetworkMessage.FailedCount({ failure: read.failure }) : NetworkMessage.Counted({ counted: read.answer })))),
    ),
    Subscription.make(
      "engine",
      enginePhases.pipe(Stream.map((phase) => NetworkMessage.ChangedEngine({ phase }))),
    ),
    model.pending === null &&
      Subscription.make(
        "route",
        routeReadsOften.pipe(Stream.map((read) => ("failure" in read ? NetworkMessage.Failed({ failure: read.failure }) : NetworkMessage.Read({ shown: read.answer, held: heldControl() })))),
      ),
  ],
  view: (h, model) => {
    const { phase, shown, pending, refusal } = model;
    const reading = waitingOrFailure(h, { loaded: shown !== null, waiting: phase === null ? null : waitingText(phase), failure: model.failure });
    if (shown === null) return h.div.class("contents").children(reading);
    const view = viewOf(shown);
    const waits = pending !== null || phase !== "running";
    const copiedOf = (control: Control) => (model.copied?.control === control ? model.copied.done : null);
    const text = [view.text, model.same === null ? null : stillSame(model.same)].filter((part) => part !== null).join(" ");
    const options = { variant: "outline", class: "h-7 shrink-0 rounded-lg px-2.5" } as const;
    const copyLink = (control: "link" | "guide", address: string) => {
      const copied = copiedOf(control) === true;
      return Button(h, { ...options, onPress: NetworkMessage.ClickedCopy({ control, text: address }) }).key(control).attr("data-control", control).children(copied ? Icon(h, CheckIcon) : null, copied ? integrationCopy.copied : integrationCopy.copy);
    };
    const buttonFor = (button: RouteButton) => {
      if (button.kind === "again") return Button(h, { ...options, props: { disabled: waits, focusableWhenDisabled: true }, onPress: NetworkMessage.Pressed({ on: button.on, button: button.label }) }).key("again").attr("data-control", "again").children(button.label);
      return copyLink("link", button.address);
    };
    const chevron = h.span.class("flex size-8 shrink-0 items-center justify-center").children(Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4" }));
    const leading = "hover:bg-muted/50 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset";
    const section = (id: string, name: string, content: View.Content<typeof NetworkMessage.Type>) =>
      h.section.key(id).class("flex flex-col gap-2").attr("aria-labelledby", id).children(h.h2.attr("id", id).class("text-muted-foreground text-xs leading-4 font-medium").children(name), h.div.class(card).children(content));
    const setUp = () => {
      const ready = view.address !== null;
      const about = ready ? networkCopy.setUpReady : shown.state === "unmeasured" ? titleOf("unmeasured") : networkCopy.setUpLater;
      const content = [
        ProgramLogo(h, { id: elsewhereProgram }, ready ? {} : { logo: "bg-ring" }),
        h.span.class("flex min-w-0 grow flex-col").children(h.span.class(cn(title, !ready && "text-muted-foreground")).children(nameOf({ id: elsewhereProgram })), h.span.class(line).children(about)),
      ];
      return ready
        ? h.button.key("ready").class(cn(row, "w-full gap-3 py-2 text-left", leading)).attrs({ type: "button", "aria-haspopup": "dialog", "data-control": "setUp" }).on("click", NetworkMessage.ClickedSetUp()).children(...content, chevron)
        : h.div.key("later").class(cn(row, "gap-3 py-2")).children(...content);
    };
    const connected = () => {
      const { value, text: note, leads } = countedLine(model.counted, model.countFailure);
      const content = [
        h.span.class("flex min-w-0 grow flex-col").children(h.span.class(title).children(networkCopy.assistants), note === null ? null : h.span.class(line).attr("role", leads ? undefined : "status").children(note)),
        value === null ? null : h.span.class("text-muted-foreground shrink-0 text-sm leading-5 tabular-nums").children(value),
      ];
      return leads ? h.a.key("leads").class(cn(row, "gap-3 py-2", leading)).attr("href", AppRoute.Assistants.href()).children(...content, h.span.class("-ml-2 flex").children(chevron)) : h.div.key("stays").class(cn(row, "gap-3 py-2")).children(...content);
    };
    return h.div.class("contents").children(
      quietLine(h, networkCopy.intro),
      h.div.key("route").class(card).children(
        h.div.key("switch").class(`${row} gap-3 py-2`).children(
          h.div.class("flex min-w-0 grow flex-col").children(Label(h, { class: title }).attr("for", switchId).children(networkCopy.route), h.p.attr("id", reachId).class(`${line} max-w-prose`).children(networkCopy.reach)),
          Switch(h, {
            props: { checked: pending?.on ?? shown.on, disabled: shown.state === "unmeasured", readOnly: waits },
            onToggle: ({ checked }) => NetworkMessage.Pressed({ on: checked, button: null }),
            class: "data-readonly:cursor-not-allowed data-readonly:opacity-50",
          }).attrs({ id: switchId, "aria-describedby": `${reachId} ${stateId}` }),
        ),
        h.div.key("state").ref(StateRow).attr("tabindex", "-1").class(`${row} gap-4 py-2.5 outline-none`).children(
          h.div.class("flex min-w-0 grow flex-col").children(
            h.div.attrs({ id: stateId, role: "status" }).children(
              h.p.class(`${title} flex items-center gap-2`).children(view.acts ? h.span.class("bg-destructive size-1.5 shrink-0 rounded-full").attr("aria-hidden", "true") : null, h.span.class("min-w-0").children(view.title)),
              text === "" ? null : h.p.class(line).children(text),
            ),
            view.command === null
              ? null
              : h.div.key("command").class("flex flex-col items-start").children(
                  h.div.class("bg-muted mt-1.5 flex max-w-full items-center gap-1 rounded-md py-0.5 pr-0.5 pl-2.5").children(
                    h.code.class("selectable min-w-0 font-mono text-xs leading-5 wrap-anywhere").children(view.command),
                    CopyButton(h, { label: networkCopy.copyCommand, copied: copiedOf("command"), onCopy: NetworkMessage.ClickedCopy({ control: "command", text: view.command }), size: "icon-xs", class: "text-muted-foreground shrink-0", icon: "size-3.5" }).attr("data-control", "command"),
                  ),
                  copyLine(h, copiedOf("command"), "mt-1 text-xs leading-4"),
                ),
            view.button?.kind === "link" ? h.p.key("link").attr("role", "status").class(line).children(linkNote(copiedOf("link"), view.button.address)) : null,
          ),
          view.button === null ? null : buttonFor(view.button),
        ),
        h.div.key("address").class(`${row} gap-3 py-2`).children(
          h.p.class(`${title} shrink-0`).children(networkCopy.address),
          view.address === null
            ? h.p.key("none").class("text-muted-foreground min-w-0 grow text-right text-sm leading-5").children(networkCopy.noAddress)
            : h.div.key("ready").class("flex min-w-0 grow flex-col items-end").children(
                h.div.class("flex max-w-full items-center gap-1.5").children(
                  h.p.class("selectable min-w-0 text-right font-mono text-[13px] leading-5 wrap-anywhere").children(view.address),
                  CopyButton(h, { label: networkCopy.copyAddress, copied: copiedOf("address"), onCopy: NetworkMessage.ClickedCopy({ control: "address", text: view.address }), class: "text-muted-foreground -mr-1.5 shrink-0" }).attr("data-control", "address"),
                ),
                copyLine(h, copiedOf("address"), "text-right text-xs leading-4"),
              ),
        ),
        h.div.key("sign-in").class(`${row} gap-3 py-2`).children(h.div.class("flex min-w-0 grow flex-col").children(h.p.class(title).children(networkCopy.signIn), h.p.class(`${line} max-w-prose`).children(networkCopy.signInText))),
      ),
      refusal === null ? null : failureLine(h, refusal),
      reading,
      section("network-set-up", networkCopy.setUp, setUp()),
      section("network-connected", networkCopy.connected, connected()),
      h.section.key(guideId).class(card).attr("aria-labelledby", guideId).children(
        h.div.class(`${row} gap-3 py-2`).children(
          h.div.class("flex min-w-0 grow flex-col").children(h.p.attr("id", guideId).class(title).children(networkCopy.guide), h.p.attr("role", "status").class(line).children(linkNote(copiedOf("guide"), guideAddress) ?? networkCopy.guideText)),
          copyLink("guide", guideAddress).attr("aria-describedby", guideId),
        ),
      ),
    );
  },
});

export const PrivateNetwork = PrivateNetworkNoDeps.pipe(Component.provide([TurnRoute.layer, CopyText.layer]));
