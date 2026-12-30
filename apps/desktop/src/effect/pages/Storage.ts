import { AccountList } from "@ownmcp.dev/contracts/grant";
import { StorageReclaim, StorageShown } from "@ownmcp.dev/contracts/storage";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { waitingText } from "$lib/current.ts";
import { engine, enginePhases } from "$lib/shell.ts";
import { listKnownAccounts } from "../access/contract.ts";
import { offeredOn, Snapshot as AccessSnapshot } from "../access/reads.ts";
import { failureText, places } from "../catalog.ts";
import { DatabaseIcon } from "../icons.ts";
import { Logo } from "../logo.ts";
import { AppRoute } from "../routes.ts";
import { isEmpty, noteOf, reclaimCalls, sameSelections, showsOther, sizeText, temporaryBytes, temporaryText, totalText } from "../storage.ts";
import { Button } from "../ui/button.ts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { ChevronRightIcon } from "../ui/icons.ts";
import { besideData, failureLine, failureParts, stoppedText, waitingOrFailure } from "./lines.ts";
import { rereading, takingTurn } from "./reads.ts";

const Snapshot = Schema.Struct({ shown: StorageShown, accounts: AccountList.fields.accounts, offered: AccessSnapshot.fields.offered });

type Snapshot = typeof Snapshot.Type;

const Note = Schema.Struct({ text: Schema.String, locked: Schema.NullOr(Schema.Literals(["unlock", "restart"])) });

const StorageMessage = UiSchema.TaggedEnum({
  ChangedEngine: { phase: Schema.String },
  Read: { snapshot: Snapshot, focused: Schema.Boolean },
  Failed: { unread: Schema.NullOr(Schema.String), focused: Schema.Boolean },
  ClickedClear: {},
  Cleared: { note: Schema.NullOr(Note), snapshot: Schema.NullOr(Snapshot), unread: Schema.NullOr(Schema.String), focused: Schema.Boolean },
  Focused: {},
});

const Model = Schema.Struct({
  phase: Schema.NullOr(Schema.String),
  snapshot: Schema.NullOr(Snapshot),
  unread: Schema.NullOr(Schema.String),
  clearing: Schema.Boolean,
  note: Schema.NullOr(Note),
});

type Model = typeof Model.Type;

const showStorage = Effect.scoped(Effect.flatMap(engine, (client) => client["storage show"]({})));

const reclaimStorage = (call: StorageReclaim) => Effect.scoped(Effect.flatMap(engine, (client) => client["storage reclaim"](call)));

const readSnapshot = Effect.flatMap(Effect.all({ shown: showStorage, accounts: listKnownAccounts }), ({ shown, accounts }) => Effect.map(offeredOn(accounts), (offered): Snapshot => ({ shown, accounts, offered })));

const temporaryFiles = "temporary-files";

const focusInRow = () => document.activeElement?.closest(`[data-slot="${temporaryFiles}"]`) != null;

class ClearTemporaryFiles extends Command.Service<ClearTemporaryFiles>()("ownmcp/ClearTemporaryFiles", {
  args: { calls: Schema.Array(StorageReclaim) },
  success: StorageMessage,
}) {
  static readonly layer = this.toLayer(({ calls }) =>
    takingTurn(
      Effect.gen(function* () {
        const results = yield* Effect.forEach(calls, (call) => Effect.result(reclaimStorage(call)));
        const note = noteOf(results);
        if (note !== null && note.locked !== null) return StorageMessage.Cleared({ note, snapshot: null, unread: null, focused: focusInRow() });
        const read = yield* Effect.result(readSnapshot);
        if (Result.isSuccess(read)) return StorageMessage.Cleared({ note, snapshot: read.success, unread: null, focused: focusInRow() });
        const outdated = results.some(Result.isSuccess) || read.failure._tag === "StoreLocked";
        return StorageMessage.Cleared({ note, snapshot: null, unread: outdated ? failureText(read.failure, places.storage) : null, focused: focusInRow() });
      }),
    ),
  );
}

