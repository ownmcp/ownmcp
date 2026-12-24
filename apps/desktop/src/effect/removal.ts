import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import type { Site } from "./access/contract.ts";
import { accountCopy } from "./account-copy.ts";
import { connectCopy } from "./connect-copy.ts";
import { CircleMinusIcon } from "./icons.ts";
import { Logo } from "./logo.ts";
import { Button } from "./ui/button.ts";
import { DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, type DialogParts, DialogTitle } from "./ui/dialog.ts";
import { DropdownMenu } from "./ui/dropdown-menu.ts";
import { Icon } from "./ui/icon.ts";
import { MoreHorizontalIcon, RefreshCcwIcon } from "./ui/icons.ts";

export const RemovalStep = Schema.Literals(["closed", "menu", "dialog"]);

export type RemovalStep = typeof RemovalStep.Type;

export const menuStep = (step: RemovalStep, open: boolean): RemovalStep => (open ? "menu" : step === "menu" ? "closed" : step);

export const signInItem = { value: "signIn", label: connectCopy.signInAgain, icon: RefreshCcwIcon } as const;

export const AccountMenu = <Msg>(
  h: Html.H<Msg>,
  { key, label, step, onOpenChange, onSignIn, onRemove }: { readonly key: string; readonly label: string; readonly step: RemovalStep; readonly onOpenChange: (open: boolean) => NoInfer<Msg>; readonly onSignIn: NoInfer<Msg> | null; readonly onRemove: NoInfer<Msg> },
) =>
  DropdownMenu(h, {
    key,
    props: { open: step === "menu", items: [...(onSignIn === null ? [] : [signInItem]), { value: "remove" as const, label: accountCopy.remove, icon: CircleMinusIcon }] },
    align: "end",
    class: "w-auto whitespace-nowrap",
    trigger: (element) => Button(h, { variant: "ghost", size: "icon-sm", element }).attr("aria-label", label).children(Icon(h, MoreHorizontalIcon)),
    onOpenChange,
    onPick: (value) => (value === "signIn" && onSignIn !== null ? onSignIn : onRemove),
  });

export const RemovalContent = <Msg>(
  h: Html.H<Msg>,
  dialog: DialogParts,
  { label, site, waits, onRemove }: { readonly label: string; readonly site: typeof Site.Type | null; readonly waits: boolean; readonly onRemove: NoInfer<Msg> },
) =>
  DialogContent(
    h,
    dialog,
    { closeLabel: accountCopy.close },
    h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(site === null ? null : Logo(h, site.logo, { class: "size-5" })),
    DialogHeader(h).children(DialogTitle(h, dialog).children(accountCopy.removeTitle), DialogDescription(h, dialog).children(site === null ? label : accountCopy.removeWhich(label, site.label))),
    DialogBody(
      h,
      { key: "facts", label: accountCopy.removeTitle },
      h.dl.class("grid grid-cols-[auto_1fr] gap-x-4 gap-y-3 leading-5").children(
        h.dt.class("font-medium").children(accountCopy.ends),
        h.dd.class("text-muted-foreground").children(accountCopy.endsText),
        h.dt.class("font-medium").children(accountCopy.stays),
        h.dd.class("text-muted-foreground").children(accountCopy.staysText),
      ),
    ),
    DialogFooter(h).children(
      Button(h, { variant: "outline", size: "sm", element: dialog.close(h.button) }).children(accountCopy.cancel),
      Button(h, { size: "sm", props: { disabled: waits, focusableWhenDisabled: true }, onPress: onRemove }).children(accountCopy.remove),
    ),
  );
