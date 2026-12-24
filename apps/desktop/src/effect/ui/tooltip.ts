import type { Html } from "effect/ui/html"
import { Tooltip as TooltipPrimitive } from "effect/ui/kit"
import { popoverResetClass } from "./select.ts"
import { cn } from "./utils.ts"

export const tooltipContentClass =
  "z-50 inline-flex w-fit max-w-xs origin-(--transform-origin) items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-xs text-background has-data-[slot=kbd]:pr-1.5 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 motion-safe:data-[side=bottom]:slide-in-from-top-2 motion-safe:data-[side=left]:slide-in-from-right-2 motion-safe:data-[side=right]:slide-in-from-left-2 motion-safe:data-[side=top]:slide-in-from-bottom-2 motion-safe:data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 motion-safe:data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 motion-safe:data-closed:zoom-out-95"

const tooltipArrowClass =
  "z-50 size-2.5 translate-y-[calc(-50%-2px)] rotate-45 rounded-xs bg-foreground fill-foreground data-[side=bottom]:top-1 data-[side=top]:-bottom-2.5"

export const Tooltip = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly key: string
    readonly open: boolean
    readonly text: string
    readonly trigger: Html.Element<Msg, never, Html.EventsOf<"a">, HTMLAnchorElement, "a">
    readonly onOpenChange: (open: boolean) => NoInfer<Msg> | undefined
    readonly class?: string | undefined
  }
) =>
  TooltipPrimitive(h, {
    key: options.key,
    props: { open: options.open, delay: 0, sideOffset: 8, disableHoverablePopup: true },
    onEmit: { RequestedOpen: () => options.onOpenChange(true), RequestedClose: () => options.onOpenChange(false) },
    view: (tooltip) =>
      h.span.class("contents").children(
        tooltip.trigger(options.trigger).attr("data-slot", "tooltip-trigger"),
        tooltip.positioner(h.div.class(popoverResetClass)).children(
          tooltip
            .popup(h.div.class(cn("relative", tooltipContentClass, options.class)))
            .attr("data-slot", "tooltip-content")
            .children(options.text, tooltip.arrow(h.div.class(tooltipArrowClass)))
        )
      )
  })
