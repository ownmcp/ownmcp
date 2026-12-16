import type { Html } from "effect/ui/html"
import { cn } from "./utils.ts"

/** A static placeholder while content loads: `Skeleton(h, { class: "h-4 w-[250px]" })`. */
export const Skeleton = <Msg>(h: Html.H<Msg>, options: { readonly class?: string | undefined } = {}) =>
  h.div.class(cn("rounded-md bg-muted", options.class)).attr("data-slot", "skeleton")
