import type { Html } from "effect/ui/html"
import { cn } from "./utils.ts"

export const Image = <Msg>(
  h: Html.H<Msg>,
  options: { readonly src: string; readonly alt: string; readonly class?: string | undefined }
) => h.img.class(cn(options.class)).attrs({ src: options.src, alt: options.alt })
