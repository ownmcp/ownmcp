import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { CopyButton, CopyText } from "./copy.ts";
import { Icon } from "./ui/icon.ts";
import { MessageCircleIcon } from "./ui/icons.ts";

const copy = {
  lead: "Tell your assistant",
  copy: "Copy sentence",
  copied: "Copied",
  uncopied: "Copying did not work. Select the sentence and copy it yourself.",
};

const HintMessage = UiSchema.TaggedEnum({ ClickedCopy: {}, Copied: { done: Schema.Boolean } });

export const HintNoDeps = Html.component({
  name: "Hint",
  props: Schema.Struct({ sentence: Schema.String }),
  model: Schema.Struct({ copied: Schema.NullOr(Schema.Boolean) }),
  message: HintMessage,
}).make({
  init: () => ({ copied: null }),
  update: ($, message) =>
    HintMessage.match(message, {
      ClickedCopy: () => $.evolve({ copied: null }).run(CopyText.make({ text: $.props.sentence }).pipe(Command.map((done) => HintMessage.Copied({ done })))),
      Copied: ({ done }) => $.evolve({ copied: done }),
    }),
  view: (h, { copied }) =>
    h.div.attr("data-part", "hint").class("-my-2 mt-auto flex flex-col items-center text-center text-xs leading-4").children(
      h.div.class("flex max-w-full flex-wrap items-center justify-center gap-x-2").children(
        h.span.class("text-muted-foreground flex shrink-0 items-center gap-2").children(Icon(h, MessageCircleIcon, { class: "size-4" }), copy.lead),
        h.span.class("flex min-w-0 items-center").children(h.q.class("selectable min-w-0 wrap-break-word").children(h.props.sentence), CopyButton(h, { label: copy.copy, copied, onCopy: HintMessage.ClickedCopy(), variant: "ghost-muted" })),
      ),
      h.p.attr("role", "status").class(copied === false ? "text-muted-foreground pb-2" : "sr-only").children(copied === null ? null : copied ? copy.copied : copy.uncopied),
    ),
});

export const Hint = HintNoDeps.pipe(Component.provide([CopyText.layer]));
