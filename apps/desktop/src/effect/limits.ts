import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { AccountState } from "@ownmcp.dev/contracts/grant";
import { LimitRow } from "@ownmcp.dev/contracts/settings";
import { Effect, Fiber, Result, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { engine } from "$lib/shell.ts";
import { failureText, missingAccount, type Place, places } from "./catalog.ts";
import { noteLimits } from "./halts.ts";
import { failureLine, stoppedText } from "./pages/lines.ts";
import { inTurnResult, rereading } from "./pages/reads.ts";
import { spentUntil } from "./stores.ts";
import { Slider } from "./ui/slider.ts";
import { cn } from "./ui/utils.ts";

const windows: Readonly<Record<LimitRow["window"], string>> = { minute: "a minute", day: "a day", utcDay: "a day", utcWeek: "a week" };

const count = new Intl.NumberFormat("en");

export const amountText = (limit: number, window: LimitRow["window"] | null) => (window === null ? count.format(limit) : `${count.format(limit)} ${windows[window]}`);

const copy = {
  title: "Limits",
  dayTotal: "All actions together",
  amount: amountText,
  elsewhere: "This limit was changed somewhere else, so your change was not saved. The slider shows the current value.",
};

const loading: Place = { ...places.account, failed: "The limits of this account did not load." };

const changing: Place = {
  failed: "Changing this limit did not finish.",
  again: "Move the slider to try again.",
  look: "The limit may already have changed. This page shows its real value within a minute.",
};

const Seen = LimitRow.fields.configured;

const Draft = Schema.Struct({ value: Schema.Number, seen: Schema.NullOr(Seen), step: Schema.Literals(["moving", "letGo", "resting", "queued"]), presses: Schema.Number });

const Sent = Schema.Struct({ value: Schema.Number, seen: Seen });

const Note = Schema.Struct({ text: Schema.String, wanted: Schema.Number, failed: Schema.Boolean });

const Edit = Schema.Struct({ draft: Schema.NullOr(Draft), sent: Schema.NullOr(Sent), note: Schema.NullOr(Note) });

type Edit = typeof Edit.Type;

const LimitsMessage = UiSchema.TaggedEnum({
  Read: { limits: Schema.NullOr(Schema.Array(LimitRow)), at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String) },
  Moved: { id: Schema.String, value: Schema.Number },
  Committed: { id: Schema.String, value: Schema.Number },
  LetGo: { id: Schema.String },
  Rested: { id: Schema.String },
  Saved: { id: Schema.String, seen: Schema.NullOr(Seen), note: Schema.NullOr(Note), limits: Schema.NullOr(Schema.Array(LimitRow)), gone: Schema.Boolean },
});

const Model = Schema.Struct({ limits: Schema.NullOr(Schema.Array(LimitRow)), gone: Schema.Boolean, unread: Schema.NullOr(Schema.String), edits: Schema.Record(Schema.String, Edit), now: Schema.Number });

type Model = typeof Model.Type;

const idOf = ({ key, name }: Pick<LimitRow, "key" | "name">) => `${key} ${name ?? ""}`;

const untouched: Edit = { draft: null, sent: null, note: null };

const readHeld = (account: string): Effect.Effect<ReadonlyArray<LimitRow> | null, CatalogError> =>
  Effect.scoped(Effect.flatMap(engine, (client) => client["limit show"]({ account }))).pipe(
    Effect.map(({ limits }) => limits),
    Effect.catch((error) => (missingAccount(error) ? Effect.succeed(null) : Effect.fail(error))),
    Effect.tap((limits) => noteLimits(account, limits ?? [])),
  );

export const readLimits = (account: string) => Effect.map(readHeld(account), (limits) => limits ?? []);

const standing = (edits: Model["edits"], limits: ReadonlyArray<LimitRow>): Model["edits"] =>
  Object.fromEntries(
    limits.flatMap((limit) => {
      const edit = edits[idOf(limit)];
      return edit === undefined ? [] : [[idOf(limit), edit.note?.wanted === limit.configured.limit ? { ...edit, note: null } : edit]];
    }),
  );

const Change = Schema.Struct({ account: Schema.String, key: LimitRow.fields.key, name: LimitRow.fields.name, value: Schema.Number, revision: Schema.String });

type Change = typeof Change.Type;

const changeOf = (account: string, { key, name }: LimitRow, { value, seen }: typeof Draft.Type): Change | null => (seen === null || seen.limit === value ? null : { account, key, name, value, revision: seen.revision });

