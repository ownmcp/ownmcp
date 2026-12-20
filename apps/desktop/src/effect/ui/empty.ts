import type { Html } from "effect/ui/html"
import { cn } from "./utils.ts"

type ClassOption = { readonly class?: string | undefined }

/** An empty state: `Empty(h).children(EmptyHeader(h).children(EmptyMedia(h, { variant: "icon" }).children(icon), EmptyTitle(h).children("Nothing yet")))`. */
export const Empty = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div
    .class(cn("flex w-full min-w-0 flex-1 flex-col items-center justify-center gap-4 rounded-lg border-dashed p-12 text-center text-balance", options.class))
    .attr("data-slot", "empty")

/** The media, title and description of an empty state. */
export const EmptyHeader = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("flex max-w-sm flex-col items-center gap-2", options.class)).attr("data-slot", "empty-header")

const mediaVariants = {
  default: "bg-transparent",
  icon: "bg-muted text-foreground flex size-10 shrink-0 items-center justify-center rounded-lg [&_svg:not([class*='size-'])]:size-6"
} as const

/** The picture of an empty state; `icon` draws it on a muted tile. */
export const EmptyMedia = <Msg>(h: Html.H<Msg>, options: ClassOption & { readonly variant?: keyof typeof mediaVariants | undefined } = {}) =>
  h.div
    .class(cn("mb-2 flex shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg]:shrink-0", mediaVariants[options.variant ?? "default"], options.class))
    .attrs({ "data-slot": "empty-icon", "data-variant": options.variant ?? "default" })

export const EmptyTitle = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("text-lg font-medium tracking-tight", options.class)).attr("data-slot", "empty-title")

export const EmptyDescription = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div
    .class(cn("text-sm/relaxed text-muted-foreground [&>a]:underline [&>a]:underline-offset-4 [&>a]:hover:text-primary", options.class))
    .attr("data-slot", "empty-description")
