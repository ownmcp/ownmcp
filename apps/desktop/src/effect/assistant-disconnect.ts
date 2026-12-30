import { ConnectRequest, Disconnected } from "@ownmcp.dev/actions/clients";
import { accessEnded, affected, entriesGone, entriesLeft, namesWithoutEntry, strayEnded } from "@ownmcp.dev/actions/reports";
import { defaultProfile } from "@ownmcp.dev/contracts/profile";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { mac } from "$lib/platform.ts";
import { allOf, copyLine, CopyTextButton, header, LineWithLink, statusLine, TextBox, textOf, untilArmed } from "./assistant-dialog.ts";
import { DisconnectAssistant, Disconnection, disconnectionOf, ForgetDisconnection } from "./assistant-disconnect-run.ts";
import { type Left, leftIn, mayHaveAccess, type Screen, screenOf } from "./assistant-disconnect-screen.ts";
import { type LocalClientId, nameOf, programOf } from "./assistant-programs.ts";
import { disconnecting, failureText } from "./catalog.ts";
import { CopyText } from "./copy.ts";
import { ProgramLogo } from "./logo.ts";
import { failureLine } from "./pages/lines.ts";
import { AppRoute } from "./routes.ts";
import { Button } from "./ui/button.ts";
import { Dialog, DialogBody, DialogContent, DialogFooter, type DialogParts } from "./ui/dialog.ts";

const copy = {
  title: (names: ReadonlyArray<string>) => `Disconnect ${allOf(names)}?`,
  where: "On this device",
  ends: "Ends",
  endsText: (name: string) => `Every connection that OwnMCP set up for ${name}. A step that is still running can take about a minute to end.`,
  stays: "Stays",
  staysText: (name: string) => `Your accounts stay connected in OwnMCP. What ${name} may do with them comes back when you connect it again.`,
  shared: (names: ReadonlyArray<string>) => (names.length === 1 ? `${allOf(names)} uses the same profile. It loses its access too.` : `${allOf(names)} use the same profile. They lose their access too.`),
  disconnect: "Disconnect",
  disconnecting: "Disconnecting",
  late: "This can take about a minute. OwnMCP removes its entry and waits for steps that are still running, for example the start of a browser.",
  ended: (name: string) => `${name} is disconnected`,
  check: (name: string) => `Check the settings of ${name}`,
  endedOwn: (name: string) => `OwnMCP ended every connection it set up for ${name}.`,
  gone: (name: string, others: ReadonlyArray<string>) => (others.length === 0 ? "Its settings have no entry for OwnMCP any more." : entriesGone([name, ...others])),
  left: "Left over",
  leftText: {
    there: (name: string) => `The entry for OwnMCP in the settings of ${name}.`,
    extension: (name: string) => `The extension OwnMCP in ${name}.`,
    maybe: (name: string) => `The entry for OwnMCP may still be in the settings of ${name}.`,
    other: (name: string) => `The settings of ${name} have another entry with the name ownmcp. OwnMCP left it as it is. If it starts OwnMCP with another profile, ${name} may still have access.`,
    changed: (name: string) => `The entry for OwnMCP in the settings of ${name}. It was changed, so OwnMCP left it as it is. If it names another profile, ${name} may still have access.`,
    unreadable: (name: string) => `OwnMCP cannot read the settings of ${name}. The entry for OwnMCP may still be there. If it names another profile, ${name} may still have access.`,
    failed: (name: string) => `OwnMCP could not remove its entry from the settings of ${name}.`,
  } satisfies { readonly [entry in Left["entry"]]: (name: string) => string },
  leftIn: (file: string) => `The entry for OwnMCP in ${file}.`,
  extensionIn: (name: string, file: string) => `The extension OwnMCP in ${name}, in ${file}.`,
  step: "Your step",
  paste: `To remove the entry, copy the text, paste it into ${mac ? "the Terminal app and press Return" : "a terminal and press Enter"}.`,
  uninstall: (name: string) => `In ${name}, open Settings, then "Desktop app", select "Manage" next to "Extensions" and uninstall OwnMCP.`,
  remove: (key: string, file: string) => `Remove ${key} from ${file}.`,
  byHand: "A program with the same name used OwnMCP through a setup by hand in the last 30 days. It may still have access.",
  show: "Show it",
  again: "Try again",
  cancel: "Cancel",
  close: "Close",
  done: "Done",
};

