import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { VirtualList } from "effect/ui/kit";
import { Inbox as InboxQuery, type InboxState, MarkItem, rememberIntents, revocations, WriteOutcome } from "../inbox/feed.ts";
import { AppRoute } from "../routes.ts";
import { Intent, loadSaved } from "../saved.ts";
import { Badge } from "../ui/badge.ts";
import { Button } from "../ui/button.ts";
import { cn } from "../ui/utils.ts";
import { quietLine } from "./lines.ts";

const Row = Html.ref("Inbox.row", "div");

const InboxMessage = UiSchema.TaggedEnum({
  PressedKey: { key: Schema.String, from: Schema.String },
  ClickedRow: { id: Schema.String },
  ToggledRead: { id: Schema.String, unread: Schema.Boolean },
  AnsweredWrite: { id: Schema.String, unread: Schema.Boolean, outcome: WriteOutcome },
  Focused: { found: Schema.Boolean, id: Schema.String, attempt: Schema.Number },
});

const page = 8;

const focusAttempts = 20;

const itemsOf = (result: AsyncResult.AsyncResult<InboxState, unknown>) => (AsyncResult.isSuccess(result) ? result.value.items : []);

const stepTo = (key: string, at: number, last: number) => {
  switch (key) {
    case "ArrowDown":
      return Math.min(at + 1, last);
    case "ArrowUp":
      return Math.max(at - 1, 0);
    case "Home":
      return 0;
    case "End":
      return last;
    case "PageDown":
      return Math.min(at + page, last);
    case "PageUp":
      return Math.max(at - page, 0);
    default:
      return undefined;
  }
};

const time = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });

const heldIntents = (model: { readonly intents: ReadonlyArray<Intent>; readonly revocations: number }) => (model.revocations === revocations() ? model.intents : []);

const withIntent = (intents: ReadonlyArray<Intent>, next: Intent) => [...intents.filter((intent) => intent.id !== next.id), next];

