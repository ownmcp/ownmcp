import { ClientRegistration } from "@ownmcp.dev/actions/registry";
import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { card, header } from "./assistant-dialog.ts";
import { failureText, removingSignIns } from "./catalog.ts";
import { failureLine } from "./pages/lines.ts";
import type { Removal } from "./registration-reads.ts";
import { noteOf, signedInLine, signIns, unusedForLong, usedLine } from "./registration-state.ts";
import { quoted } from "./registration-view.ts";
import { Button } from "./ui/button.ts";
import { Checkbox } from "./ui/checkbox.ts";
import { Dialog, DialogBody, DialogContent, DialogFooter } from "./ui/dialog.ts";

const copy = {
  title: "Remove older sign-ins",
  origin: "They can come from one computer or from several, and OwnMCP cannot tell which.",
  stays: "Stays",
  close: "Close",
  cancel: "Cancel",
  remove: "Remove",
};

export const Older = Schema.Struct({
  name: Schema.String,
  entries: Schema.Array(ClientRegistration),
  checked: Schema.Array(Schema.String),
  note: Schema.String,
  at: Schema.Number,
  removing: Schema.Boolean,
  failure: Schema.NullOr(Schema.String),
});

export type Older = typeof Older.Type;

export const olderIn = (name: string, entries: ReadonlyArray<ClientRegistration>, now: number): Older => ({ name, entries, checked: unusedForLong(entries, now), note: noteOf(entries, now), at: now, removing: false, failure: null });

export const toggled = (older: Older, clientId: string): Older => ({ ...older, checked: older.checked.includes(clientId) ? older.checked.filter((held) => held !== clientId) : [...older.checked, clientId] });

export const afterRemoval = (older: Older, { removed, kept, error }: Removal): Older =>
  error === null
    ? older
    : { ...older, entries: older.entries.filter(({ clientId }) => !removed.includes(clientId)), checked: kept, removing: false, failure: failureText(error, removingSignIns(kept.length)) };

export const OlderButton = <Msg>(h: Html.H<Msg>, { name, onPress }: { readonly name: string; readonly onPress: NoInfer<Msg> }) =>
  Button(h, { variant: "outline", size: "sm", class: "h-7 shrink-0 rounded-lg px-2.5", onPress }).attrs({ "aria-label": `${copy.title} named ${name}`, "aria-haspopup": "dialog" }).children(copy.title);

export const OlderDialog = <Msg>(
  h: Html.H<Msg>,
  { older, open, onToggle, onRemove, onClose, onClosed }: { readonly older: Older | null; readonly open: boolean; readonly onToggle: (clientId: string) => NoInfer<Msg>; readonly onRemove: NoInfer<Msg>; readonly onClose: NoInfer<Msg>; readonly onClosed: NoInfer<Msg> },
) =>
  Dialog(h, {
    key: "older",
    open: open && older !== null,
    onClose,
    onClosed,
    startsOnPart: true,
    view: (dialog) => {
      const shown = h.div.class("contents");
      if (older === null) return shown;
      const { name, entries, checked, note, at, removing, failure } = older;
      const label = `Sign-ins named ${name}`;
      return shown.children(DialogContent(
        h,
        dialog,
        { closeLabel: copy.close, class: "max-w-[min(28rem,calc(100%-2rem))]" },
        header(h, dialog, copy.title, h.span.children(`${signIns(entries.length)} ${entries.length === 1 ? "uses" : "use"} the name `, quoted(h, name), `. ${copy.origin}`), { class: "pr-8" }),
        DialogBody(
          h,
          { key: "entries", label },
          h.ul.attrs({ role: "list", "aria-label": label }).class(card).children(
            entries.map((entry, index) => {
              const box = `older-${entry.clientId}`;
              const words = [h.span.class("text-sm leading-5 font-medium").children(usedLine(entry, at)), h.span.class("text-muted-foreground text-xs leading-4 text-pretty").children(signedInLine(entry, at))] as const;
              const column = "flex min-w-0 grow flex-col";
              return h.li.key(entry.clientId).class("flex min-h-14 items-center gap-3 px-3 py-2").children(
                ...(index === 0
                  ? [h.span.class("size-4 shrink-0"), h.span.class(column).children(...words), h.span.class("text-muted-foreground shrink-0 text-sm leading-5").children(copy.stays)]
                  : [Checkbox(h, { key: box, props: { id: box, checked: checked.includes(entry.clientId), disabled: removing }, onToggle: () => onToggle(entry.clientId) }), h.label.attr("for", box).class(column).children(...words)]),
              );
            }),
          ),
        ),
        h.p.attr("role", "status").class("text-muted-foreground text-pretty").children(note),
        failure === null ? null : failureLine(h, failure),
        DialogFooter(h).children(
          dialog.initialFocus(Button(h, { variant: "outline", size: "sm", element: dialog.close(h.button) })).children(removing ? copy.close : copy.cancel),
          Button(h, { size: "sm", props: { disabled: removing || checked.length === 0, focusableWhenDisabled: removing }, onPress: onRemove }).children(checked.length === 0 ? copy.remove : `${copy.remove} ${signIns(checked.length)}`),
        ),
      ));
    },
  });
