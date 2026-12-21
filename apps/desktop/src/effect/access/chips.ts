import { Command } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { Checkbox as CheckboxPrimitive } from "effect/ui/kit";
import { checkboxClass } from "../ui/checkbox.ts";
import { Icon } from "../ui/icon.ts";
import { CheckIcon, MinusIcon } from "../ui/icons.ts";
import { ScrollArea } from "../ui/scroll-area.ts";
import { cn } from "../ui/utils.ts";

export type ChipAccount = { readonly key: string; readonly label: string };

const chipClass =
  "flex h-9 shrink-0 scroll-mx-10 items-center gap-2 rounded-md border bg-background px-3 text-sm leading-5 whitespace-nowrap shadow-xs outline-hidden focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50";

const ChipRef = Html.ref("AccountChips.chip", "button");

export const revealChip = (key: string) => HtmlCommand.ScrollIntoView.make({ ref: ChipRef.at(key), options: { block: "nearest", inline: "nearest" } }).pipe(Command.asNoop);

const boxClass = cn(checkboxClass, "pointer-events-none grid place-content-center [&>svg]:size-3.5");

const Chip = <Msg>(h: Html.H<Msg>, options: { readonly key: string; readonly label: string; readonly checked: boolean; readonly indeterminate?: boolean; readonly onToggle: (checked: boolean) => Msg; readonly onFocus?: Msg }) =>
  CheckboxPrimitive(h, {
    key: options.key,
    props: { checked: options.checked, indeterminate: options.indeterminate === true },
    onEmit: { Toggled: ({ checked }) => options.onToggle(checked) },
    view: (checkbox) =>
      checkbox
        .root(options.onFocus === undefined ? h.button.class(chipClass) : h.button.ref(ChipRef.at(options.key)).on("focus", options.onFocus).class(chipClass))
        .attr("data-slot", "account-chip")
        .children(
          checkbox
            .indicator(h.span.class(boxClass))
            .attr("data-state", checkbox.indeterminate ? "indeterminate" : checkbox.checked ? "checked" : "unchecked")
            .children(Icon(h, CheckIcon, { class: "t-check-tick col-start-1 row-start-1" }), checkbox.indeterminate ? Icon(h, MinusIcon, { class: "col-start-1 row-start-1" }) : null),
          h.span.children(options.label),
        ),
  });

export const AccountChips = <Msg>(
  h: Html.H<Msg>,
  options: { readonly accounts: ReadonlyArray<ChipAccount>; readonly checked: ReadonlyArray<string>; readonly onToggle: (key: string, checked: boolean) => Msg; readonly onAll: (checked: boolean) => Msg; readonly onFocus: (key: string) => Msg },
) => {
  const { accounts, checked } = options;
  if (accounts.length < 2) return null;
  const all = accounts.every((account) => checked.includes(account.key));
  return h.div.key("chips").class("group/chips flex flex-col gap-2").children(
    h.p.attr("id", "settings-for").class("text-sm leading-5 font-medium").children(
      "Settings for",
      h.span.attr("data-slot", "chips-count").class("text-muted-foreground hidden font-normal group-has-[[data-has-overflow-x]]/chips:inline").children(` ${checked.length} of ${accounts.length} accounts`),
    ),
    h.div.attrs({ role: "group", "aria-labelledby": "settings-for" }).class("flex min-w-0 items-start gap-2").children(
      h.div.class("flex shrink-0 items-center gap-2 pt-0.5").children(
        Chip(h, { key: "chip-all", label: "All", checked: all, indeterminate: !all && checked.length > 0, onToggle: options.onAll }),
        h.span.attr("aria-hidden", "true").class("bg-border h-6 w-px shrink-0"),
      ),
      ScrollArea(
        h,
        { key: "chips-scroll", orientation: "horizontal", fade: true, label: "Accounts", class: "min-w-0 flex-1", contentClass: "flex w-max gap-2 px-0.5 pt-0.5 pb-3" },
        ...accounts.map((account) => Chip(h, { key: `chip-${account.key}`, label: account.label, checked: checked.includes(account.key), onToggle: (on) => options.onToggle(account.key, on), onFocus: options.onFocus(`chip-${account.key}`) })),
      ),
    ),
  );
};
