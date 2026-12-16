import type { Html } from "effect/ui/html"
import { cn } from "./utils.ts"

/** A label: `Label(h).attr("for", "email").children("Email")`. */
export const Label = <Msg>(h: Html.H<Msg>, options: { readonly class?: string | undefined } = {}) =>
  h.label
    .class(
      cn(
        "flex items-center gap-2 text-sm leading-none font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
        options.class
      )
    )
    .attr("data-slot", "label")
