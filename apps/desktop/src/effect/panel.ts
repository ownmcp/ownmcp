import type { Html } from "effect/ui/html";

export const panel = <Msg>(h: Html.H<Msg>) => h.div.class("bg-background divide-y overflow-hidden rounded-[10px] border");

export const row = <Msg>(h: Html.H<Msg>) => h.div.class("flex min-h-14 items-center gap-3 px-4 py-2");

export const texts = <Msg>(h: Html.H<Msg>) => h.div.class("flex min-w-0 grow flex-col");

export const status = <Msg>(h: Html.H<Msg>) => h.p.attr("role", "status").class("text-muted-foreground text-xs leading-4 text-pretty");
