import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Site } from "./access/contract.ts";
import { accountCopy } from "./account-copy.ts";
import { header, untilArmed } from "./assistant-dialog.ts";
import { facts } from "./assistant-disconnect.ts";
import { failureText, places } from "./catalog.ts";
import { Logo } from "./logo.ts";
import { failureLine } from "./pages/lines.ts";
import { deleteRecording } from "./recording-reads.ts";
import { momentText, Recorded, recordingCopy } from "./recordings.ts";
import { Button } from "./ui/button.ts";
import { ComeIntoView, Dialog, DialogContent, DialogFooter, LeaveButton } from "./ui/dialog.ts";

const DeleteMessage = UiSchema.TaggedEnum({ Armed: {}, ClickedDelete: {}, Ended: { failure: Schema.NullOr(Schema.String) }, RequestedClose: {} });

const DeleteEvents = UiSchema.TaggedEnum({ Deleted: {}, Dismissed: {} });

class DeleteRecording extends Command.Service<DeleteRecording>()("ownmcp/DeleteRecording", { args: { recording: Schema.String }, success: DeleteMessage }) {
  static readonly layer = this.toLayer(({ recording }) =>
    Effect.map(Effect.result(deleteRecording(recording)), (done) => DeleteMessage.Ended({ failure: Result.isSuccess(done) ? null : failureText(done.failure, places.deleteRecording) })),
  );
}

export const DeleteQuestion = Html.component({
  name: "DeleteQuestion",
  props: Schema.Struct({ open: Schema.Boolean, waits: Schema.Boolean, recorded: Recorded, others: Schema.Number, site: Site }),
  model: Schema.Struct({ armed: Schema.Boolean, deleting: Schema.Boolean, failure: Schema.NullOr(Schema.String) }),
  message: DeleteMessage,
  events: DeleteEvents,
})
  .make({
    init: () => ({ armed: false, deleting: false, failure: null }),
    update: ($, message) =>
      DeleteMessage.match(message, {
        Armed: () => $.evolve({ armed: true }),
        ClickedDelete: () => (!$.model.armed || $.model.deleting ? $ : $.evolve({ deleting: true, failure: null }).run(DeleteRecording.make({ recording: $.props.recorded.id }))),
        Ended: ({ failure }) => (failure === null ? $.emit(DeleteEvents.Deleted()) : $.evolve({ deleting: false, failure })),
        RequestedClose: () => $.evolve({ armed: false, failure: null }).emit(DeleteEvents.Dismissed()),
      }),
    subscriptions: ({ props: { open }, model: { armed } }) => (open && !armed ? [Subscription.make("arm", Stream.fromEffect(Effect.as(Effect.sleep(untilArmed), DeleteMessage.Armed())))] : []),
    view: (h, { armed, deleting, failure }) => {
      const { open, waits, recorded, others, site } = h.props;
      return Dialog(h, {
        key: "delete",
        open,
        onClose: DeleteMessage.RequestedClose(),
        view: (dialog) =>
          h.div.class("contents").children(
            DialogContent(
              h,
              dialog,
              {
                closeLabel: accountCopy.close,
                label: recordingCopy.ask,
                logo: h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(Logo(h, site.logo, { class: "size-5" })),
                footer: DialogFooter(h, { apart: true }).children(
                  LeaveButton(h, dialog, deleting ? accountCopy.close : accountCopy.cancel),
                  Button(h, { variant: "destructive", size: "sm", props: { disabled: waits || deleting || !armed, focusableWhenDisabled: true }, onPress: DeleteMessage.ClickedDelete() }).children(recordingCopy.delete),
                ),
              },
              header(h, dialog, h.span.children(recordingCopy.ask), `${recorded.task}, ${momentText(recorded.began, Date.now())}`, { class: "wrap-anywhere" }),
              facts(h, [
                [recordingCopy.deleted, recordingCopy.deletedText(recorded.bytes)],
                [accountCopy.stays, recordingCopy.staysText(others, site.label)],
                [recordingCopy.otherwise, recordingCopy.otherwiseText],
              ]),
              failure === null ? null : failureLine(h, failure).onMount(ComeIntoView()),
            ),
          ),
      });
    },
  })
  .pipe(Component.provide([DeleteRecording.layer]));
