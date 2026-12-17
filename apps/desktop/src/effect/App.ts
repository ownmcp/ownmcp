import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Command, Component, Head, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlHead } from "effect/ui/html";
import { type Delivery, followLinks, pace } from "$lib/links.ts";
import { mac } from "$lib/platform.ts";
import { deviceName, linksApplied, listenForLinks, shown } from "$lib/shell.ts";
import { appById, installedApps } from "./apps.ts";
import { signedOutCounts } from "./attention.ts";
import { renderCommits } from "./commits.ts";
import { HistoryIcon, LaptopIcon, PlugIcon } from "./icons.ts";
import { AppSurface, Launcher } from "./pages/Apps.ts";
import { Assistant } from "./pages/Assistant.ts";
import { Assistants } from "./pages/Assistants.ts";
import { Inbox } from "./pages/Inbox.ts";
import { Settings } from "./pages/Settings.ts";
import { Tool } from "./pages/Tool.ts";
import { AppRoute, inputsOf, linkPath, noInstalledTools } from "./routes.ts";
import { save, SavedView } from "./saved.ts";
import { Icon, type IconData } from "./ui/icon.ts";
import { InboxIcon, LayoutGridIcon, SettingsIcon } from "./ui/icons.ts";
import { cn } from "./ui/utils.ts";
import { Separator } from "./ui/separator.ts";
import {
  Sidebar,
  SidebarContent,
  SidebarEdge,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  SidebarWrapper,
  type SidebarParts,
} from "./ui/sidebar.ts";

const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute, location: Schema.String },
  ChangedSidebar: { open: Schema.Boolean },
  FollowedLink: { location: Schema.String, replace: Schema.Boolean },
  NamedAssistant: { label: Schema.NullOr(Schema.String) },
  ChoseOpenLink: {},
  Focused: {},
  MovedEdge: { width: Schema.Number, done: Schema.Boolean },
  CountedSignedOut: { count: Schema.Number },
  NamedDevice: { name: Schema.String },
});

export const sidebarWidth = { initial: 288, min: 208, max: 384 } as const;

const clampWidth = (width: number) => Math.min(sidebarWidth.max, Math.max(sidebarWidth.min, Math.round(width)));

const motion = { open: 380, close: 320 } as const;

const shellMotion = "duration-(--sidebar-duration) ease-shell";

const Heading = Html.ref("App.heading", "h1");

