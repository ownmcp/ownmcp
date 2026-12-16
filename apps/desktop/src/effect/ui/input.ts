import { Input as InputPrimitive, type InputElement, type InputProps } from "effect/ui/kit"
import { cn } from "./utils.ts"

export const inputClass =
  "h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-2.5 py-1 text-base shadow-xs outline-hidden transition-field-colors file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40"

/**
 * A text input, styled as shadcn/ui's, whose value lives in your Model.
 *
 * `Input(h, { props: { value: model.email }, onUpdate: ({ value }) => Message.UpdatedEmail({ value }) }).attrs({ type: "email", id: "email" })`
 */
export const Input = <Msg, R = never>(
  h: { readonly input: InputElement<Msg> },
  options: {
    readonly class?: string | undefined
    readonly adornment?: "none" | "leading-icon" | undefined
    readonly element?: InputElement<Msg, R> | undefined
    readonly props: InputProps
    readonly onUpdate?: ((event: { readonly value: string }) => NoInfer<Msg> | undefined) | undefined
  }
): InputElement<Msg, R> =>
  InputPrimitive(h, { element: options.element, props: options.props, onUpdate: options.onUpdate })
    .class(cn(inputClass, options.adornment === "leading-icon" && "pl-10", options.class))
    .attr("data-slot", "input")
