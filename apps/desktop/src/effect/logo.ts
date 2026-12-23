import type { Html } from "effect/ui/html";
import { cn } from "./ui/utils.ts";

export const Logo = <Msg>(h: Html.H<Msg>, svg: string, options: { readonly class: string }) =>
  h.span
    .attrs({ "data-slot": "integration-logo", "aria-hidden": "true" })
    .class(cn("bg-foreground [mask-image:var(--logo)] [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]", options.class))
    .style({ "--logo": `url("data:image/svg+xml,${encodeURIComponent(svg)}")` });