class SaveView extends Command.Service<SaveView>()("ownmcp/SaveView", {
  args: { location: Schema.String, sidebar: Schema.Boolean, apps: SavedView.fields.apps, width: Schema.Number },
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

type Entry = { readonly tag: string; readonly label: string; readonly icon: IconData; readonly href: string; readonly app?: string };

const sections: ReadonlyArray<Entry> = [
  { tag: "Assistants", label: "Assistants", icon: PlugIcon, href: AppRoute.Assistants.href() },
  { tag: "Activity", label: "Activity", icon: HistoryIcon, href: AppRoute.Activity.href() },
];

const settings: Entry = { tag: "Settings", label: "Settings", icon: SettingsIcon, href: AppRoute.Settings.href() };

const appEntries = (): ReadonlyArray<Entry> => [
  { tag: "Inbox", label: "Inbox", icon: InboxIcon, href: AppRoute.Inbox.href() },
  ...installedApps.map((app) => ({ tag: `app:${app.id}`, label: app.name, icon: LayoutGridIcon, href: AppRoute.OpenApp.href({ params: { id: app.id } }), app: app.id })),
];

const signedOutName = (count: number) => (count === 0 ? "Sidebar" : `Sidebar, ${count} ${count === 1 ? "account" : "accounts"} signed out`);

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

const sectionOf = (route: AppRoute) => (route._tag === "Message" ? "Inbox" : route._tag === "Assistant" ? "Assistants" : route._tag === "OpenApp" ? `app:${route.params.id}` : route._tag);

const sidebarOpen = (model: { readonly route: AppRoute; readonly sidebar: boolean; readonly apps: Readonly<Record<string, boolean>> }) => {
  if (model.route._tag !== "OpenApp") return model.sidebar;
  const app = appById(model.route.params.id);
  return model.apps[model.route.params.id] ?? (app?.display !== "full");
};

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute, location: Schema.String, sidebar: Schema.Boolean, apps: SavedView.fields.apps, width: Schema.Number }),
  model: Schema.Struct({
    route: AppRoute,
    location: Schema.String,
    assistant: Schema.NullOr(Schema.String),
    naming: Schema.Boolean,
    arrivals: Schema.Number,
    sidebar: Schema.Boolean,
    apps: SavedView.fields.apps,
    visit: Schema.Number,
    width: Schema.Number,
    resizing: Schema.Boolean,
    signedOut: Schema.Number,
    device: Schema.String,
  }),
  message: AppMessage,
}).make({
  init: ($) => {
    const model = {
      route: $.props.route,
      location: $.props.location,
      assistant: null,
      naming: $.props.route._tag === "Assistant",
      arrivals: 0,
      sidebar: $.props.sidebar,
      apps: $.props.apps,
      visit: 0,
      width: clampWidth($.props.width),
      resizing: false,
      signedOut: 0,
      device: "",
    };
    return strays(model.route, model.location) ? $.set(model).run(home) : model;
  },
  update: ($, message) => {
    const persist = (next: typeof $.model) => SaveView.make({ location: AppRoute.print(next.route), sidebar: next.sidebar, apps: next.apps, width: next.width }).pipe(Command.asNoop);
    return AppMessage.match(message, {
      ChangedRoute: ({ route, location }) => {
        const next = { ...$.model, route, location };
        return $.evolve({ route, location, assistant: null, naming: route._tag === "Assistant", arrivals: $.model.arrivals + 1, visit: $.model.visit + 1 }).run(strays(route, location) ? home : persist(next));
      },
      ChangedSidebar: ({ open }) => {
        const next =
          $.model.route._tag === "OpenApp" ? { ...$.model, apps: { ...$.model.apps, [$.model.route.params.id]: open } } : { ...$.model, sidebar: open };
        return $.evolve({ sidebar: next.sidebar, apps: next.apps, resizing: false }).run(persist(next));
      },
      FollowedLink: ({ location, replace }) =>
        $.evolve({ visit: $.model.visit + 1 }).run(
          location === $.model.location ? HtmlCommand.focus(Heading, () => AppMessage.Focused()) : Navigate.make({ href: location, replace }).pipe(Command.asNoop),
        ),
      NamedAssistant: ({ label }) => $.evolve({ assistant: label, naming: false }),
      ChoseOpenLink: () => $.evolve({}).run(HtmlCommand.focus(Heading, () => AppMessage.Focused())),
      Focused: () => $.model,
      MovedEdge: ({ width, done }) => {
        const next = { ...$.model, width: clampWidth(width), resizing: !done };
        return done ? $.evolve({ width: next.width, resizing: false }).run(persist(next)) : $.evolve({ width: next.width, resizing: true });
      },
      CountedSignedOut: ({ count }) => $.evolve({ signedOut: count }),
      NamedDevice: ({ name }) => $.evolve({ device: name }),
    });
  },
  subscriptions: ({ model }) => [Router.subscription(AppRoute, model.route, (route, location) => AppMessage.ChangedRoute({ route, location: location.url })), Subscription.make("links", links),
    Subscription.make("signedOut", Stream.map(signedOutCounts, (count) => AppMessage.CountedSignedOut({ count }))),
    Subscription.make("device", Stream.fromEffect(Effect.map(Effect.promise(() => deviceName().catch(() => "")), (name) => AppMessage.NamedDevice({ name })))),
  ],
  head: ({ model }) => [Head.titleTemplate((title) => `${title} - OwnMCP`), Head.title(titleOf(model.route, model.location, model.assistant)), HtmlHead.lang("en")],
  view: (h, model) => {
    const section = sectionOf(model.route);
    const { location } = model;
    const title = titleOf(model.route, location, model.assistant);
    const entry = (item: Entry, link: SidebarParts["link"], openLink: SidebarParts["openLink"]) =>
      SidebarMenuItem(h)
        .key(item.tag)
        .children(
          SidebarMenuButton(h, {
            element: (location === item.href ? openLink : link)(h.a).attrs({ href: item.href, "aria-current": section === item.tag ? "page" : undefined, "data-app": item.app }),
            isActive: section === item.tag,
          }).children(
            item.app === undefined && item.tag !== "Inbox"
              ? Icon(h, item.icon)
              : h.span.class("flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-primary text-primary-foreground [&_svg]:size-2.5!").attrs({ "data-slot": "app-icon" }).children(Icon(h, item.icon)),
            h.span.children(item.label),
          ),
        );
    return SidebarProvider(h, {
      props: { open: sidebarOpen(model), closeOn: model.visit },
      onEmit: { Changed: ({ open }) => AppMessage.ChangedSidebar({ open }), ChoseOpenLink: () => AppMessage.ChoseOpenLink() },
      view: (sidebar) => {
        const shown = sidebar.isMobile ? sidebar.openMobile : sidebar.open;
        const docked = sidebar.open && !sidebar.isMobile;
        return SidebarWrapper(h, sidebar, {
          class: "relative h-svh min-h-0 overflow-hidden motion-reduce:[--sidebar-duration:0ms]!",
          style: { "--sidebar-width": `${model.width}px`, "--sidebar-duration": `${model.resizing ? 0 : shown ? motion.open : motion.close}ms` },
        }).children(
          Sidebar(h, sidebar, {
            variant: "inset",
            collapsible: "fade",
            id: "sidebar",
            motion: shellMotion,
            class: "p-0",
            sheet: cn("top-2 bottom-2 left-2 overflow-hidden rounded-[14px] border-0 shadow-[0_16px_32px_0_#00000038] outline outline-sidebar-border -outline-offset-1", shellMotion),
            backdrop: "bg-[rgb(0_0_0/0.2)] supports-backdrop-filter:backdrop-blur-none",
          }).children(
            mac ? h.div.class(sidebar.isMobile ? "h-10 shrink-0" : "h-12 shrink-0").attrs({ "data-slot": "sidebar-titlebar", "data-tauri-drag-region": "" }) : null,
            SidebarHeader(h).attr("data-slot", "sidebar-place").children(
              h.div.class("flex h-12 items-center gap-2 rounded-md px-2").attrs({ "data-slot": "place" }).children(
                h.span.class("flex size-8 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground").children(Icon(h, LaptopIcon)),
                h.span.class("grid min-w-0 flex-1").children(
                  model.device === "" ? null : h.span.class("truncate text-sm leading-5 font-medium").children(model.device),
                  h.span.class("truncate text-xs leading-4 text-muted-foreground").children("This device"),
                ),
              ),
            ),
            h.nav.class("flex min-h-0 flex-1 flex-col").attrs({ "aria-label": "Sections" }).children(
              SidebarContent(h, { class: "gap-0" }).children(
                SidebarGroup(h).children(SidebarMenu(h, { class: "gap-0.5" }).children(sections.map((item) => entry(item, sidebar.link, sidebar.openLink)))),
                SidebarGroup(h, { class: "gap-0.5" }).children(
                  SidebarGroupLabel(h).children("Apps"),
                  h.nav.attrs({ "aria-label": "Apps" }).children(SidebarMenu(h, { class: "gap-0.5" }).children(appEntries().map((item) => entry(item, sidebar.link, sidebar.openLink)))),
                ),
              ),
              SidebarFooter(h).children(SidebarMenu(h, { class: "gap-0.5" }).children(entry(settings, sidebar.link, sidebar.openLink))),
            ),
          ),
          docked
            ? SidebarEdge(h, {
                class: "start-[calc(var(--sidebar-width)-4px)] end-auto",
                width: model.width,
                min: sidebarWidth.min,
                max: sidebarWidth.max,
                resizing: model.resizing,
                onMove: (move) => AppMessage.MovedEdge(move),
              })
            : null,
          SidebarInset(h, {
            class: cn(
              "z-20 min-h-0 overflow-hidden transition-[margin,border-radius,box-shadow] motion-reduce:transition-none",
              shellMotion,
              "md:peer-data-[variant=inset]:rounded-[14px] md:peer-data-[variant=inset]:shadow-[0_1px_3px_0_rgb(0_0_0/0.1)]",
              "md:peer-data-[variant=inset]:peer-data-[state=collapsed]:m-0 md:peer-data-[variant=inset]:peer-data-[state=collapsed]:rounded-none md:peer-data-[variant=inset]:peer-data-[state=collapsed]:shadow-none",
            ),
          }).attr("inert", sidebar.isMobile && sidebar.openMobile ? "" : undefined).children(
            h.div.class("flex min-h-0 flex-1 flex-col").attr("data-slot", "sidebar-panel").children(
              h.header.class("flex h-12 shrink-0 items-center gap-2 pr-6 pl-[18px]").attrs({ "data-tauri-drag-region": mac ? "" : undefined }).children(
                mac
                  ? h.div
                      .class(cn("shrink-0 self-stretch transition-[width,margin] motion-reduce:transition-none", shellMotion, docked ? "-mr-2 w-0" : "-ml-px w-[67px]"))
                      .attrs({ "data-slot": "sidebar-window-controls", "data-tauri-drag-region": "", "aria-hidden": "true" })
                  : null,
                SidebarTrigger(h, sidebar, {
                  class: "relative size-7 rounded-md",
                  mark:
                    shown || model.signedOut === 0
                      ? null
                      : h.span
                          .class("pointer-events-none absolute top-px left-[17px] size-2 rounded-full bg-destructive ring-2 ring-background animate-in fade-in-0 delay-(--sidebar-duration) fill-mode-[backwards] motion-reduce:animate-none")
                          .attrs({ "data-slot": "sidebar-attention", "aria-hidden": "true" }),
                }).attrs({ "aria-label": signedOutName(shown ? 0 : model.signedOut), "aria-controls": "sidebar" }),
                Separator(h, { orientation: "vertical", class: "data-[orientation=vertical]:h-4 self-center" }),
                h.h1.ref(Heading).class("min-w-0 flex-1 truncate pl-2 text-sm font-normal outline-none").attrs({ tabindex: "-1", autofocus: "", "aria-busy": model.naming ? "true" : undefined, "data-tauri-drag-region": mac ? "" : undefined }).children(title),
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
        );
      },
    });
  },
}).pipe(Component.provide([SaveView.layer, Navigate.layer]));
