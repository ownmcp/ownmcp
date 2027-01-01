import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { header, untilArmed } from "./assistant-dialog.ts";
import { facts } from "./assistant-disconnect.ts";
import { failureText, places } from "./catalog.ts";
import { failureLine } from "./pages/lines.ts";
import { Removal, RemoveRegistrations } from "./registration-reads.ts";
import { NeutralLogo, quoted } from "./registration-view.ts";
import { Button } from "./ui/button.ts";
import { ComeIntoView, Dialog, DialogContent, DialogFooter, LeaveButton } from "./ui/dialog.ts";

const copy = {
  where: "On your private network",
  facts: [
    ["Ends", "Its sign-in and its access to your accounts. A step that is still running can take about a minute to end."],
    ["Stays", "Your accounts, and what this assistant did in Activity."],
    ["Return", "It can sign in again while Tailscale HTTPS is on. To keep it out, turn Tailscale HTTPS off."],
  ],
  remove: "Remove",
  cancel: "Cancel",
  close: "Close",
} as const;

export const removeLabel = copy.remove;

const RemoveMessage = UiSchema.TaggedEnum({ Armed: {}, ClickedRemove: {}, Ended: { removal: Removal }, RequestedClose: {} });

const RemoveEvents = UiSchema.TaggedEnum({ Removed: {}, Dismissed: {} });

export const RemoveQuestion = Html.component({
  name: "RemoveQuestion",
  props: Schema.Struct({ open: Schema.Boolean, clientId: Schema.String, assistant: Schema.String }),
  model: Schema.Struct({ armed: Schema.Boolean, removing: Schema.Boolean, failure: Schema.NullOr(Schema.String) }),
  message: RemoveMessage,
  events: RemoveEvents,
})
  .make({
    init: () => ({ armed: false, removing: false, failure: null }),
    update: ($, message) =>
      RemoveMessage.match(message, {
        Armed: () => $.evolve({ armed: true }),
        ClickedRemove: () =>
          !$.model.armed || $.model.removing ? $ : $.evolve({ removing: true, failure: null }).run(RemoveRegistrations.make({ registrations: [$.props.clientId] }).pipe(Command.map((removal) => RemoveMessage.Ended({ removal })))),
        Ended: ({ removal: { error } }) => (error === null ? $.emit(RemoveEvents.Removed()) : $.evolve({ removing: false, failure: failureText(error, places.removeAssistant) })),
        RequestedClose: () => $.evolve({ armed: false, failure: null }).emit(RemoveEvents.Dismissed()),
      }),
    subscriptions: ({ props: { open }, model: { armed } }) => (open && !armed ? [Subscription.make("arm", Stream.fromEffect(Effect.as(Effect.sleep(untilArmed), RemoveMessage.Armed())))] : []),
    view: (h, { armed, removing, failure }) => {
      const { open, assistant } = h.props;
      return Dialog(h, {
        key: "remove",
        open,
        onClose: RemoveMessage.RequestedClose(),
        view: (dialog) =>
          h.div.class("contents").children(DialogContent(
            h,
            dialog,
            {
              closeLabel: copy.close,
              label: `${copy.remove} “${assistant}”?`,
              logo: NeutralLogo(h),
              footer: DialogFooter(h, { apart: true }).children(
                LeaveButton(h, dialog, removing ? copy.close : copy.cancel),
                Button(h, { size: "sm", props: { disabled: removing || !armed, focusableWhenDisabled: true }, onPress: RemoveMessage.ClickedRemove() }).children(copy.remove),
              ),
            },
            header(h, dialog, h.span.children(`${copy.remove} `, quoted(h, assistant), "?"), copy.where, { class: "wrap-anywhere" }),
            facts(h, copy.facts),
            failure === null ? null : failureLine(h, failure).onMount(ComeIntoView()),
          )),
      });
    },
  })
  .pipe(Component.provide([RemoveRegistrations.layer]));
