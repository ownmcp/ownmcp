import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "./ui/button.ts";
import { Icon } from "./ui/icon.ts";
import { CircleAlertIcon } from "./ui/icons.ts";

const copy = { title: "OwnMCP cannot open your data", again: "Try again" };

export const TryAgain = <Msg>(h: Html.H<Msg>, { trying, onPress }: { readonly trying: boolean; readonly onPress: Msg }) =>
  Button(h, { size: "sm", props: { disabled: trying, focusableWhenDisabled: true }, onPress }).children(copy.again);

export const LockedNotice = <Msg>(h: Html.H<Msg>, { text }: { readonly text: string }) =>
  <const C extends View.Children<Msg>>(...buttons: C) =>
    h.div.attrs({ role: "alert", "data-part": "locked" }).class("bg-background flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[10px] border px-4 py-3").children(
      h.div.class("flex min-w-0 flex-1 basis-56 gap-2.5").children(
        h.span.class("pt-0.5").children(Icon(h, CircleAlertIcon, { class: "size-4" })),
        h.div.class("min-w-0").children(h.p.class("text-sm leading-5 font-medium text-balance").children(copy.title), h.p.class("text-muted-foreground text-sm leading-5 text-pretty").children(text)),
      ),
      h.div.class("ml-auto flex flex-wrap justify-end gap-2 empty:hidden").children(buttons),
    );
