import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button, type ButtonVariants } from "./ui/button.ts";
import type { DialogParts } from "./ui/dialog.ts";
import { Icon, type IconData } from "./ui/icon.ts";
import { CircleAlertIcon, InfoIcon } from "./ui/icons.ts";

const copy = { title: "OwnMCP cannot open your data", again: "Try again" };

export const TryAgain = <Msg>(
  h: Html.H<Msg>,
  { trying, onPress, label = copy.again, variant, class: extra }: { readonly trying: boolean; readonly onPress: Msg; readonly label?: string; readonly variant?: ButtonVariants["variant"]; readonly class?: string | undefined },
) => Button(h, { variant, size: "sm", class: extra, props: { disabled: trying, focusableWhenDisabled: true }, onPress }).children(label);

type Words<Msg> = { readonly icon: IconData; readonly title: string; readonly text?: string | View.Content<Msg>; readonly describes?: DialogParts };

const textLine = <Msg>(h: Html.H<Msg>, { text, describes }: Words<Msg>) => {
  const line = h.p.class("text-muted-foreground text-sm leading-5 text-pretty");
  return (describes === undefined ? line : describes.description(line)).children(text);
};

const words = <Msg>(h: Html.H<Msg>, shown: Words<Msg>) => [
  h.span.class("pt-0.5").children(Icon(h, shown.icon, { class: "size-4" })),
  h.div.class("min-w-0").children(h.p.class("text-sm leading-5 font-medium text-balance").children(shown.title), shown.text === undefined ? null : textLine(h, shown)),
];

export const Notice = <Msg>(h: Html.H<Msg>, { role, ...shown }: Words<Msg> & { readonly role: "alert" | "status" }) =>
  h.div.attr("role", role).class("bg-background flex gap-2.5 rounded-[10px] border px-4 py-3").children(...words(h, shown));

const withButtons = <Msg>(h: Html.H<Msg>, attrs: { readonly role?: "alert"; readonly "data-part": string }, shown: Words<Msg>) =>
  <const C extends View.Children<Msg>>(...buttons: C) =>
    h.div.attrs(attrs).class("bg-background flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[10px] border px-4 py-3").children(
      h.div.class("flex min-w-0 flex-1 basis-56 gap-2.5").children(...words(h, shown)),
      h.div.class("ml-auto flex flex-wrap justify-end gap-2 empty:hidden").children(buttons),
    );

export const LockedNotice = <Msg>(h: Html.H<Msg>, { text }: { readonly text: string }) => withButtons(h, { role: "alert", "data-part": "locked" }, { icon: CircleAlertIcon, title: copy.title, text });

export const DoneNotice = <Msg>(h: Html.H<Msg>, shown: Pick<Words<Msg>, "title" | "text">) => withButtons(h, { "data-part": "done" }, { icon: InfoIcon, ...shown });
