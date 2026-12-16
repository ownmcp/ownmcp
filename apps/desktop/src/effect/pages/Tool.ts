import { Effect, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { draftOf, keepDraft } from "$lib/drafts.ts";
import { Input } from "../ui/input.ts";
import { Label } from "../ui/label.ts";

const Field = Schema.Struct({ key: Schema.String, value: Schema.String });

const ToolMessage = UiSchema.TaggedEnum({
  Edited: { index: Schema.Number, value: Schema.String },
});

class KeepDraft extends Command.Service<KeepDraft>()("ownmcp/KeepDraft", {
  args: { location: Schema.String, fields: Schema.Array(Field) },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(({ location, fields }) => Effect.sync(() => (keepDraft(location, fields.map(({ key, value }) => [key, value] as const)), true)));
}

export const ToolNoDeps = Html.component({
  name: "Tool",
  props: Schema.Struct({ location: Schema.String, integration: Schema.String, inputs: Schema.Array(Schema.Tuple([Schema.String, Schema.String])) }),
  model: Schema.Struct({ fields: Schema.Array(Field) }),
  message: ToolMessage,
}).make({
  init: ({ props }) => ({ fields: draftOf(props.location, props.inputs).map(([key, value]) => ({ key, value })) }),
  update: ($, message) =>
    ToolMessage.match(message, {
      Edited: ({ index, value }) => {
        const fields = $.model.fields.map((field, at) => (at === index ? { ...field, value } : field));
        return $.evolve({ fields }).run(KeepDraft.make({ location: $.props.location, fields }).pipe(Command.asNoop));
      },
    }),
  view: (h, model) =>
    h.div.class("contents").children(
      h.p.class("text-muted-foreground text-sm").children(h.props.integration),
      h.form
        .class("flex max-w-md flex-col gap-4")
        .on("submit", () => undefined)
        .children(
          model.fields.map((field, index) =>
            h.div.key(String(index)).class("flex flex-col gap-2").children(
              Label(h).attr("for", `input-${index}`).children(field.key),
              Input(h, { props: { value: field.value }, onUpdate: ({ value }) => ToolMessage.Edited({ index, value }) }).attrs({ id: `input-${index}`, name: field.key }),
            ),
          ),
        ),
    ),
});

export const Tool = ToolNoDeps.pipe(Component.provide(KeepDraft.layer));