export const disconnectLabel = { idle: copy.disconnect, running: copy.disconnecting };

const DisconnectMessage = UiSchema.TaggedEnum({
  Changed: { disconnection: Schema.NullOr(Disconnection) },
  Armed: {},
  ClickedDisconnect: { confirmed: Schema.NullOr(Schema.Array(Schema.String)), before: Schema.NullOr(Disconnected) },
  ToggledText: {},
  ClickedCopy: { text: Schema.String },
  Copied: { done: Schema.Boolean },
  RequestedClose: {},
  Closed: {},
});

const DisconnectEvents = UiSchema.TaggedEnum({ Ended: {}, Dismissed: {}, Closed: {} });

export const facts = <Msg>(h: Html.H<Msg>, label: string, rows: ReadonlyArray<readonly [string, string]>) =>
  DialogBody(
    h,
    { key: "facts", label },
    h.dl.class("grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 leading-5").children(
      rows.flatMap(([term, text], at) => [h.dt.key(`${at} ${term}`).class("font-medium").children(term), h.dd.key(`${at} ${term} text`).class("text-muted-foreground text-pretty wrap-anywhere").children(text)]),
    ),
  );

const leftRows = (name: string, { entry, step, beside, also }: Left): ReadonlyArray<readonly [string, string]> => [
  [copy.left, copy.leftText[entry](name)],
  ...(step === null ? [] : [[copy.step, entry === "extension" ? copy.uninstall(name) : step.step.command === undefined ? copy.remove(step.step.key, step.destination) : copy.paste] as const]),
  ...also.flatMap(({ destination, reason, step: { key } }) =>
    reason === "extension"
      ? ([[copy.left, copy.extensionIn(name, destination)], [copy.step, copy.uninstall(name)]] as const)
      : ([[copy.left, copy.leftIn(destination)], [copy.step, copy.remove(key, destination)]] as const),
  ),
  ...(beside === null ? [] : [[copy.left, copy.leftText[beside](name)] as const]),
];

const sideEffects = (client: LocalClientId, result: Disconnected) => [...("destination" in result ? affected(result) : []), ...accessEnded(result), ...entriesLeft(result.otherEntries), ...strayEnded(client, result.closedProfile)];

