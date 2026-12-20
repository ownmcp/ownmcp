import type { Html } from "effect/ui/html"
import { Select as SelectPrimitive, type SelectItem } from "effect/ui/kit"
import { Icon } from "./icon.ts"
import { CheckIcon, ChevronDownIcon } from "./icons.ts"
import { cn } from "./utils.ts"

export type SelectSize = "sm" | "default"

export const selectTriggerClass =
  "flex w-fit items-center justify-between gap-1.5 rounded-md border border-input bg-transparent py-2 pr-2 pl-2.5 text-sm whitespace-nowrap shadow-xs outline-hidden transition-field-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-placeholder:text-muted-foreground data-[size=default]:h-9 data-[size=sm]:h-8 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-1.5 dark:bg-input/30 dark:hover:bg-input/50 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"

export const selectContentClass =
  "relative isolate z-50 min-w-36 overflow-x-hidden overflow-y-auto rounded-md bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 motion-safe:data-[side=bottom]:slide-in-from-top-2 motion-safe:data-[side=inline-end]:slide-in-from-left-2 motion-safe:data-[side=inline-start]:slide-in-from-right-2 motion-safe:data-[side=left]:slide-in-from-right-2 motion-safe:data-[side=right]:slide-in-from-left-2 motion-safe:data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 motion-safe:data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 motion-safe:data-closed:zoom-out-95"

export const selectViewportClass = "w-full min-w-(--anchor-width) scroll-my-1 p-1"

export const selectItemClass =
  "relative flex w-full cursor-default items-center gap-2 rounded-sm py-1.5 pr-8 pl-2 text-sm outline-hidden select-none focus:bg-accent focus:bg-accent focus:text-accent-foreground focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2"

export const selectItemIndicatorClass = "absolute end-2 flex size-3.5 items-center justify-center"

export const selectIconClass = "pointer-events-none size-4 text-muted-foreground"

export const popoverResetClass = "m-0 overflow-visible border-0 bg-transparent p-0"

/**
 * A select, styled as shadcn/ui's, with its popup below the trigger. The trigger shows the
 * selected item's label, or `placeholder` while `value` is `null`.
 *
 * ```ts
 * Select(h, {
 *   key: "writes",
 *   props: { open: model.open, value: model.writes, items: [{ value: "allowed", label: "Allowed" }, { value: "blocked", label: "Not allowed" }], placeholder: "Differs" },
 *   label: "Writes",
 *   onOpenChange: (open) => Message.ChangedOpen({ open }),
 *   onPick: (value) => Message.Picked({ value })
 * })
 * ```
 */
export const Select = <Msg, V extends string>(
  h: Html.H<Msg>,
  options: {
    readonly key: string
    readonly props: {
      readonly open: boolean
      readonly items: ReadonlyArray<SelectItem<V>>
      readonly value: V | null
      readonly placeholder?: string | undefined
      readonly disabled?: boolean | undefined
      readonly id?: string | undefined
    }
    readonly onOpenChange: (open: boolean) => NoInfer<Msg> | undefined
    readonly onPick: (value: V) => NoInfer<Msg> | undefined
    readonly label?: string | undefined
    readonly size?: SelectSize | undefined
    readonly class?: string | undefined
  }
) => {
  const values = new Set<string>(options.props.items.map((item) => item.value))
  const known = (value: unknown): value is V => typeof value === "string" && values.has(value)
  return SelectPrimitive(h, {
    key: options.key,
    props: { ...options.props, alignItemWithTrigger: false, side: "bottom", sideOffset: 4 },
    onEmit: {
      RequestedOpen: () => options.onOpenChange(true),
      RequestedClose: () => options.onOpenChange(false),
      Picked: ({ value }) => (known(value) ? options.onPick(value) : undefined),
      Settled: () => undefined
    },
    view: (select) =>
      h.div.class("contents").children(
        select
          .trigger(h.button.class(cn(selectTriggerClass, options.class)))
          .attrs({ "data-slot": "select-trigger", "data-size": options.size ?? "default", "aria-label": options.label })
          .children(
            select.value(h.span).attr("data-slot", "select-value"),
            Icon(h, ChevronDownIcon, { class: selectIconClass })
          ),
        select.positioner(h.div.class(popoverResetClass)).children(
          select
            .popup(h.div.class(selectContentClass))
            .attr("data-slot", "select-content")
            .children(
              select.list(h.div.class(selectViewportClass)).children(
                options.props.items.map(({ value, label }) =>
                  select
                    .item({ element: h.div.class(selectItemClass), value })
                    .attr("data-slot", "select-item")
                    .children(
                      select.itemIndicator({ element: h.span.class(selectItemIndicatorClass), value })?.children(Icon(h, CheckIcon)),
                      select.itemText(h.div).children(label)
                    )
                )
              )
            )
        )
      )
  })
}
