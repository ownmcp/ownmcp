import type { Step } from "@ownmcp.dev/actions/clients";
import { commandLine } from "@ownmcp.dev/actions/reports";
import type { Html } from "effect/ui/html";
import type * as View from "effect/ui/View";
import { Button, buttonVariants } from "./ui/button.ts";
import { DialogBody, DialogDescription, DialogHeader, type DialogParts, DialogTitle } from "./ui/dialog.ts";
import { Icon } from "./ui/icon.ts";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, CopyIcon } from "./ui/icons.ts";
import { cn } from "./ui/utils.ts";

const copy = {
  show: "Show the text",
  hide: "Hide the text",
  copy: "Copy",
  copied: "Copied",
  uncopied: "Copying did not work. Select the text and copy it yourself.",
};

export const untilArmed = "1 second";

export const card = "bg-background divide-y overflow-hidden rounded-[10px] border";

const joined = (names: ReadonlyArray<string>, word: "and" | "or") => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} ${word} ${names.at(-1)}`);

export const allOf = (names: ReadonlyArray<string>) => joined(names, "and");

export const anyOf = (names: ReadonlyArray<string>) => joined(names, "or");

export const textOf = ({ commandBefore, command, entry = "" }: Step) => (command === undefined ? entry.trimEnd() : [...(commandBefore === undefined ? [] : [commandBefore]), command].map(commandLine).join("\n"));

export const statusLine = <Msg>(h: Html.H<Msg>, text: string) => h.p.key(text).attr("role", "status").class("text-muted-foreground text-sm leading-5 text-pretty wrap-anywhere").children(text);

export const link = <Msg>(h: Html.H<Msg>, href: string, label: string) => h.a.class(cn(buttonVariants({ variant: "outline", size: "sm" }), "shrink-0")).attr("href", href).children(label);

export const linkBox = <Msg>(h: Html.H<Msg>) => h.div.class("flex min-h-12 items-center gap-3 rounded-[10px] border py-1.5 pr-2 pl-3");

export const LineWithLink = <Msg>(h: Html.H<Msg>, { text, href, label }: { readonly text: string; readonly href: string; readonly label: string }) =>
  linkBox(h).key(text).children(h.p.class("min-w-0 grow text-sm leading-5 text-pretty").children(text), link(h, href, label));

export const header = <Msg>(h: Html.H<Msg>, dialog: DialogParts, title: View.Input<NoInfer<Msg>>, about: View.Input<NoInfer<Msg>>, options: { readonly class?: string } = {}) =>
  DialogHeader(h)
    .attr("aria-live", "polite")
    .children(
      DialogTitle(h, dialog).class(cn(options.class)).children(title),
      about === null ? null : DialogDescription(h, dialog).class("text-pretty wrap-anywhere").children(about),
    );

type Fold<Msg> = { readonly label: string; readonly name: string; readonly unfolded: boolean; readonly onToggle: NoInfer<Msg> };

export const FoldBox = <Msg>(h: Html.H<Msg>, { label, name, unfolded, onToggle }: Fold<Msg>, content: View.Content<NoInfer<Msg>>) =>
  DialogBody(
    h,
    { key: "text", label },
    h.div.class(card).children(
      h.button
        .class("flex h-10 w-full items-center justify-between px-3 text-left text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset")
        .attrs({ type: "button", "aria-expanded": unfolded ? "true" : "false" })
        .on("click", onToggle)
        .children(name, Icon(h, unfolded ? ChevronUpIcon : ChevronDownIcon, { class: "text-muted-foreground size-4" })),
      unfolded ? content : null,
    ),
  );

export const TextBox = <Msg>(h: Html.H<Msg>, { text, ...fold }: Omit<Fold<Msg>, "name"> & { readonly text: string }) =>
  FoldBox(
    h,
    { ...fold, name: fold.unfolded ? copy.hide : copy.show },
    h.p
      .key("text")
      .class("selectable text-muted-foreground px-3 py-2.5 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere")
      .children(...text.split(/(?<=[/\\])/u).flatMap((part) => [part, h.wbr])),
  );

export const copyLine = <Msg>(h: Html.H<Msg>, copied: boolean | null, extra?: string) =>
  h.p.attr("role", "status").class(copied === false ? cn("text-muted-foreground text-sm leading-5", extra) : "sr-only").children(copied === null ? null : copied ? copy.copied : copy.uncopied);

export const CopyTextButton = <Msg>(h: Html.H<Msg>, { copied, onCopy }: { readonly copied: boolean | null; readonly onCopy: NoInfer<Msg> }) =>
  Button(h, { size: "sm", onPress: onCopy }).children(Icon(h, copied === true ? CheckIcon : CopyIcon), copy.copy);
