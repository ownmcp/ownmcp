import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Command, Component, Head, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlHead } from "effect/ui/html";
import { type Delivery, followLinks, pace } from "$lib/links.ts";
import { mac } from "$lib/platform.ts";
import { linksApplied, listenForLinks, shown } from "$lib/shell.ts";
import { appById, installedApps } from "./apps.ts";
import { renderCommits } from "./commits.ts";
import { ActivityIcon, PlugIcon } from "./icons.ts";
import { AppSurface, Launcher } from "./pages/Apps.ts";
import { Assistant } from "./pages/Assistant.ts";
import { Assistants } from "./pages/Assistants.ts";
import { Inbox } from "./pages/Inbox.ts";
import { Settings } from "./pages/Settings.ts";
import { Tool } from "./pages/Tool.ts";
import { AppRoute, inputsOf, linkPath, noInstalledTools } from "./routes.ts";
import { save, SavedView } from "./saved.ts";
import { Icon } from "./ui/icon.ts";
import { InboxIcon, LayoutGridIcon, SettingsIcon } from "./ui/icons.ts";
import { cn } from "./ui/utils.ts";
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
  ChangedRoute: { route: AppRoute, location: Schema.String },
  ChangedSidebar: { open: Schema.Boolean },
  FollowedLink: { location: Schema.String, replace: Schema.Boolean },
  NamedAssistant: { label: Schema.NullOr(Schema.String) },
  ChoseOpenLink: {},
  Focused: {},
});

const Heading = Html.ref("App.heading", "h1");

