import type { Html } from "effect/ui/html";
import { type InstalledApp, installedApps } from "../apps.ts";
import { AppRoute } from "../routes.ts";
import { Icon } from "../ui/icon.ts";
import { LayoutGridIcon } from "../ui/icons.ts";

export const Launcher = <Msg>(h: Html.H<Msg>) =>
  installedApps.length === 0
    ? h.p.attrs({ "data-test": "launcher-empty" }).class("text-muted-foreground text-sm").children("No apps installed yet.")
    : h.ul.class("grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3").attrs({ "aria-label": "Installed apps", "data-test": "launcher" }).children(
        installedApps.map((app) =>
          h.li.key(app.id).children(
            h.a
              .class("bg-background hover:bg-muted/60 focus-visible:ring-ring/50 flex h-full flex-col gap-1 rounded-[10px] border p-4 outline-none focus-visible:ring-[3px]")
              .attrs({ href: AppRoute.OpenApp.href({ params: { id: app.id } }), "data-app": app.id })
              .children(
                h.span.class("flex items-center gap-2 text-sm leading-5 font-medium").children(Icon(h, LayoutGridIcon, { class: "size-4" }), app.name),
                h.span.class("text-muted-foreground text-xs leading-4").children(app.summary),
              ),
          ),
        ),
      );

export const AppSurface = <Msg>(h: Html.H<Msg>, app: InstalledApp) =>
  h.section
    .class("bg-background flex min-h-0 flex-1 flex-col gap-2 rounded-[10px] border p-4")
    .attrs({ role: "region", "aria-label": app.name, "data-test": "app-surface", "data-app": app.id })
    .children(h.p.class("text-sm leading-5").children(app.summary), h.p.class("text-muted-foreground text-xs leading-4").children(`${app.name} runs in this window.`));
