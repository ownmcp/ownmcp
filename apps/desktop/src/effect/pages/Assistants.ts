import { ClientProfile } from "@ownmcp/actions/registry";
import { defaultProfile } from "@ownmcp/contracts/profile";
import { DateTime, Effect, Schema, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { usedAgo } from "$lib/used.ts";
import { engine } from "$lib/shell.ts";
import { places } from "../catalog.ts";
import { AppRoute } from "../routes.ts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { BotIcon, ChevronRightIcon } from "../ui/icons.ts";
import { waitingOrFailure } from "./lines.ts";
import { rereading } from "./reads.ts";

const AssistantsMessage = UiSchema.TaggedEnum({
  Read: { profiles: Schema.Array(ClientProfile), at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String), at: Schema.Number },
});

const list = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["client list"]({}), (answer) => answer.profiles.filter((profile) => profile.id !== defaultProfile || profile.usedAt !== undefined))));

const none = <Msg>(h: Html.H<Msg>) =>
  Empty(h).children(
    EmptyHeader(h).children(
      EmptyMedia(h, { variant: "icon" }).children(Icon(h, BotIcon)),
      EmptyTitle(h).children("No assistants yet"),
      EmptyDescription(h).children("When you connect an assistant, it shows up here so you can see what it can do."),
    ),
  );

export const lastUse = (profile: ClientProfile, now: number) => usedAgo(profile.usedAt === undefined ? undefined : DateTime.toDateUtc(profile.usedAt), new Date(now));

export const Assistants = Html.component({
  name: "Assistants",
  props: Schema.Struct({ waiting: Schema.NullOr(Schema.String) }),
  model: Schema.Struct({ profiles: Schema.NullOr(Schema.Array(ClientProfile)), failure: Schema.NullOr(Schema.String), now: Schema.Number }),
  message: AssistantsMessage,
}).make({
  init: () => ({ profiles: null, failure: null, now: 0 }),
  update: ($, message) =>
    AssistantsMessage.match(message, {
      Read: ({ profiles, at }) => $.evolve({ profiles, failure: null, now: at }),
      Failed: ({ failure, at }) => $.evolve({ failure, now: at }),
    }),
  subscriptions: () => [
    Subscription.make(
      "profiles",
      rereading(list, places.assistants).pipe(Stream.map((read) => ("failure" in read ? AssistantsMessage.Failed(read) : AssistantsMessage.Read({ profiles: read.answer, at: read.at })))),
    ),
  ],
  view: (h, model) =>
    h.div.class("contents").children(
      model.profiles === null
        ? null
        : model.profiles.length === 0
          ? none(h)
          : h.ul.class("bg-background divide-border flex flex-col divide-y overflow-hidden rounded-[10px] border").children(
            model.profiles.map((profile) =>
              h.li.key(profile.id).children(
                h.a
                  .class("flex h-16 items-center gap-3 px-4")
                  .attr("href", AppRoute.Assistant.href({ params: { id: profile.id } }))
                  .children(
                    h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(Icon(h, BotIcon, { class: "size-5" })),
                    h.span.class("flex min-w-0 grow flex-col").children(
                      h.span.class("truncate text-sm leading-5 font-medium").children(profile.label ?? profile.id),
                      h.span.class("text-muted-foreground truncate text-sm leading-5").children(lastUse(profile, model.now)),
                    ),
                    h.span.class("text-muted-foreground w-28 shrink-0 text-sm leading-5").children("This device"),
                    h.span.class("flex size-8 shrink-0 items-center justify-center rounded-lg").children(Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4" })),
                  ),
              ),
            ),
          ),
      waitingOrFailure(h, model.profiles === null ? h.props.waiting : null, model.failure),
    ),
});
