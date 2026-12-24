import { localClients } from "@ownmcp/actions/clients";
import type { ClientProfile } from "@ownmcp/actions/registry";
import { defaultProfile } from "@ownmcp/contracts/profile";
import type { Html } from "effect/ui/html";
import { cn } from "./ui/utils.ts";

export const Logo = <Msg>(h: Html.H<Msg>, svg: string, options: { readonly class: string }) =>
  h.span
    .attrs({ "data-slot": "integration-logo", "aria-hidden": "true" })
    .class(cn("bg-foreground [mask-image:var(--logo)] [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]", options.class))
    .style({ "--logo": `url("data:image/svg+xml,${encodeURIComponent(svg)}")` });

const packaged = "../../../../packages/actions/";

const logos = import.meta.glob<string>("../../../../packages/actions/logos/*.svg", { query: "?raw", import: "default", eager: true });

type Named = Pick<ClientProfile, "id" | "label">;

const programOf = ({ id }: Named) => localClients.find((client) => client.id === id);

export const nameOf = (profile: Named) => programOf(profile)?.name ?? profile.label ?? (profile.id === defaultProfile ? "Assistant without a name" : profile.id);

export const ProgramLogo = <Msg>(h: Html.H<Msg>, profile: Named) =>
  h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(Logo(h, logos[`${packaged}${programOf(profile)?.logo ?? "logos/assistant.svg"}`] ?? "", { class: "size-5" }));