export const InboxNoDeps = Html.component({
  name: "Inbox",
  props: Schema.Struct({ selected: Schema.NullOr(Schema.String), visit: Schema.Number }),
  model: Schema.Struct({
    active: Schema.NullOr(Schema.String),
    activeFor: Schema.Number,
    intents: Schema.Array(Intent),
    revocations: Schema.Number,
    scrollTo: Schema.NullOr(Schema.Struct({ index: Schema.Number, request: Schema.Number })),
  }),
  message: InboxMessage,
  queries: { inbox: { query: InboxQuery, args: () => ({ account: "fixture" }) } },
}).make({
  init: ($) => ({ active: $.props.selected, activeFor: $.props.visit, intents: loadSaved().intents, revocations: revocations(), scrollTo: null }),
  update: ($, message) =>
    InboxMessage.match(message, {
      PressedKey: ({ key, from }) => {
        const items = itemsOf($.queries.inbox);
        const at = items.findIndex((item) => item.id === from);
        if (key === "Enter" || key === " ") return $.run(Router.push(AppRoute, AppRoute.Message({ params: { id: from } })).pipe(Command.asNoop));
        const next = stepTo(key, at, items.length - 1);
        const target = next === undefined ? undefined : items[next];
        if (target === undefined || next === undefined) return $.model;
        const scrollTo = { index: next, request: ($.model.scrollTo?.request ?? 0) + 1 };
        return $.evolve({ active: target.id, activeFor: $.props.visit, scrollTo }).run(HtmlCommand.focus(Row.at(target.id), ({ found }) => InboxMessage.Focused({ found, id: target.id, attempt: 1 })));
      },
      Focused: ({ found, id, attempt }) =>
        found || $.model.active !== id || attempt >= focusAttempts
          ? $.model
          : $.run(HtmlCommand.focus(Row.at(id), (result) => InboxMessage.Focused({ found: result.found, id, attempt: attempt + 1 }))),
      ClickedRow: ({ id }) => $.evolve({ active: id }).run(Router.push(AppRoute, AppRoute.Message({ params: { id } })).pipe(Command.asNoop)),
      ToggledRead: ({ id, unread }) => {
        const intents = withIntent(heldIntents($.model), { id, unread, state: "sending" });
        rememberIntents(intents);
        return $.evolve({ intents, revocations: revocations() }).run(Command.map(MarkItem.make({ id, unread }), (outcome) => InboxMessage.AnsweredWrite({ id, unread, outcome })));
      },
      AnsweredWrite: ({ id, unread, outcome }) => {
        const intents =
          outcome === "revoked"
            ? []
            : outcome === "stored"
              ? heldIntents($.model).filter((intent) => intent.id !== id)
              : withIntent(heldIntents($.model), { id, unread, state: "unconfirmed" });
        rememberIntents(intents);
        return $.evolve({ intents, revocations: revocations() });
      },
    }),
  view: (h, model) =>
    AsyncResult.match(h.queries.inbox, {
      onInitial: () => quietLine(h, "Loading the inbox"),
      onFailure: () => h.p.attrs({ role: "alert" }).class("text-destructive text-sm").children("OwnMCP could not load the inbox."),
      onSuccess: ({ value }) => {
        if (value.revoked) return h.p.attrs({ role: "status", "data-test": "inbox-revoked" }).class("text-muted-foreground text-sm").children("OwnMCP no longer has access to this inbox.");
        if (value.items.length === 0) return h.p.attrs({ "data-test": "inbox-empty" }).class("text-muted-foreground text-sm").children("No messages yet.");
        const intents = new Map(model.intents.map((intent) => [intent.id, intent]));
        const items = value.items.map((item) => {
          const intent = intents.get(item.id);
          return intent === undefined ? item : { ...item, unread: intent.unread };
        });
        const keyboard = model.activeFor === h.props.visit;
        const active = (keyboard ? model.active : h.props.selected) ?? model.active ?? items[0]?.id ?? null;
        const selectedIndex = items.findIndex((item) => item.id === h.props.selected);
        const selected = items[selectedIndex];
        const scrollTo =
          keyboard && model.scrollTo !== null
            ? { target: { _tag: "Index" as const, index: model.scrollTo.index }, align: "nearest" as const, id: model.scrollTo.request }
            : selectedIndex >= 0
              ? { target: { _tag: "Index" as const, index: selectedIndex }, align: "nearest" as const, id: -1 - h.props.visit }
              : undefined;
        const intent = selected === undefined ? undefined : intents.get(selected.id);
        return h.div.class("flex min-h-0 grow basis-0 gap-6").attrs({ "data-test": "inbox", "data-revision": String(value.revision), "data-reloads": String(value.reloads) }).children(
          VirtualList(h, {
            props: {
              count: items.length,
              itemSize: 56,
              measure: false,
              keys: items.map((item) => item.id),
              initialCount: 16,
              ...(scrollTo === undefined ? {} : { scrollTo }),
            },
            view: (list) => {
              const rendered = (id: string | null) => id !== null && list.items.some((index) => items[index]?.id === id);
              const entry = rendered(active) ? active : rendered(h.props.selected) ? h.props.selected : items[list.items[0] ?? -1]?.id;
              return list
                .viewport(h.div.class("bg-background relative w-80 shrink-0 overflow-y-auto rounded-[10px] border"))
                .attrs({ "data-slot": "virtual-list-viewport" })
                .children(
                  list.list(h.div.class("flex flex-col")).attrs({ role: "listbox", "aria-label": "Messages" }).children(
                    list.items.map((index) => {
                      const item = items[index];
                      if (item === undefined) return null;
                      const current = item.id === entry;
                      return list
                        .item({ element: h.div.key(item.id).ref(Row.at(item.id)), index })
                        .class(
                          cn(
                            "border-border hover:bg-muted/60 focus-visible:ring-ring/50 flex h-14 cursor-default flex-col justify-center gap-0.5 border-b px-4 outline-none focus-visible:ring-[3px] focus-visible:ring-inset",
                            item.id === h.props.selected && "bg-muted",
                          ),
                        )
                        .attrs({ role: "option", id: `message-${item.id}`, "aria-selected": item.id === h.props.selected ? "true" : "false", tabindex: current ? "0" : "-1", "data-id": item.id })
                        .on("keydown", ({ key }) => (stepTo(key, 0, 1) !== undefined || key === "Enter" || key === " " ? InboxMessage.PressedKey({ key, from: item.id }) : undefined), { preventDefault: true })
                        .on("click", InboxMessage.ClickedRow({ id: item.id }))
                        .children(
                          h.div.class("flex min-w-0 items-center gap-2").children(
                            h.span.class(cn("min-w-0 grow truncate text-sm leading-5", item.unread ? "font-semibold" : "font-medium")).children(item.sender),
                            h.span.class("text-muted-foreground shrink-0 text-xs leading-4 tabular-nums").children(time.format(item.received)),
                          ),
                          h.span.class("text-muted-foreground truncate text-xs leading-4").children(item.subject),
                        );
                    }),
                  ),
                );
            },
          }),
          selected === undefined
            ? h.p.class("text-muted-foreground text-sm").children("Select a message to read it.")
            : h.article.class("flex min-w-0 grow flex-col gap-4").attrs({ "aria-label": selected.subject, "data-test": "message" }).children(
                h.div.class("flex flex-col gap-1").children(
                  h.h2.class("text-base leading-6 font-semibold").children(selected.subject),
                  h.p.class("text-muted-foreground text-xs leading-4").children(`${selected.sender}, ${time.format(selected.received)}`),
                ),
                h.p.class("text-sm leading-5").children(selected.preview),
                h.div.class("flex items-center gap-2").children(
                  Button(h, {
                    variant: "outline",
                    class: "h-7 rounded-lg px-2.5",
                    props: { disabled: intent?.state === "sending" },
                    onPress: InboxMessage.ToggledRead({ id: selected.id, unread: intent?.state === "unconfirmed" ? intent.unread : !selected.unread }),
                  })
                    .attr("data-test", "toggle-read")
                    .children(intent?.state === "unconfirmed" ? "Try again" : selected.unread ? "Mark as read" : "Mark as unread"),
                  intent === undefined
                    ? null
                    : Badge(h, { variant: intent.state === "unconfirmed" ? "destructive" : "secondary" })
                        .attrs({ role: "status", "data-test": "intent", "data-state": intent.state })
                        .children(intent.state === "unconfirmed" ? `Not confirmed: ${intent.unread ? "unread" : "read"}` : "Saving"),
                ),
              ),
        );
      },
    }),
});

export const Inbox = InboxNoDeps.pipe(Component.provide([InboxQuery.layer, MarkItem.layer]));
