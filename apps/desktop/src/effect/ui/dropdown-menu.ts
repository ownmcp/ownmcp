import type { Html } from "effect/ui/html"
import { Menu as MenuPrimitive, type ButtonElement } from "effect/ui/kit"
import { Icon, type IconData } from "./icon.ts"
import { popoverResetClass } from "./select.ts"
import { cn } from "./utils.ts"

export const dropdownMenuContentClass =
  "z-50 w-(--anchor-width) min-w-32 overflow-x-hidden overflow-y-auto rounded-md bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 outline-none motion-safe:data-[side=bottom]:slide-in-from-top-2 motion-safe:data-[side=inline-end]:slide-in-from-left-2 motion-safe:data-[side=inline-start]:slide-in-from-right-2 motion-safe:data-[side=left]:slide-in-from-right-2 motion-safe:data-[side=right]:slide-in-from-left-2 motion-safe:data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 motion-safe:data-open:zoom-in-95 data-closed:animate-out data-closed:overflow-hidden data-closed:fade-out-0 motion-safe:data-closed:zoom-out-95"

export const dropdownMenuItemClass =
  "group/dropdown-menu-item relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-8 data-[inset]:pl-8 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg]:text-destructive"

/**
 * A dropdown menu, styled as shadcn/ui's, that opens below its trigger and lists `items`.
 * `trigger` styles the button that opens it, such as a `Button` with `element`.
 *
 * ```ts
 * DropdownMenu(h, {
 *   key: "new-accounts",
 *   props: { open: model.open, items: [{ value: "none", label: "No access" }, { value: "read", label: "Read only" }] },
 *   trigger: (element) => Button(h, { variant: "outline", element }).children("Read only"),
 *   onOpenChange: (open) => Message.ChangedOpen({ open }),
 *   onPick: (value) => Message.Picked({ value })
 * })
 * ```
 */
export const DropdownMenu = <Msg, V extends string>(
  h: Html.H<Msg>,
  options: {
    readonly key: string
    readonly props: {
      readonly open: boolean
      readonly items: ReadonlyArray<{ readonly value: V; readonly label: string; readonly disabled?: boolean | undefined; readonly icon?: IconData | undefined; readonly destructive?: boolean | undefined }>
      readonly disabled?: boolean | undefined
    }
    readonly trigger: (element: ButtonElement<Msg>) => ButtonElement<Msg>
    readonly onOpenChange: (open: boolean) => NoInfer<Msg> | undefined
    readonly onPick: (value: V) => NoInfer<Msg> | undefined
    readonly align?: "start" | "end" | undefined
    readonly class?: string | undefined
  }
) => {
  const values = new Set<string>(options.props.items.map((item) => item.value))
  const known = (value: string): value is V => values.has(value)
  return MenuPrimitive(h, {
    key: options.key,
    props: { ...options.props, items: options.props.items.map(({ value, label, disabled }) => ({ value, label, disabled })), side: "bottom", align: options.align ?? "start", sideOffset: 4 },
    onEmit: {
      RequestedOpen: () => options.onOpenChange(true),
      RequestedClose: () => options.onOpenChange(false),
      Picked: ({ value }) => (known(value) ? options.onPick(value) : undefined),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined
    },
    view: (menu) =>
      h.div.class("contents").children(
        options.trigger(menu.trigger({ element: h.button }).attr("data-slot", "dropdown-menu-trigger")),
        menu.positioner(h.div.class(popoverResetClass)).children(
          menu
            .popup(h.div.class(cn(dropdownMenuContentClass, options.class)))
            .attr("data-slot", "dropdown-menu-content")
            .children(
              options.props.items.map(({ value, label, icon, destructive }) =>
                menu
                  .item({ element: h.div.class(dropdownMenuItemClass), value })
                  .attrs({ "data-slot": "dropdown-menu-item", "data-variant": destructive === true ? "destructive" : "default" })
                  .children(icon === undefined ? null : Icon(h, icon), label)
              )
            )
        )
      )
  })
}
