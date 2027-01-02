import type { Html } from "effect/ui/html";
import { accountCopy } from "./account-copy.ts";
import { connectCopy } from "./connect-copy.ts";
import type { Offer } from "./deletion.ts";
import { CircleMinusIcon, HistoryIcon } from "./icons.ts";
import type { RemovalStep } from "./removal.ts";
import { Button } from "./ui/button.ts";
import { DropdownMenu } from "./ui/dropdown-menu.ts";
import { Icon } from "./ui/icon.ts";
import { MoreHorizontalIcon, PlusIcon, RefreshCcwIcon, Trash2Icon } from "./ui/icons.ts";

const signIn = { value: "signIn", label: connectCopy.signInAgain, icon: RefreshCcwIcon } as const;

const another = { value: "another", label: connectCopy.another, icon: PlusIcon } as const;

const entries = {
  activity: { value: "activity", label: accountCopy.activity, icon: HistoryIcon },
  remove: { value: "remove", label: accountCopy.remove, icon: CircleMinusIcon },
  removeAndDelete: { value: "removeAndDelete", label: accountCopy.deleteData, icon: Trash2Icon, destructive: true },
  delete: { value: "delete", label: accountCopy.deleteData, icon: Trash2Icon, destructive: true },
} as const;

type AccountMenuOptions<Msg> = {
  readonly key: string;
  readonly label: string;
  readonly offers: ReadonlyArray<Offer>;
  readonly step: RemovalStep;
  readonly onOpenChange: (open: boolean) => NoInfer<Msg>;
  readonly onSignIn: NoInfer<Msg> | null;
  readonly onAnother: NoInfer<Msg> | null;
  readonly onPick: (offer: Offer) => NoInfer<Msg>;
};

export const AccountMenu = <Msg>(h: Html.H<Msg>, { key, label, offers, step, onOpenChange, onSignIn, onAnother, onPick }: AccountMenuOptions<Msg>) =>
  DropdownMenu(h, {
    key,
    props: { open: step === "menu", items: offers.flatMap((offer) => [entries[offer], ...(offer !== "activity" ? [] : [...(onSignIn === null ? [] : [signIn]), ...(onAnother === null ? [] : [another])])]) },
    align: "end",
    class: "w-auto whitespace-nowrap",
    trigger: (element) => Button(h, { variant: "ghost", size: "icon-sm", element }).attr("aria-label", label).children(Icon(h, MoreHorizontalIcon)),
    onOpenChange,
    onPick: (value) => (value === "signIn" ? (onSignIn ?? undefined) : value === "another" ? (onAnother ?? undefined) : onPick(value)),
  });
