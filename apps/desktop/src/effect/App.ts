import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Command, Component, Head, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlHead } from "effect/ui/html";
import { type Delivery, followLinks, pace } from "$lib/links.ts";
import { mac } from "$lib/platform.ts";
import { linksApplied, listenForLinks, shown } from "$lib/shell.ts";
import { appById, installedApps } from "./apps.ts";
import { AppSurface, Launcher } from "./pages/Apps.ts";
import { Inbox } from "./pages/Inbox.ts";
import { Settings } from "./pages/Settings.ts";
import { AppRoute, linkTarget } from "./routes.ts";
import { save, SavedView } from "./saved.ts";
import { Icon } from "./ui/icon.ts";
import { InboxIcon, LayoutGridIcon, SettingsIcon } from "./ui/icons.ts";
import { Separator } from "./ui/separator.ts";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  SidebarWrapper,
} from "./ui/sidebar.ts";

const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ChangedSidebar: { open: Schema.Boolean },
  FollowedLink: { route: AppRoute, replace: Schema.Boolean },
  Focused: {},
});

const Heading = Html.ref("App.heading", "h1");

class SaveView extends Command.Service<SaveView>()("ownmcp/SaveView", {
  args: { location: Schema.String, sidebar: Schema.Boolean, apps: SavedView.fields.apps },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer((view) => Effect.sync(() => (save(view), true)));
}

const page = () => document.querySelector<HTMLElement>("[data-location]")?.dataset;

const rendered = () => page()?.["location"] ?? "";

const renderedVisit = () => Number(page()?.["visit"] ?? -1);

const report = () => shown(rendered());

const settledAt = (path: string, after: number, waited = 0): Promise<void> =>
  (rendered() === path && renderedVisit() > after) || waited >= 2_000
    ? Promise.resolve()
    : new Promise((resolve) => setTimeout(() => resolve(settledAt(path, after, waited + 10)), 10));

const links = Stream.callback<typeof AppMessage.Type>((queue) => {
  let target = "";
  let from = -1;
  return Effect.promise(() =>
    followLinks((deliver: (delivery: Delivery) => void) => listenForLinks(deliver), {
      path: (url) => Option.getOrUndefined(Option.map(Option.fromUndefinedOr(linkTarget(url)), AppRoute.print)),
      go: (path, replace) => {
        target = path;
        from = renderedVisit();
        Option.map(AppRoute.parse(path), (route) => Queue.offerUnsafe(queue, AppMessage.FollowedLink({ route, replace })));
      },
      committed: () => settledAt(target, from),
      applied: linksApplied,
      report,
      pause: (resume) => setTimeout(resume, pace),
    }),
  );
});

const sections = [
  { tag: "Inbox", label: "Inbox", icon: InboxIcon, href: AppRoute.Inbox.href() },
  { tag: "Apps", label: "Apps", icon: LayoutGridIcon, href: AppRoute.Apps.href() },
  { tag: "Settings", label: "Settings", icon: SettingsIcon, href: AppRoute.Settings.href() },
] as const;

const titleOf = (route: AppRoute): string =>
  AppRoute.match(route, {
    Index: () => "Inbox",
    Inbox: () => "Inbox",
    Message: () => "Inbox",
    Settings: () => "Settings",
    Apps: () => "Apps",
    OpenApp: ({ params }) => appById(params.id)?.name ?? "App not found",
    NotFound: () => "Page not found",
  });

const sectionOf = (route: AppRoute) => (route._tag === "Message" || route._tag === "Index" ? "Inbox" : route._tag === "OpenApp" ? "Apps" : route._tag);

const sidebarOpen = (model: { readonly route: AppRoute; readonly sidebar: boolean; readonly apps: Readonly<Record<string, boolean>> }) => {
  if (model.route._tag !== "OpenApp") return model.sidebar;
  const app = appById(model.route.params.id);
  return model.apps[model.route.params.id] ?? (app?.display !== "full");
};

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute, sidebar: Schema.Boolean, apps: SavedView.fields.apps }),
  model: Schema.Struct({ route: AppRoute, sidebar: Schema.Boolean, apps: SavedView.fields.apps, visit: Schema.Number }),
  message: AppMessage,
}).make({
  init: ($) => ({ route: $.props.route, sidebar: $.props.sidebar, apps: $.props.apps, visit: 0 }),
  update: ($, message) => {
    const persist = (next: typeof $.model) => SaveView.make({ location: AppRoute.print(next.route), sidebar: next.sidebar, apps: next.apps }).pipe(Command.asNoop);
    return AppMessage.match(message, {
      ChangedRoute: ({ route }) => {
        const next = { ...$.model, route };
        return $.evolve({ route, visit: $.model.visit + 1 }).run(persist(next));
      },
      ChangedSidebar: ({ open }) => {
        const next =
          $.model.route._tag === "OpenApp" ? { ...$.model, apps: { ...$.model.apps, [$.model.route.params.id]: open } } : { ...$.model, sidebar: open };
        return $.evolve({ sidebar: next.sidebar, apps: next.apps }).run(persist(next));
      },
      FollowedLink: ({ route, replace }) =>
        $.evolve({ visit: $.model.visit + 1 }).run(
          AppRoute.print(route) === AppRoute.print($.model.route)
            ? HtmlCommand.focus(Heading, () => AppMessage.Focused())
            : (replace ? Router.replace(AppRoute, route) : Router.push(AppRoute, route)).pipe(Command.asNoop),
        ),
      Focused: () => $.model,
    });
  },
  subscriptions: ({ model }) => [Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })), Subscription.make("links", links)],
  head: ({ model }) => [Head.titleTemplate((title) => `${title} - OwnMCP`), Head.title(titleOf(model.route)), HtmlHead.lang("en")],
  view: (h, model) => {
    const section = sectionOf(model.route);
    const location = AppRoute.print(model.route);
    return SidebarProvider(h, {
      props: { open: sidebarOpen(model), closeOn: model.visit },
      onEmit: { Changed: ({ open }) => AppMessage.ChangedSidebar({ open }) },
      view: (sidebar) =>
        SidebarWrapper(h, sidebar, { class: "h-svh min-h-0 overflow-hidden" }).children(
          Sidebar(h, sidebar, { variant: "inset" }).children(
            mac ? h.div.class("h-10 shrink-0").attrs({ "data-slot": "sidebar-titlebar", "data-tauri-drag-region": "" }) : null,
            SidebarHeader(h).children(h.span.class("px-2 text-sm font-semibold").children("OwnMCP")),
            SidebarContent(h).children(
              SidebarGroup(h).children(
                SidebarGroupLabel(h).children("Desktop app"),
                SidebarGroupContent(h).children(
                  h.nav.attrs({ "aria-label": "Sections" }).children(
                    SidebarMenu(h).children(
                      sections.map((entry) =>
                        SidebarMenuItem(h)
                          .key(entry.tag)
                          .children(
                            SidebarMenuButton(h, { element: sidebar.link(h.a).attrs({ href: entry.href, "aria-current": section === entry.tag ? "page" : undefined }), isActive: section === entry.tag }).children(
                              Icon(h, entry.icon),
                              h.span.children(entry.label),
                            ),
                          ),
                      ),
                    ),
                  ),
                ),
              ),
              SidebarGroup(h).children(
                SidebarGroupLabel(h).children("Apps"),
                SidebarGroupContent(h).children(
                  h.nav.attrs({ "aria-label": "Apps" }).children(
                    SidebarMenu(h).children(
                      installedApps.map((app) => {
                        const open = model.route._tag === "OpenApp" && model.route.params.id === app.id;
                        return SidebarMenuItem(h)
                          .key(app.id)
                          .children(
                            SidebarMenuButton(h, {
                              element: sidebar.link(h.a).attrs({ href: AppRoute.OpenApp.href({ params: { id: app.id } }), "aria-current": open ? "page" : undefined, "data-app": app.id }),
                              isActive: open,
                            }).children(Icon(h, LayoutGridIcon), h.span.children(app.name)),
                          );
                      }),
                    ),
                  ),
                ),
              ),
            ),
          ),
          SidebarInset(h, { class: "min-h-0" }).attr("inert", sidebar.isMobile && sidebar.openMobile ? "" : undefined).children(
            h.header.class(mac && (!sidebar.open || sidebar.isMobile) ? "flex h-12 shrink-0 items-center gap-2 pr-6 pl-[88px]" : "flex h-12 shrink-0 items-center gap-2 pr-6 pl-[18px]").attrs({ "data-tauri-drag-region": mac ? "" : undefined }).children(
              SidebarTrigger(h, sidebar),
              Separator(h, { orientation: "vertical", class: "data-[orientation=vertical]:h-4 self-center" }),
              h.h1.ref(Heading).class("min-w-0 truncate pl-2 text-sm font-semibold outline-none").attrs({ tabindex: "-1", autofocus: "" }).children(titleOf(model.route)),
            ),
            Separator(h),
            h.div.class("flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-6").attrs({ "data-location": location, "data-visit": String(model.visit) }).children(
              AppRoute.match(model.route, {
                Index: () => Inbox(h, { key: "/inbox", props: { selected: null, visit: model.visit } }),
                Inbox: () => Inbox(h, { key: "/inbox", props: { selected: null, visit: model.visit } }),
                Message: ({ params }) => Inbox(h, { key: "/inbox", props: { selected: params.id, visit: model.visit } }),
                Settings: () => Settings(h, { key: "/settings" }),
                Apps: () => Launcher(h),
                OpenApp: ({ params }) => {
                  const app = appById(params.id);
                  return app === undefined ? h.p.class("text-muted-foreground text-sm").children("This app is not installed.") : AppSurface(h, app);
                },
                NotFound: () => h.p.class("text-muted-foreground text-sm").children("This page does not exist."),
              }),
            ),
          ),
        ),
    });
  },
}).pipe(Component.provide(SaveView.layer));
