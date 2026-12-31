import type { Html } from "effect/ui/html"
import { ScrollArea as ScrollAreaPrimitive } from "effect/ui/kit"
import type * as View from "effect/ui/View"
import { cn } from "./utils.ts"

export type ScrollAreaOrientation = "vertical" | "horizontal"

export const scrollAreaClass = "relative"

export const scrollAreaViewportClass =
  "size-full rounded-[inherit] outline-hidden transition-field-colors focus-visible:ring-3 focus-visible:ring-ring/50 data-[orientation=both]:overflow-auto! data-horizontal:overflow-x-auto! data-vertical:overflow-y-auto!"

export const scrollAreaScrollbarClass =
  "flex touch-none p-px transition-colors select-none data-horizontal:h-2.5 data-horizontal:flex-col data-horizontal:border-t data-horizontal:border-t-transparent data-vertical:h-full data-vertical:w-2.5 data-vertical:border-l data-vertical:border-l-transparent"

export const scrollAreaThumbClass = "relative flex-1 rounded-full bg-border"

export const scrollAreaFadeClass =
  "before:pointer-events-none before:absolute before:inset-y-0 before:start-0 before:z-10 before:hidden before:w-10 before:bg-linear-to-r before:from-background before:to-transparent after:pointer-events-none after:absolute after:inset-y-0 after:end-0 after:z-10 after:hidden after:w-10 after:bg-linear-to-l after:from-background after:to-transparent data-overflow-x-start:before:block data-overflow-x-end:after:block"

/**
 * A scroll area, styled as shadcn/ui's. The scrollbar shows only while its axis overflows.
 * `fade` covers an edge with hidden content with a 40 px fade, from the kit's
 * `data-overflow-x-start` and `data-overflow-x-end`.
 *
 * `ScrollArea(h, { key: "accounts", orientation: "horizontal", fade: true, label: "Accounts" }, chips)`
 */
export const ScrollArea = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly key: string
    readonly orientation?: ScrollAreaOrientation | undefined
    readonly fade?: boolean | undefined
    readonly label?: string | undefined
    readonly class?: string | undefined
    readonly contentClass?: string | undefined
  },
  ...children: ReadonlyArray<View.Content<NoInfer<Msg>> | null>
) => {
  const orientation = options.orientation ?? "vertical"
  return ScrollAreaPrimitive(h, {
    key: options.key,
    view: (area) =>
      area
        .root(h.div.class(cn(scrollAreaClass, options.fade === true && scrollAreaFadeClass, options.class)))
        .attr("data-slot", "scroll-area")
        .children(
          area
            .viewport(h.div.class(scrollAreaViewportClass))
            .attrs({ "data-slot": "scroll-area-viewport", "data-orientation": orientation, "aria-label": options.label })
            .children(area.content(h.div.class(cn(options.contentClass))).children(...children)),
          area.scrollbar({
            element: h.div.class(scrollAreaScrollbarClass).attr("data-slot", "scroll-area-scrollbar"),
            thumb: h.div.class(scrollAreaThumbClass).attr("data-slot", "scroll-area-thumb"),
            orientation
          })
        )
  })
}
