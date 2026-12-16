import { ClientProfile } from "@ownmcp/actions/registry";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { engine } from "$lib/shell.ts";
import { Icon } from "../ui/icon.ts";
import { BotIcon } from "../ui/icons.ts";
import { Switch } from "../ui/switch.ts";
import { lastUse } from "./Assistants.ts";
import { inTurn, type Read, rereading } from "./reads.ts";

const AssistantMessage = UiSchema.TaggedEnum({
  Read: { profile: ClientProfile, at: Schema.Number },
  Failed: { failure: Schema.String, at: Schema.Number },
  Toggled: { desktopControl: Schema.Boolean },
  Grouped: { profile: Schema.NullOr(ClientProfile), failure: Schema.NullOr(Schema.String), at: Schema.Number },
});

const AssistantEvents = UiSchema.TaggedEnum({
  Named: { label: Schema.NullOr(Schema.String) },
});

const profileOf = (id: string) =>
  Effect.scoped(
    Effect.flatMap(engine, (client) =>
      Effect.flatMap(client["client list"]({}), ({ profiles }) => {
        const found = profiles.find((held) => held.id === id);
        return found === undefined
          ? Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }, { origin: "caller", text: id }] })
          : Effect.succeed(found);
      }),
    ),
  );

const grouped = (read: Read<ClientProfile>) => AssistantMessage.Grouped("failure" in read ? { profile: null, failure: read.failure, at: read.at } : { profile: read.answer, failure: null, at: read.at });

class GroupClient extends Command.Service<GroupClient>()("ownmcp/GroupClient", {
  args: { id: Schema.String, desktopControl: Schema.Boolean },
  success: AssistantMessage,
}) {
  static readonly layer = this.toLayer((payload) => Effect.map(inTurn(Effect.scoped(Effect.flatMap(engine, (client) => client["client group"](payload)))), grouped));
}

const nameOf = (profile: ClientProfile) => profile.label ?? profile.id;

export const AssistantNoDeps = Html.component({
  name: "Assistant",
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Struct({ profile: Schema.NullOr(ClientProfile), failure: Schema.NullOr(Schema.String), pending: Schema.Boolean, now: Schema.Number }),
  message: AssistantMessage,
  events: AssistantEvents,
}).make({
  init: () => ({ profile: null, failure: null, pending: false, now: 0 }),
  update: ($, message) =>
    AssistantMessage.match(message, {
      Read: ({ profile, at }) => $.evolve({ profile, failure: null, now: at }).emit(AssistantEvents.Named({ label: nameOf(profile) })),
      Failed: ({ failure, at }) => $.evolve({ failure, now: at }).emit(AssistantEvents.Named({ label: $.model.profile === null ? null : nameOf($.model.profile) })),
      Toggled: ({ desktopControl }) => $.evolve({ pending: true }).run(GroupClient.make({ id: $.props.id, desktopControl })),
      Grouped: ({ profile, failure, at }) =>
        profile === null ? $.evolve({ failure, pending: false, now: at }) : $.evolve({ profile, failure: null, pending: false, now: at }).emit(AssistantEvents.Named({ label: nameOf(profile) })),
    }),
  subscriptions: ({ props }) => [
    Subscription.make(
      `profile ${props.id}`,
      rereading(profileOf(props.id)).pipe(Stream.map((read) => ("failure" in read ? AssistantMessage.Failed(read) : AssistantMessage.Read({ profile: read.answer, at: read.at })))),
    ),
  ],
  view: (h, model) => {
    const profile = model.profile;
    return h.div.class("contents").children(
      profile === null
        ? null
        : h.div.class("contents").children(
            h.div.class("flex items-center gap-3").children(
              h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(Icon(h, BotIcon, { class: "size-5" })),
              h.div.class("flex min-w-0 grow flex-col").children(
                h.p.class("truncate text-sm leading-5 font-medium").children(nameOf(profile)),
                h.p.class("text-muted-foreground truncate text-sm leading-5").children(`On this device, ${lastUse(profile, model.now).toLowerCase()}`),
              ),
            ),
            h.section.class("flex flex-col gap-2").children(
              h.h2.class("text-muted-foreground text-xs leading-4 font-medium").children(`In OwnMCP, ${nameOf(profile)} can`),
              h.div.class("bg-background overflow-hidden rounded-[10px] border").children(
                h.div.class("flex h-14 items-center gap-3 px-4").children(
                  h.div.class("flex min-w-0 grow flex-col").children(
                    h.label.class("truncate text-sm leading-5 font-medium").attr("for", "desktop-control").children("Change OwnMCP settings"),
                    h.p.class("text-muted-foreground truncate text-xs leading-4").children("Pause accounts, set limits and working times when you ask it to"),
                  ),
                  Switch(h, {
                    props: { checked: profile.desktopControl, disabled: model.pending },
                    onToggle: ({ checked }) => AssistantMessage.Toggled({ desktopControl: checked }),
                  }).attr("id", "desktop-control"),
                ),
              ),
            ),
          ),
      model.failure === null ? null : h.p.attr("role", "alert").class("text-destructive text-sm").children(model.failure),
    );
  },
});

export const Assistant = AssistantNoDeps.pipe(Component.provide(GroupClient.layer));
