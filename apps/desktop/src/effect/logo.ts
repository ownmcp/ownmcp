import { localClients } from "@ownmcp.dev/actions/clients";
import type { Html } from "effect/ui/html";
import type { Named } from "./assistant-programs.ts";
import { cn } from "./ui/utils.ts";

export const Logo = <Msg>(h: Html.H<Msg>, svg: string, options: { readonly class: string }) =>
  h.span
    .attrs({ "data-slot": "integration-logo", "aria-hidden": "true" })
    .class(cn("bg-foreground [mask-image:var(--logo)] [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]", options.class))
    .style({ "--logo": `url("data:image/svg+xml,${encodeURIComponent(svg)}")` });

const packaged = "../../../../packages/actions/";

const logos = import.meta.glob<string>("../../../../packages/actions/logos/*.svg", { query: "?raw", import: "default", eager: true });

const fileOf = ({ id }: Named) => localClients.find((client) => client.id === id)?.logo ?? "logos/assistant.svg";

export const ProgramLogo = <Msg>(h: Html.H<Msg>, profile: Named, options: { readonly tile?: string; readonly logo?: string } = {}) =>
  h.span.class(cn("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg", options.tile)).children(Logo(h, logos[`${packaged}${fileOf(profile)}`] ?? "", { class: cn("size-5", options.logo) }));
