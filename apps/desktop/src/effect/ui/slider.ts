import type { Html } from "effect/ui/html"
import { Slider as SliderPrimitive, type SliderProps } from "effect/ui/kit"
import { cn } from "./utils.ts"

export const sliderClass =
  "relative flex w-full touch-none items-center select-none data-disabled:opacity-50 data-vertical:h-full data-vertical:min-h-40 data-vertical:w-auto data-vertical:flex-col"

export const sliderTrackClass =
  "relative grow overflow-hidden rounded-full bg-muted data-horizontal:h-1.5 data-horizontal:w-full data-vertical:h-full data-vertical:w-1.5"

export const sliderRangeClass = "absolute bg-primary select-none data-horizontal:h-full data-vertical:w-full"

export const sliderThumbClass =
  "block size-4 shrink-0 rounded-full border border-primary bg-white shadow-sm ring-ring/50 transition-field-colors select-none hover:ring-4 has-focus-visible:ring-4"

export const Slider = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly key: string
    readonly props: Omit<SliderProps, "value" | "orientation"> & { readonly value: number }
    readonly labelledBy: string
    readonly valueText: string
    readonly onMove: (event: { readonly value: number }) => NoInfer<Msg>
    readonly onCommit: (event: { readonly value: number }) => NoInfer<Msg>
    readonly onLetGo: NoInfer<Msg>
    readonly class?: string | undefined
  }
) =>
  SliderPrimitive(h, {
    key: options.key,
    props: options.props,
    onEmit: {
      Moved: ({ value }) => (typeof value === "number" ? options.onMove({ value }) : undefined),
      Committed: ({ value }) => (typeof value === "number" ? options.onCommit({ value }) : undefined)
    },
    view: (slider) =>
      slider
        .root(slider.control(h.div.class(cn(sliderClass, "h-6 px-2", options.class)).on("pointerup", options.onLetGo).on("pointercancel", options.onLetGo)))
        .attr("data-slot", "slider")
        .children(
          slider
            .track(h.span.class(cn(sliderTrackClass, "-mx-2")))
            .attr("data-slot", "slider-track")
            .children(slider.indicator(h.span.class(cn(sliderRangeClass, "left-(--slider-indicator-start) w-(--slider-indicator-size)"))).attr("data-slot", "slider-range")),
          slider
            .thumb({
              element: h.span.class(cn(sliderThumbClass, "absolute top-1/2 left-(--slider-thumb-position) -translate-x-(--slider-thumb-position) -translate-y-1/2")),
              input: h.input.attrs({ "aria-labelledby": options.labelledBy, "aria-valuetext": options.valueText }).on("blur", options.onLetGo)
            })
            .attr("data-slot", "slider-thumb")
        )
  })