export const DisconnectDialogNoDeps = Html.component({
  name: "DisconnectDialog",
  props: Schema.Struct({ open: Schema.Boolean, client: Schema.NullOr(ConnectRequest.fields.client) }),
  model: Schema.Struct({ disconnection: Schema.NullOr(Disconnection), armed: Schema.Boolean, unfolded: Schema.Boolean, copied: Schema.NullOr(Schema.Boolean) }),
  message: DisconnectMessage,
  events: DisconnectEvents,
}).make({
  init: () => ({ disconnection: null, armed: false, unfolded: false, copied: null }),
  update: ($, message) =>
    DisconnectMessage.match(message, {
      Changed: ({ disconnection }) => {
        const next = $.evolve({ disconnection, armed: false, unfolded: false, copied: null });
        return $.props.open && disconnection?.step === "answered" ? next.emit(DisconnectEvents.Ended()) : next;
      },
      Armed: () => $.evolve({ armed: true }),
      ClickedDisconnect: ({ confirmed, before }) => ($.props.client === null ? $ : $.evolve({}).run(DisconnectAssistant.make({ client: $.props.client, confirmed, before }).pipe(Command.asNoop))),
      ToggledText: () => $.evolve({ unfolded: !$.model.unfolded }),
      ClickedCopy: ({ text }) => $.evolve({ copied: null }).run(CopyText.make({ text }).pipe(Command.map((done) => DisconnectMessage.Copied({ done })))),
      Copied: ({ done }) => $.evolve({ copied: done, unfolded: $.model.unfolded || !done }),
      RequestedClose: () => $.emit(DisconnectEvents.Dismissed()),
      Closed: () => ($.props.client === null ? $ : $.emit(DisconnectEvents.Closed()).run(ForgetDisconnection.make({ client: $.props.client }).pipe(Command.asNoop))),
    }),
  subscriptions: ({ props: { open, client }, model: { disconnection, armed } }) => {
    const screen = screenOf(disconnection);
    const asks = open && !armed && screen.kind === "others" && !screen.running;
    return [
      ...(client === null ? [] : [Subscription.make(`disconnection ${client}`, Stream.map(disconnectionOf(client), (disconnection) => DisconnectMessage.Changed({ disconnection })))]),
      ...(asks ? [Subscription.make("arm", Stream.fromEffect(Effect.as(Effect.sleep(untilArmed), DisconnectMessage.Armed())))] : []),
    ];
  },
  view: (h, model) => {
    const { client, open } = h.props;
    const { armed, copied, unfolded } = model;
    const press = ({ running }: Screen, label: string, off: boolean, confirmed: ReadonlyArray<string> | null, before: Disconnected | null) =>
      Button(h, { size: "sm", props: { disabled: running || off, focusableWhenDisabled: true }, onPress: DisconnectMessage.ClickedDisconnect({ confirmed, before }) }).children(running ? copy.disconnecting : label);
    const leave = (dialog: DialogParts, label: string) => Button(h, { variant: "outline", size: "sm", element: dialog.close(h.button) }).children(label);
    const news = (name: string, { late, failure }: Screen) => [late ? statusLine(h, copy.late) : null, failure === null ? null : failureLine(h, failureText(failure.error, disconnecting(allOf([name, ...failure.others.map((id) => nameOf({ id }))]), failure.others.length > 0)))];
    const asking = (dialog: DialogParts, name: string, screen: Extract<Screen, { readonly kind: "ask" | "others" }>) => {
      const others = screen.kind === "others" ? screen.others : [];
      const names = others.map((id) => nameOf({ id }));
      const title = copy.title([name, ...names]);
      return [
        header(h, dialog, title, screen.kind === "others" ? copy.shared(names) : copy.where),
        screen.kind === "others"
          ? null
          : facts(h, title, [
              [copy.ends, copy.endsText(name)],
              [copy.stays, copy.staysText(name)],
            ]),
        ...news(name, screen),
        DialogFooter(h).children(leave(dialog, screen.running ? copy.close : copy.cancel), press(screen, copy.disconnect, screen.kind === "others" && !armed, screen.kind === "others" ? others : null, null)),
      ];
    };
    const ended = (dialog: DialogParts, client: LocalClientId, name: string, screen: Extract<Screen, { readonly kind: "ended" }>) => {
      const { result } = screen;
      const left = leftIn(result);
      const without = namesWithoutEntry(result.otherEntries);
      const text = left?.step?.step.command === undefined ? null : textOf(left.step.step);
      const [title, about] = mayHaveAccess(left) ? [copy.check(name), copy.endedOwn(name)] : [copy.ended(name), left === null ? copy.gone(name, without) : null];
      return [
        header(h, dialog, title, about),
        left === null ? null : facts(h, title, leftRows(name, left)),
        text === null ? null : TextBox(h, { label: copy.step, text, unfolded, onToggle: DisconnectMessage.ToggledText() }),
        left === null || without.length === 0 ? null : statusLine(h, entriesGone(without)),
        ...sideEffects(client, result).map((line) => statusLine(h, line)),
        result.maybeByHand === undefined ? null : LineWithLink(h, { text: copy.byHand, href: AppRoute.Assistant.href({ params: { id: defaultProfile } }), label: copy.show }),
        ...news(name, screen),
        text === null ? null : copyLine(h, copied),
        DialogFooter(h).children(
          ...(text !== null
            ? [leave(dialog, copy.done), CopyTextButton(h, { copied, onCopy: DisconnectMessage.ClickedCopy({ text }) })]
            : left?.again === true
              ? [leave(dialog, copy.done), press(screen, copy.again, false, null, result)]
              : [Button(h, { size: "sm", element: dialog.close(h.button) }).children(copy.done)]),
        ),
      ];
    };
    const content = (dialog: DialogParts, client: LocalClientId) => {
      const { name } = programOf(client);
      const screen = screenOf(model.disconnection);
      return [ProgramLogo(h, { id: client }), ...(screen.kind === "ended" ? ended(dialog, client, name, screen) : asking(dialog, name, screen))];
    };
    return Dialog(h, {
      key: "disconnect",
      open: open && client !== null,
      onClose: DisconnectMessage.RequestedClose(),
      onClosed: DisconnectMessage.Closed(),
      view: (dialog) => h.div.class("contents").children(client === null ? null : DialogContent(h, dialog, { closeLabel: copy.close }, ...content(dialog, client))),
    });
  },
});

export const DisconnectDialog = DisconnectDialogNoDeps.pipe(Component.provide([CopyText.layer, DisconnectAssistant.layer, ForgetDisconnection.layer]));