const TemporaryRow = Html.ref("Storage.temporary", "li");

const Panel = Html.ref("Storage.panel", "div");

const unreadIn = ({ phase, snapshot, unread }: Model) => {
  if (snapshot === null && phase === "stopped") return stoppedText;
  return phase === null || phase === "running" || (snapshot === null && waitingText(phase) === null) ? unread : null;
};

const offers = ({ snapshot }: Model) => snapshot !== null && snapshot.shown.selections.length > 0;

const clearable = (model: Model) => offers(model) && !model.clearing && model.note?.locked !== "restart" && model.phase === "running";

const showsRows = ({ snapshot, unread }: Model) => snapshot !== null && unread === null && !isEmpty(snapshot.shown);

const accountRow =
  ({ accounts, offered }: Snapshot) =>
  ({ selector, apparent }: StorageShown["accounts"][number]) => {
    const held = accounts.find((account) => account.selector === selector);
    const offering = held === undefined ? undefined : offered[held.integration];
    return { selector, title: offering?.label ?? held?.integration ?? selector, label: held?.label ?? null, logo: offering?.logo ?? null, size: sizeText(apparent) };
  };

const rows = <Msg>(h: Html.H<Msg>) => h.ul.attr("role", "list").class("bg-background divide-y overflow-hidden rounded-[10px] border");

const rowClass = "flex min-h-14 items-center gap-3 px-4 py-2.5";

const row = <Msg>(h: Html.H<Msg>) => h.li.class(rowClass);

const title = <Msg>(h: Html.H<Msg>) => h.p.class("truncate text-sm leading-5 font-medium");

const line = <Msg>(h: Html.H<Msg>) => h.p.class("text-muted-foreground text-xs leading-4 text-pretty wrap-break-word");

const texts = <Msg>(h: Html.H<Msg>) => h.div.class("flex min-w-0 flex-1 flex-col");

const size = <Msg>(h: Html.H<Msg>) => h.span.class("text-muted-foreground shrink-0 text-sm leading-5 whitespace-nowrap");

const heading = <Msg>(h: Html.H<Msg>) => h.h2.class("text-muted-foreground text-xs leading-4 font-medium");

const panel = <Msg>(h: Html.H<Msg>, { head, text, failed }: { readonly head: string; readonly text: string; readonly failed: boolean }) =>
  Empty(h, { class: "outline-none max-md:px-0" })
    .ref(Panel)
    .attrs({ tabindex: "-1", role: failed ? "alert" : undefined })
    .children(EmptyHeader(h).children(EmptyMedia(h, { variant: "icon" }).children(Icon(h, DatabaseIcon)), EmptyTitle(h).children(head), EmptyDescription(h).children(...failureParts(h, text))));

