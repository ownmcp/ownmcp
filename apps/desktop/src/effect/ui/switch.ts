import type { Html } from "effect/ui/html"
import { Switch as SwitchPrimitive, type SwitchButton, type SwitchParts, type SwitchProps } from "effect/ui/kit"
import { cn } from "./utils.ts"

export type SwitchSize = "sm" | "default"

export const switchClass =
  "t-switch peer group/switch relative inline-flex shrink-0 items-center rounded-full border border-transparent shadow-xs outline-hidden transition-all after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-[size=default]:h-[18.4px] data-[size=default]:w-8 data-[size=sm]:h-3.5 data-[size=sm]:w-6 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-checked:bg-primary data-unchecked:bg-input dark:data-unchecked:bg-input/80 data-disabled:cursor-not-allowed data-disabled:opacity-50"

export const switchThumbClass =
  "t-switch-thumb pointer-events-none block rounded-full bg-background ring-0 transition-transform group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3 dark:data-checked:bg-primary-foreground dark:data-unchecked:bg-foreground"

/** The track, from the kit's parts. Use it inside `SwitchPrimitive`'s `view` for custom layouts. */
export const SwitchRoot = <Msg>(
  h: Html.H<Msg>,
  parts: SwitchParts<Msg>,
  options: { readonly size?: SwitchSize | undefined; readonly class?: string | undefined } = {}
): SwitchButton<Msg> =>
  parts
    .root(h.button.class(cn(switchClass, options.class)))
    .attrs({ "data-slot": "switch", "data-size": options.size ?? "default" })

/** The knob that slides across the track. */
export const SwitchThumb = <Msg>(
  h: Html.H<Msg>,
  parts: SwitchParts<Msg>,
  options: { readonly class?: string | undefined } = {}
) => parts.thumb(h.span.class(cn(switchThumbClass, options.class))).attrs({ "data-slot": "switch-thumb", "data-state": parts.checked ? "checked" : "unchecked" })

/**
 * A switch, styled as shadcn/ui's. It returns the `<button>`, so chain an `id`
 * for a `Label` to point at, or an `aria-label`.
 *
 * ```ts
 * Switch(h, {
 *   props: { checked: model.airplaneMode },
 *   onToggle: ({ checked }) => Message.ToggledAirplaneMode({ checked })
 * }).attr("id", "airplane-mode")
 * ```
 */
export const Switch = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly props: SwitchProps
    /** The message a click sends, from the value the user asked for. */
    readonly onToggle?: ((event: { readonly checked: boolean }) => NoInfer<Msg> | undefined) | undefined
    readonly size?: SwitchSize | undefined
    readonly class?: string | undefined
  }
): SwitchButton<Msg> =>
  SwitchPrimitive(h, {
    props: options.props,
    onToggle: options.onToggle,
    view: (parts) =>
      SwitchRoot(h, parts, { size: options.size, class: options.class }).children(SwitchThumb(h, parts))
  })