const outlivingThePage = ({ account, key, name, value, revision }: Change) =>
  Effect.forkDetach(Effect.scoped(Effect.flatMap(engine, (client) => client["limit set"]({ account, key, ...(name === null ? {} : { name }), limit: value, expectedRevision: revision }))));

const SaveOnLeave = Mount.make("ownmcp/SaveOnLeave", { args: { resting: Schema.NullOr(Change) } }, (_row: HTMLElement, args, changes) =>
  Effect.gen(function* () {
    let { resting } = args;
    yield* Effect.addFinalizer(() => (resting === null ? Effect.void : outlivingThePage(resting)));
    yield* Stream.runForEach(changes, (next) => Effect.sync(() => void ({ resting } = next)));
    return Component.noop;
  }),
);

class SaveLimit extends Command.Service<SaveLimit>()("ownmcp/SaveLimit", {
  args: Change.fields,
  success: LimitsMessage,
}) {
  static readonly layer = this.toLayer((change) =>
    Effect.gen(function* () {
      const { account, value } = change;
      const done = yield* Effect.result(Effect.flatMap(outlivingThePage(change), Fiber.join));
      const read = yield* inTurnResult(readHeld(account));
      const limits = Result.isSuccess(read) ? read.success : null;
      const gone = Result.isSuccess(read) && limits === null;
      const id = idOf(change);
      if (Result.isSuccess(done)) return LimitsMessage.Saved({ id, seen: { limit: value, revision: done.success.revision }, note: null, limits, gone });
      const elsewhere = done.failure._tag === "SettingsConflict" && limits !== null;
      return LimitsMessage.Saved({ id, seen: null, note: { text: elsewhere ? copy.elsewhere : failureText(done.failure, changing), wanted: value, failed: !elsewhere }, limits, gone });
    }),
  );
}

