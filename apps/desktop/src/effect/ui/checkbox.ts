import type { Html } from "effect/ui/html"
import { Checkbox as CheckboxPrimitive, type CheckboxProps } from "effect/ui/kit"
import { Icon } from "./icon.ts"
import { CheckIcon, MinusIcon } from "./icons.ts"
import { cn } from "./utils.ts"

export const checkboxClass =
  "t-check peer relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input shadow-xs outline-hidden [--check-len:23] group-has-disabled/field:opacity-50 after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 aria-invalid:aria-checked:border-primary dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground dark:data-checked:bg-primary"

export const checkboxIndicatorClass = "grid place-content-center text-current transition-none [&>svg]:size-3.5"

export type CheckboxState = "checked" | "indeterminate" | "unchecked"

const stateOf = (parts: { readonly checked: boolean; readonly indeterminate: boolean }): CheckboxState =>
  parts.indeterminate ? "indeterminate" : parts.checked ? "checked" : "unchecked"

/**
 * A checkbox, styled as shadcn/ui's. `indeterminate` draws the dash and reports `aria-checked="mixed"`.
 * The tick stays mounted and draws itself through `.t-check[data-state='checked']` in tokens.css.
 *
 * ```ts
 * Checkbox(h, {
 *   key: "send-messages",
 *   props: { checked: model.on, id: "send-messages" },
 *   label: "Send messages",
 *   onToggle: ({ checked }) => Message.Toggled({ checked })
 * })
 * ```
 */
export const Checkbox = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly key: string
    readonly props: CheckboxProps
    readonly onToggle?: ((event: { readonly checked: boolean }) => NoInfer<Msg> | undefined) | undefined
    readonly label?: string | undefined
    readonly describedBy?: string | undefined
    readonly class?: string | undefined
  }
) =>
  CheckboxPrimitive(h, {
    key: options.key,
    props: options.props,
    onEmit: { Toggled: (event) => options.onToggle?.(event) },
    view: (checkbox) =>
      checkbox
        .root(h.button.class(cn(checkboxClass, options.class)))
        .attrs({ "data-slot": "checkbox", "data-state": stateOf(checkbox), "aria-label": options.label, "aria-describedby": options.describedBy })
        .children(
          checkbox
            .indicator(h.span.class(checkboxIndicatorClass))
            .attr("data-slot", "checkbox-indicator")
            .children(
              Icon(h, CheckIcon, { class: "t-check-tick col-start-1 row-start-1" }),
              checkbox.indeterminate ? Icon(h, MinusIcon, { class: "col-start-1 row-start-1" }) : null
            )
        )
  })