export const StorageNoDeps = Html.component({
  name: "Storage",
  model: Model,
  message: StorageMessage,
}).make({
  init: () => ({ phase: null, snapshot: null, unread: null, clearing: false, note: null }),
  update: ($, message) => {
    const settle = (change: Partial<Model>, focused = false) => {
      const next: Model = { ...$.model, ...change };
      const settled: Model = { ...next, unread: unreadIn(next) };
      const evolved = $.evolve(settled);
      if (!focused || (showsRows(settled) && offers(settled))) return evolved;
      const kept = () => StorageMessage.Focused();
      return evolved.run(showsRows(settled) ? HtmlCommand.focus(TemporaryRow, kept) : HtmlCommand.focus(Panel, kept));
    };
    return StorageMessage.match(message, {
      ChangedEngine: ({ phase }) => settle({ phase }),
      Read: ({ snapshot, focused }) => {
        const { note, snapshot: before } = $.model;
        const holds = note !== null && note.locked === null && before !== null && sameSelections(before.shown, snapshot.shown);
        return settle({ snapshot, unread: null, note: holds ? note : null }, focused);
      },
      Failed: ({ unread, focused }) => ($.model.clearing ? $ : settle({ unread }, focused)),
      ClickedClear: () => {
        const { snapshot } = $.model;
        return snapshot === null || !clearable($.model) ? $ : $.evolve({ clearing: true, note: null }).run(ClearTemporaryFiles.make({ calls: reclaimCalls(snapshot.shown) }));
      },
      Cleared: ({ note, snapshot, unread, focused }) => settle({ clearing: false, note, snapshot: snapshot ?? $.model.snapshot, unread }, focused),
      Focused: () => $,
    });
  },
  subscriptions: () => [
    Subscription.make(
      "engine",
      enginePhases.pipe(Stream.map((phase) => StorageMessage.ChangedEngine({ phase }))),
    ),
    Subscription.make(
      "storage",
      rereading(readSnapshot, places.storage).pipe(
        Stream.map((read) => ("failure" in read ? StorageMessage.Failed({ unread: read.failure, focused: focusInRow() }) : StorageMessage.Read({ snapshot: read.answer, focused: focusInRow() }))),
      ),
    ),
  ],
  view: (h, model) => {
    const { phase, snapshot, unread } = model;
    if (unread !== null) return h.div.class("contents").children(panel(h, { head: "Storage cannot be read right now", text: unread, failed: true }));
    if (snapshot === null) return h.div.class("contents").children(waitingOrFailure(h, { loaded: false, waiting: phase === null ? null : waitingText(phase), failure: null }));
    const { shown } = snapshot;
    const stopped = phase === "stopped" ? failureLine(h, besideData(stoppedText)) : null;
    if (isEmpty(shown)) return h.div.class("contents").children(panel(h, { head: "No account data yet", text: "Your connected accounts show up here with their size.", failed: false }), stopped);
    const total = totalText(shown);
    const offered = offers(model);
    return h.div.class("contents").children(
      total === null ? null : h.p.class("text-muted-foreground text-sm leading-5").children(total),
      shown.accounts.length === 0
        ? null
        : h.section.key("accounts").class("flex flex-col gap-2").attr("aria-labelledby", "storage-accounts").children(
            heading(h).attr("id", "storage-accounts").children("Your accounts"),
            rows(h).children(
              shown.accounts.map(accountRow(snapshot)).map((account) =>
                h.li.key(account.selector).children(
                  h.a.class(rowClass).attr("href", AppRoute.Account.href({ params: { selector: account.selector } })).children(
                    h.span.class("bg-muted flex size-8 shrink-0 items-center justify-center rounded-md").children(account.logo === null ? null : Logo(h, account.logo, { class: "size-4" })),
                    texts(h).children(title(h).children(account.title), account.label === null ? null : line(h).children(account.label)),
                    size(h).children(account.size),
                    Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4 shrink-0" }),
                  ),
                ),
              ),
            ),
          ),
      h.section.key("other").class("flex flex-col gap-2").attr("aria-labelledby", "storage-other").children(
        heading(h).attr("id", "storage-other").children("Other"),
        rows(h).children(
          showsOther(shown)
            ? row(h).key("other-files").children(
                texts(h).children(title(h).children("Other files"), line(h).children("Such as files left from accounts you removed")),
                size(h).children(sizeText(shown.other.apparent)),
              )
            : null,
          row(h).key(temporaryFiles).ref(TemporaryRow).class("outline-none").attrs({ "data-slot": temporaryFiles, tabindex: "-1" }).children(
            texts(h).children(title(h).children("Temporary files"), line(h).attr("role", "status").children(temporaryText({ clearing: model.clearing, offered, note: model.note }))),
            offered ? size(h).children(sizeText(temporaryBytes(shown))) : null,
            offered
              ? Button(h, { variant: "outline", class: "h-7 rounded-lg px-2.5", props: { disabled: !clearable(model), focusableWhenDisabled: true }, onPress: StorageMessage.ClickedClear() })
                  .attr("aria-label", "Clear temporary files")
                  .children("Clear")
              : null,
          ),
        ),
      ),
      stopped,
    );
  },
});

export const Storage = StorageNoDeps.pipe(Component.provide([ClearTemporaryFiles.layer]));