class SaveView extends Command.Service<SaveView>()("ownmcp/SaveView", {
  args: { location: Schema.String, sidebar: Schema.Boolean, apps: SavedView.fields.apps },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer((view) => Effect.sync(() => (save(view), true)));
}

class Navigate extends Command.Service<Navigate>()("ownmcp/Navigate", {
  args: { href: Schema.String, replace: Schema.Boolean },
  success: Router.Outcome,
}) {
  static readonly layer = this.toLayer(Effect.map(Router.Router, (router) => ({ href, replace }: { readonly href: string; readonly replace: boolean }) => router.navigate(href, { replace })));
}

const page = () => document.querySelector<HTMLElement>("[data-location]")?.dataset;

const rendered = () => page()?.["location"] ?? "";

const report = () => shown(rendered());

const links = Stream.callback<typeof AppMessage.Type>((queue) => {
  const commits = renderCommits(
    () => ({
      location: rendered(),
      visit: Number(page()?.["visit"] ?? -1),
      arrivals: Number(page()?.["arrivals"] ?? -1),
      heading: document.querySelector("h1")?.textContent ?? "",
      settled: document.querySelector("h1")?.getAttribute("aria-busy") !== "true",
    }),
    (next) => setTimeout(next, 10),
  );
  return Effect.promise(() =>
    followLinks((deliver: (delivery: Delivery) => void) => listenForLinks(deliver), {
      path: (url) => linkPath(url, noInstalledTools),
      go: (path, replace) =>
        Option.map(AppRoute.resolve(path), (found) => {
          const route = found.redirected ? AppRoute.Inbox() : found.route;
          const query = path.indexOf("?");
          const location = AppRoute.print(route) + (route._tag === "Tool" && query >= 0 ? path.slice(query) : "");
          commits.go(location, route._tag === "Assistant" ? undefined : titleOf(route, location, null));
          Queue.offerUnsafe(queue, AppMessage.FollowedLink({ location, replace }));
        }),
      committed: commits.committed,
      applied: linksApplied,
      report,
      pause: (resume) => setTimeout(resume, pace),
    }),
  );
});

const sections = [
  { tag: "Inbox", label: "Inbox", icon: InboxIcon, href: AppRoute.Inbox.href() },
  { tag: "Assistants", label: "Assistants", icon: PlugIcon, href: AppRoute.Assistants.href() },
  { tag: "Activity", label: "Activity", icon: ActivityIcon, href: AppRoute.Activity.href() },
  { tag: "Apps", label: "Apps", icon: LayoutGridIcon, href: AppRoute.Apps.href() },
  { tag: "Settings", label: "Settings", icon: SettingsIcon, href: AppRoute.Settings.href() },
] as const;

const strays = (route: AppRoute, location: string) => route._tag === "NotFound" || (route._tag === "Tool" && inputsOf(location) === undefined);

const home = Router.replace(AppRoute, AppRoute.Inbox()).pipe(Command.asNoop);

const titleOf = (route: AppRoute, location: string, assistant: string | null): string =>
  AppRoute.match(route, {
    Inbox: () => "Inbox",
    Message: () => "Inbox",
    Activity: () => "Activity",
    Assistants: () => "Assistants",
    Assistant: () => assistant ?? "Assistant",
    Integration: ({ params }) => params.id,
    Tool: ({ params }) => (inputsOf(location) === undefined ? "Inbox" : params.name),
    Settings: () => "Settings",
    Apps: () => "Apps",
    OpenApp: ({ params }) => appById(params.id)?.name ?? "App not found",
    NotFound: () => "Inbox",
  });

const sectionOf = (route: AppRoute) => (route._tag === "Message" ? "Inbox" : route._tag === "Assistant" ? "Assistants" : route._tag === "OpenApp" ? "Apps" : route._tag);


const sidebarOpen = (model: { readonly route: AppRoute; readonly sidebar: boolean; readonly apps: Readonly<Record<string, boolean>> }) => {
  if (model.route._tag !== "OpenApp") return model.sidebar;
  const app = appById(model.route.params.id);
  return model.apps[model.route.params.id] ?? (app?.display !== "full");
};

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute, location: Schema.String, sidebar: Schema.Boolean, apps: SavedView.fields.apps }),
  model: Schema.Struct({ route: AppRoute, location: Schema.String, assistant: Schema.NullOr(Schema.String), naming: Schema.Boolean, arrivals: Schema.Number, sidebar: Schema.Boolean, apps: SavedView.fields.apps, visit: Schema.Number }),
  message: AppMessage,
}).make({
  init: ($) => {
    const model = { route: $.props.route, location: $.props.location, assistant: null, naming: $.props.route._tag === "Assistant", arrivals: 0, sidebar: $.props.sidebar, apps: $.props.apps, visit: 0 };
    return strays(model.route, model.location) ? $.set(model).run(home) : model;
  },
  update: ($, message) => {
    const persist = (next: typeof $.model) => SaveView.make({ location: AppRoute.print(next.route), sidebar: next.sidebar, apps: next.apps }).pipe(Command.asNoop);
    return AppMessage.match(message, {
      ChangedRoute: ({ route, location }) => {
        const next = { ...$.model, route, location };
        return $.evolve({ route, location, assistant: null, naming: route._tag === "Assistant", arrivals: $.model.arrivals + 1, visit: $.model.visit + 1 }).run(strays(route, location) ? home : persist(next));
      },
      ChangedSidebar: ({ open }) => {
        const next =
          $.model.route._tag === "OpenApp" ? { ...$.model, apps: { ...$.model.apps, [$.model.route.params.id]: open } } : { ...$.model, sidebar: open };
        return $.evolve({ sidebar: next.sidebar, apps: next.apps }).run(persist(next));
      },
      FollowedLink: ({ location, replace }) =>
        $.evolve({ visit: $.model.visit + 1 }).run(
          location === $.model.location ? HtmlCommand.focus(Heading, () => AppMessage.Focused()) : Navigate.make({ href: location, replace }).pipe(Command.asNoop),
        ),
      NamedAssistant: ({ label }) => $.evolve({ assistant: label, naming: false }),
      ChoseOpenLink: () => $.evolve({}).run(HtmlCommand.focus(Heading, () => AppMessage.Focused())),
      Focused: () => $.model,
    });
  },
  subscriptions: ({ model }) => [Router.subscription(AppRoute, model.route, (route, location) => AppMessage.ChangedRoute({ route, location: location.url })), Subscription.make("links", links)],
  head: ({ model }) => [Head.titleTemplate((title) => `${title} - OwnMCP`), Head.title(titleOf(model.route, model.location, model.assistant)), HtmlHead.lang("en")],
  view: (h, model) => {
    const section = sectionOf(model.route);
    const { location } = model;
    const title = titleOf(model.route, location, model.assistant);
    return SidebarProvider(h, {
      props: { open: sidebarOpen(model), closeOn: model.visit },
      onEmit: { Changed: ({ open }) => AppMessage.ChangedSidebar({ open }), ChoseOpenLink: () => AppMessage.ChoseOpenLink() },
      view: (sidebar) =>
        SidebarWrapper(h, sidebar, { class: "h-svh min-h-0 overflow-hidden" }).children(
          Sidebar(h, sidebar, { variant: "inset", id: "sidebar" }).children(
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
                            SidebarMenuButton(h, {
                              element: (location === entry.href ? sidebar.openLink : sidebar.link)(h.a).attrs({ href: entry.href, "aria-current": section === entry.tag ? "page" : undefined }),
                              isActive: section === entry.tag,
                            }).children(
                              Icon(h, entry.icon),
                              h.span.children(entry.label),
                            ),
                          ),
                      ),
                    ),
                  ),
                ),
              ),
              installedApps.length === 0
                ? []
                : SidebarGroup(h).children(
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
                                  element: (open ? sidebar.openLink : sidebar.link)(h.a).attrs({ href: AppRoute.OpenApp.href({ params: { id: app.id } }), "aria-current": open ? "page" : undefined, "data-app": app.id }),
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
            h.div.class("flex min-h-0 flex-1 flex-col").attr("data-slot", "sidebar-panel").children(
              h.header.class("flex h-12 shrink-0 items-center gap-2 pr-6 pl-[18px]").attrs({ "data-tauri-drag-region": mac ? "" : undefined }).children(
                mac
                  ? h.div
                      .class(cn("shrink-0 self-stretch transition-[width,margin] duration-200 ease-sidebar motion-reduce:transition-none", sidebar.open && !sidebar.isMobile ? "-mr-2 w-0" : "w-[62px]"))
                      .attrs({ "data-slot": "sidebar-window-controls", "data-tauri-drag-region": "", "aria-hidden": "true" })
                  : null,
                SidebarTrigger(h, sidebar).attrs({ "aria-label": "Sidebar", "aria-controls": "sidebar" }),
                Separator(h, { orientation: "vertical", class: "data-[orientation=vertical]:h-4 self-center" }),
                h.h1.ref(Heading).class("min-w-0 truncate pl-2 text-sm font-semibold outline-none").attrs({ tabindex: "-1", autofocus: "", "aria-busy": model.naming ? "true" : undefined, "data-tauri-drag-region": mac ? "" : undefined }).children(title),
              ),
              Separator(h),
              h.div.class("flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-6").attrs({ "data-location": location, "data-visit": String(model.visit), "data-arrivals": String(model.arrivals) }).children(
                AppRoute.match(model.route, {
                  Inbox: () => Inbox(h, { key: "/inbox", props: { selected: null, visit: model.visit } }),
                  Message: ({ params }) => Inbox(h, { key: "/inbox", props: { selected: params.id, visit: model.visit } }),
                  Settings: () => Settings(h, { key: "/settings" }),
                  Apps: () => Launcher(h),
                  OpenApp: ({ params }) => {
                    const app = appById(params.id);
                    return app === undefined ? h.p.class("text-muted-foreground text-sm").children("This app is not installed.") : AppSurface(h, app);
                  },
                  Activity: () => h.p.class("text-muted-foreground text-sm").children("No activity yet."),
                  Assistants: () => Assistants(h, { key: "/assistants" }),
                  Assistant: ({ params }) => Assistant(h, { key: location, props: { id: params.id }, onEmit: { Named: ({ label }) => AppMessage.NamedAssistant({ label }) } }),
                  Integration: () => h.p.class("text-muted-foreground text-sm").children("Integration"),
                  Tool: ({ params }) => {
                    const inputs = inputsOf(location);
                    return inputs === undefined ? null : Tool(h, { key: location, props: { location, integration: params.integration, inputs } });
                  },
                  NotFound: () => null,
                }),
              ),
            ),
          ),
        ),
    });
  },
}).pipe(Component.provide([SaveView.layer, Navigate.layer]));