export const LimitsNoDeps = Html.component({
  name: "Limits",
  props: Schema.Struct({ account: Schema.String, state: AccountState }),
  model: Model,
  message: LimitsMessage,
}).make({
  init: () => ({ limits: null, gone: false, unread: null, edits: {}, now: Date.now() }),
  update: ($, message) => {
    const { limits: rows, gone: locked, edits } = $.model;
    const editOf = (id: string) => edits[id] ?? untouched;
    const write = (id: string, edit: Edit, change: Partial<Model> = {}) => $.evolve({ ...change, edits: { ...(change.edits ?? edits), [id]: edit } });
    const send = (id: string, edit: Edit, change: Partial<Model> = {}) => {
      const row = (change.limits ?? rows)?.find((limit) => idOf(limit) === id);
      const { draft } = edit;
      if (row === undefined || draft === null) return write(id, { ...edit, draft: null }, change);
      if (draft.seen === null) return write(id, { ...edit, draft: { ...draft, step: "queued" } }, change);
      const saving = changeOf($.props.account, row, draft);
      if (saving === null) return write(id, { ...edit, draft: null }, change);
      return write(id, { draft: null, sent: { value: draft.value, seen: draft.seen }, note: null }, change).run(SaveLimit.make(saving));
    };
    return LimitsMessage.match(message, {
      Read: ({ limits, at }) => (limits === null ? $.evolve({ gone: true, now: at, unread: null, edits: {} }) : $.evolve({ limits, gone: false, now: at, unread: null, edits: standing(edits, limits) })),
      Failed: ({ failure }) => $.evolve({ unread: failure === stoppedText ? null : failure }),
      Moved: ({ id, value }) => {
        if (locked) return $;
        const edit = editOf(id);
        const seen = edit.draft === null ? (edit.sent === null ? (rows?.find((limit) => idOf(limit) === id)?.configured ?? null) : null) : edit.draft.seen;
        return write(id, { ...edit, draft: { value, seen, step: edit.draft?.step === "letGo" ? "letGo" : "moving", presses: edit.draft?.presses ?? 0 } });
      },
      Committed: ({ id, value }) => {
        const edit = editOf(id);
        if (edit.draft === null) return $;
        const draft = { ...edit.draft, value };
        return draft.step === "letGo" ? send(id, { ...edit, draft }) : write(id, { ...edit, draft: { ...draft, step: "resting", presses: draft.presses + 1 } });
      },
      LetGo: ({ id }) => {
        const edit = editOf(id);
        if (edit.draft?.step === "resting") return send(id, edit);
        return edit.draft?.step === "moving" ? write(id, { ...edit, draft: { ...edit.draft, step: "letGo" } }) : $;
      },
      Rested: ({ id }) => (editOf(id).draft?.step === "resting" ? send(id, editOf(id)) : $),
      Saved: ({ id, seen, note, limits, gone }) => {
        if (gone) return $.evolve({ gone, unread: null, edits: { [id]: { ...untouched, note } } });
        const { draft, sent } = editOf(id);
        const known = limits ?? (seen === null ? rows : (rows?.map((limit) => (idOf(limit) === id ? { ...limit, configured: seen } : limit)) ?? null));
        const edit: Edit = { draft: draft === null ? null : { ...draft, seen: draft.seen ?? seen ?? sent?.seen ?? null }, sent: null, note };
        const change: Partial<Model> = { limits: known, edits: standing({ ...edits, [id]: edit }, known ?? []), ...(limits === null ? {} : { unread: null }) };
        return draft?.step === "queued" ? send(id, edit, change) : $.evolve(change);
      },
    });
  },
  subscriptions: ({ props: { account, state }, model: { edits } }) => [
    Subscription.make(
      `limits ${account} ${state}`,
      rereading(readHeld(account), loading).pipe(Stream.map((read) => ("failure" in read ? LimitsMessage.Failed({ failure: read.failure }) : LimitsMessage.Read({ limits: read.answer, at: read.at })))),
    ),
    ...Object.entries(edits).flatMap(([id, { draft }]) =>
      draft?.step === "resting" ? [Subscription.make(`rest ${id} ${draft.presses}`, Stream.fromEffect(Effect.as(Effect.sleep("800 millis"), LimitsMessage.Rested({ id }))))] : [],
    ),
  ],
  view: (h, { limits, gone, unread, edits, now }) => {
    const rows = limits ?? [];
    if (rows.length === 0 && unread === null) return h.div.class("contents");
    return h.section.attrs({ "aria-labelledby": "account-limits", "data-part": "limits" }).class("flex flex-col gap-2").children(
      h.h2.attr("id", "account-limits").class("text-muted-foreground text-xs leading-4 font-medium").children(copy.title),
      rows.length === 0
        ? null
        : h.ul.attr("role", "list").class("bg-background @container divide-y overflow-hidden rounded-[10px] border").children(
            rows.map((limit, index) => {
              const id = idOf(limit);
              const { draft, sent, note } = edits[id] ?? untouched;
              const value = draft?.value ?? sent?.value ?? limit.configured.limit;
              const amount = copy.amount(value, limit.window);
              const spent = spentUntil(limit, now);
              return h.li.key(id).onMount(SaveOnLeave({ resting: draft?.step === "resting" ? changeOf(h.props.account, limit, draft) : null })).class("grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3 @lg:grid-cols-[minmax(0,1fr)_11rem_7rem] @lg:py-4 @2xl:grid-cols-[minmax(0,1fr)_15rem_7rem]").children(
                h.p.attr("id", `limit-${index}`).class("text-sm leading-5 font-medium wrap-break-word").children(limit.label ?? copy.dayTotal),
                h.p.class("text-muted-foreground self-start text-right text-sm leading-5 whitespace-nowrap tabular-nums @lg:col-start-3 @lg:self-center").children(amount),
                h.div.class("col-span-full -mb-1 @lg:mb-0 @lg:col-span-1 @lg:col-start-2 @lg:row-start-1").children(
                  Slider(h, {
                    key: id,
                    props: { value, min: 1, max: limit.maximum, largeStep: Math.max(1, Math.round(limit.maximum / 10)) },
                    labelledBy: `limit-${index}`,
                    valueText: amount,
                    onMove: ({ value }) => LimitsMessage.Moved({ id, value }),
                    onCommit: ({ value }) => LimitsMessage.Committed({ id, value }),
                    onLetGo: LimitsMessage.LetGo({ id }),
                    class: gone ? "cursor-not-allowed opacity-50" : undefined,
                  }),
                ),
                spent === null ? null : h.p.class("text-muted-foreground col-span-full text-xs leading-4 text-pretty").children(spent),
                note === null ? null : h.p.attr("role", note.failed ? "alert" : "status").class(cn("col-span-full text-xs leading-4 text-pretty", note.failed ? "text-destructive" : "text-muted-foreground")).children(note.text),
              );
            }),
          ),
      unread === null ? null : failureLine(h, unread),
    );
  },
});

export const Limits = LimitsNoDeps.pipe(Component.provide([SaveLimit.layer]));
