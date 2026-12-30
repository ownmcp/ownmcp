import { RouteShown } from "@ownmcp.dev/contracts/tailscale";
import { Schema, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { waitingText } from "$lib/current.ts";
import { enginePhases } from "$lib/shell.ts";
import { detailsCopy, factsOf, type Mark, markOf, networkOf, unchecked } from "../private-network.ts";
import { routeReadsOften } from "../private-network-run.ts";
import { Badge } from "../ui/badge.ts";
import { cn } from "../ui/utils.ts";
import { quietLine, waitingOrFailure } from "./lines.ts";

const DetailsMessage = UiSchema.TaggedEnum({
  ChangedEngine: { phase: Schema.String },
  Read: { shown: RouteShown, at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String) },
});

const card = <Msg>(h: Html.H<Msg>) => h.dl.class("bg-background divide-y overflow-hidden rounded-[10px] border");

const term = <Msg>(h: Html.H<Msg>, extra?: string) => h.dt.class(cn("text-sm leading-5 font-medium", extra));

const MarkBadge = <Msg>(h: Html.H<Msg>, { label, dot }: Mark) =>
  Badge(h, { variant: "outline" }).children(dot === null ? null : h.span.class(cn("size-1.5 shrink-0 rounded-full", dot === "worked" ? "bg-success" : "bg-destructive")).attr("aria-hidden", "true"), label);

export const ConnectionDetails = Html.component({
  name: "ConnectionDetails",
  model: Schema.Struct({ phase: Schema.NullOr(Schema.String), shown: Schema.NullOr(RouteShown), now: Schema.Number, failure: Schema.NullOr(Schema.String) }),
  message: DetailsMessage,
}).make({
  init: () => ({ phase: null, shown: null, now: 0, failure: null }),
  update: ($, message) =>
    DetailsMessage.match(message, {
      ChangedEngine: ({ phase }) => $.evolve({ phase }),
      Read: ({ shown, at }) => $.evolve({ shown, now: at, failure: null }),
      Failed: ({ failure }) => $.evolve({ failure }),
    }),
  subscriptions: () => [
    Subscription.make(
      "engine",
      enginePhases.pipe(Stream.map((phase) => DetailsMessage.ChangedEngine({ phase }))),
    ),
    Subscription.make(
      "route",
      routeReadsOften.pipe(Stream.map((read) => ("failure" in read ? DetailsMessage.Failed({ failure: read.failure }) : DetailsMessage.Read({ shown: read.answer, at: read.at })))),
    ),
  ],
  view: (h, { phase, shown, now, failure }) => {
    const line = waitingOrFailure(h, { loaded: shown !== null, waiting: phase === null ? null : waitingText(phase), failure });
    if (shown === null) return h.div.class("contents").children(line);
    const { observation, captive } = shown;
    const network = networkOf(captive);
    return h.div.class("contents").children(
      quietLine(h, `${detailsCopy.subtitle}.`),
      card(h).key("attempt").children(
        h.div.key("route").class("flex min-h-14 items-center gap-3 px-4 py-2").children(term(h, "min-w-0 grow").children(detailsCopy.route), h.dd.class("flex shrink-0").children(MarkBadge(h, observation === undefined ? unchecked : markOf(observation.outcome)))),
        ...(observation === undefined ? [] : factsOf(observation, now)).map(([label, text]) =>
          h.div.key(label).class("flex min-h-14 items-center gap-3 px-4 py-2").children(term(h, "shrink-0").children(label), h.dd.class("text-muted-foreground min-w-0 grow text-right text-sm leading-5 text-pretty").children(text)),
        ),
      ),
      h.section.key("network").class("flex flex-col gap-2").attr("aria-labelledby", "details-network").children(
        h.h2.class("text-muted-foreground text-xs leading-4 font-medium").attr("id", "details-network").children(detailsCopy.networks),
        card(h).children(
          h.div.class("grid min-h-14 grid-cols-[minmax(0,1fr)_auto] content-center items-center gap-x-3 px-4 py-2").children(
            term(h).children(detailsCopy.network),
            h.dd.class("text-muted-foreground col-start-1 text-xs leading-4 text-pretty wrap-break-word").children(network.text),
            h.dd.class("col-start-2 row-span-2 row-start-1 flex").children(MarkBadge(h, { label: network.mark, dot: null })),
          ),
        ),
      ),
      line,
    );
  },
});
