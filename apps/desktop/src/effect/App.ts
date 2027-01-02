import { ConnectRequest } from "@ownmcp.dev/actions/clients";
import { Effect, Option, Queue, Result, Schema, Stream } from "effect";
import { Command, Component, Head, Mount, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlHead } from "effect/ui/html";
import { closing, minute, waitingText } from "$lib/current.ts";
import { type Delivery, followLinks, pace } from "$lib/links.ts";
import { mac } from "$lib/platform.ts";
import { deviceName, enginePhases, linksApplied, listenForLinks, shown } from "$lib/shell.ts";
import { desktop, registration, stdio } from "./access/contract.ts";
import { desktopCopy } from "./access/copy.ts";
import { accountCopy } from "./account-copy.ts";
import { change, known as knowns, now, readAccounts } from "./accounts.ts";
import { appById, installedApps } from "./apps.ts";
import { ConnectDialog, often } from "./assistant-connect.ts";
import { ConnectAssistant, connectionChanges } from "./assistant-connect-run.ts";
import { DisconnectDialog, disconnectLabel } from "./assistant-disconnect.ts";
import { disconnections, ForgetDisconnection, Running } from "./assistant-disconnect-run.ts";
import { programOf } from "./assistant-programs.ts";
import { listCatalog, listedIn, places } from "./catalog.ts";
import { renderCommits } from "./commits.ts";
import { inNeed, Target, unread } from "./connecting.ts";
import { AccountPageMenu, Entry as AccountEntry, Offer } from "./deletion.ts";
import { deletedLast } from "./deletion-run.ts";
import { AtSignIcon, HistoryIcon, LaptopIcon, PlugIcon } from "./icons.ts";
import { focusUnlessHeld, KeepFocus } from "./keep-focus.ts";
import { Account } from "./pages/Account.ts";
import { Accounts } from "./pages/Accounts.ts";
import { Activity } from "./pages/Activity.ts";
import { AppSurface, Launcher } from "./pages/Apps.ts";
import { Assistant, Leaves } from "./pages/Assistant.ts";
import { AssistantIntegration, Editing, Pressed } from "./pages/AssistantIntegration.ts";
import { Assistants, connectLabel } from "./pages/Assistants.ts";
import { ConnectionDetails } from "./pages/ConnectionDetails.ts";
import { Inbox } from "./pages/Inbox.ts";
import { PrivateNetwork } from "./pages/PrivateNetwork.ts";
import { Recording } from "./pages/Recording.ts";
import { rereadingAside } from "./pages/reads.ts";
import { Settings } from "./pages/Settings.ts";
import { Storage } from "./pages/Storage.ts";
import { Tool } from "./pages/Tool.ts";
import { recordingCopy } from "./recordings.ts";
import { readRegistrations } from "./registration-reads.ts";
import { removeLabel } from "./registration-remove.ts";
import { anyUnseen } from "./registration-seen.ts";
import { newWord } from "./registration-view.ts";
import { menuStep, RemovalStep } from "./removal.ts";
import { AppRoute, hasInbox, home, inputsOf, linkPath, type ListedTools, noListedTools, toolOf } from "./routes.ts";
import { save, SavedView } from "./saved.ts";
import { Scrolled } from "./scrolled.ts";
import { AddButton, AskSignIn, HideSignIn, openers, SignIn } from "./sign-in.ts";
import { detailsCopy, networkCopy } from "./private-network.ts";
import { storageCopy } from "./storage.ts";
import { Button } from "./ui/button.ts";
import { Empty, EmptyHeader, EmptyTitle } from "./ui/empty.ts";
import { Icon, type IconData } from "./ui/icon.ts";
import { ChevronRightIcon, InboxIcon, LayoutGridIcon, PlusIcon, SettingsIcon } from "./ui/icons.ts";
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
  SidebarMenuBadge,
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
  FollowedLink: { location: Schema.String, account: Schema.NullOr(Schema.String), replace: Schema.Boolean },
  NamedAssistant: { label: Schema.NullOr(Schema.String), leaves: Schema.NullOr(Leaves) },
  NamedIntegration: { holder: Schema.NullOr(Schema.String), label: Schema.NullOr(Schema.String) },
  ChangedEditing: { editing: Schema.NullOr(Editing) },
  Pressed: { step: Pressed.fields.step },
  NamedAccount: { label: Schema.NullOr(Schema.String), offers: Schema.Array(Offer), renews: Schema.NullOr(Target) },
  PickedSignIn: { target: Target },
  ChangedMenu: { open: Schema.Boolean },
  PickedOffer: { offer: Offer },
  AskedEntry: { entry: AccountEntry },
  DismissedDialog: {},
  ChoseOpenLink: {},
  Focused: {},
  MovedEdge: { width: Schema.Number, done: Schema.Boolean },
  CountedNeeds: { count: Schema.Number },
  ChangedNew: { any: Schema.Boolean },
  NamedDevice: { name: Schema.String },
  ChangedEngine: { phase: Schema.String },
  ListedAssistants: { any: Schema.Boolean },
  AskedConnect: {},
  AskedElsewhere: {},
  AskedConnectAgain: { client: ConnectRequest.fields.client, profile: Schema.String },
  DismissedConnect: {},
  ClosedDialog: {},
  ChangedConnection: { connecting: Schema.Boolean },
  AskedDisconnect: { client: ConnectRequest.fields.client },
  EndedDisconnect: {},
  DismissedDisconnect: {},
  NamedRecording: { holder: Schema.NullOr(Schema.String), label: Schema.NullOr(Schema.String), ended: Schema.Boolean },
  AskedRemove: {},
  DismissedRemove: {},
  EndedRemove: {},
  DeletedRecording: {},
  SawDeleted: { account: Schema.NullOr(Schema.String) },
  ChangedDisconnections: { disconnections: Schema.Array(Running) },
});

export const sidebarWidth = { initial: 288, min: 208, max: 384 } as const;

const clampWidth = (width: number) => Math.min(sidebarWidth.max, Math.max(sidebarWidth.min, Math.round(width)));

const Heading = Html.ref("App.heading", "h1");

const FocusUnlessHeld = Mount.make("ownmcp/FocusUnlessHeld", {}, (heading: HTMLElement) => Effect.sync(() => (focusUnlessHeld(heading), Component.noop)));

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

class LeaveUnknownAccount extends Command.Service<LeaveUnknownAccount>()("ownmcp/LeaveUnknownAccount", { args: { selector: Schema.String }, success: Schema.Boolean }) {
  static readonly layer = this.toLayer(
    Effect.map(Router.Router, (router) => ({ selector }: { readonly selector: string }) =>
      Effect.gen(function* () {
        yield* Stream.runHead(Stream.filter(enginePhases, (phase) => phase === "running"));
        const read = yield* Effect.result(readAccounts);
        const listed = Result.isSuccess(read) ? read.success.accounts : now().accounts;
        const absent = !(listed ?? []).some((held) => held.selector === selector);
        if (Result.isFailure(read) && absent) yield* change((held) => unread(held, read.failure));
        const unknown = Result.isSuccess(read) && absent;
        const leaves = unknown && isAt(router.location().url, selector);
        if (leaves) yield* router.navigate(AppRoute.Accounts.href(), { replace: true });
        return leaves;
      }),
    ),
  );
}

class LeaveDeletedAccount extends Command.Service<LeaveDeletedAccount>()("ownmcp/LeaveDeletedAccount", { args: { selector: Schema.String }, success: Schema.Boolean }) {
  static readonly layer = this.toLayer(
    Effect.map(Router.Router, (router) => ({ selector }: { readonly selector: string }) =>
      Effect.suspend(() => {
        const leaves = isAt(router.location().url, selector);
        return leaves ? Effect.as(router.navigate(AppRoute.Accounts.href(), { replace: true }), true) : Effect.succeed(false);
      }),
    ),
  );
}

const named = (route: AppRoute) => route._tag === "Account" || route._tag === "Recording" || route._tag === "Assistant" || route._tag === "AssistantIntegration" || route._tag === "Registration" || route._tag === "RegistrationIntegration" || route._tag === "AccessIntegration";

const integrationEvents = {
  Named: ({ holder, label }: Parameters<typeof AppMessage.NamedIntegration>[0]) => AppMessage.NamedIntegration({ holder, label }),
  Edited: ({ editing }: Parameters<typeof AppMessage.ChangedEditing>[0]) => AppMessage.ChangedEditing({ editing }),
};

const assistantEvents = {
  Named: ({ label, leaves }: Parameters<typeof AppMessage.NamedAssistant>[0]) => AppMessage.NamedAssistant({ label, leaves }),
  AskedConnect: ({ client, profile }: Parameters<typeof AppMessage.AskedConnectAgain>[0]) => AppMessage.AskedConnectAgain({ client, profile }),
  DismissedRemove: () => AppMessage.DismissedRemove(),
  Removed: () => AppMessage.EndedRemove(),
};

const page = () => document.querySelector<HTMLElement>("[data-location]")?.dataset;

const pathOf = (location: string) => {
  const at = location.indexOf("?");
  return at < 0 ? location : location.slice(0, at);
};

const isAt = (location: string, selector: string) => pathOf(location) === AppRoute.Account.href({ params: { selector } });

const rendered = () => page()?.["location"] ?? "";

const report = () => shown(rendered());

const unopened = (links: Delivery[1]): Delivery[1] => links.map(([number]) => [number, ""] as const);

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
  let listed: ListedTools = noListedTools;
  let turn = Promise.resolve();
  let passed = 0;
  const running = Effect.timeoutOption(Stream.runHead(Stream.filter(enginePhases, (phase) => phase === "running")), "25 seconds");
  const reread = Effect.andThen(
    running,
    Effect.map(Effect.orElseSucceed(listCatalog, () => []), (tools) => {
      listed = listedIn(tools);
    }),
  );
  const checked = (deliver: (delivery: Delivery) => void) => ([subscription, links]: Delivery) => {
    const before = commits.visited();
    const fresh = links.filter(([number]) => number > passed);
    const through = fresh.findLastIndex(([, entry]) => linkPath(entry, noListedTools) !== undefined) + 1;
    const waiting = fresh.slice(through);
    passed = fresh[through - 1]?.[0] ?? passed;
    if (through > 0 || links.length === 0) deliver([subscription, fresh.slice(0, through)]);
    turn = turn
      .then(() => (waiting.some(([, entry]) => toolOf(entry) !== undefined) ? Effect.runPromise(reread) : undefined))
      .then(() => {
        const left = waiting.filter(([number]) => number > passed);
        if (left.length > 0) deliver([subscription, commits.visited() > before ? unopened(left) : left]);
      })
      .catch(() => undefined);
  };
  return Effect.promise(() =>
    followLinks((deliver: (delivery: Delivery) => void) => listenForLinks(checked(deliver)), {
      path: (url) => linkPath(url, listed),
      go: (to, replace) => {
        const path = to === "/" ? rendered() || to : to;
        return Option.map(AppRoute.resolve(path), ({ route }) => {
          const query = path.indexOf("?");
          const location = AppRoute.print(route) + (route._tag === "Tool" && query >= 0 ? path.slice(query) : "");
          commits.go(location, named(route) ? undefined : titleOf(route, location, null));
          Queue.offerUnsafe(queue, AppMessage.FollowedLink({ location, account: route._tag === "Account" ? route.params.selector : null, replace }));
        });
      },
      committed: commits.committed,
      applied: linksApplied,
      report,
      pause: (resume) => setTimeout(resume, pace),
    }),
  );
});

type Entry = { readonly tag: string; readonly label: string; readonly icon: IconData; readonly href: string; readonly app?: string };

const accounts: Entry = { tag: "Accounts", label: "Accounts", icon: AtSignIcon, href: AppRoute.Accounts.href() };

const assistants: Entry = { tag: "Assistants", label: "Assistants", icon: PlugIcon, href: AppRoute.Assistants.href() };

const sections: ReadonlyArray<Entry> = [
  accounts,
  assistants,
  { tag: "Activity", label: "Activity", icon: HistoryIcon, href: AppRoute.Activity.href() },
];

const settings: Entry = { tag: "Settings", label: "Settings", icon: SettingsIcon, href: AppRoute.Settings.href() };

const appEntries = (): ReadonlyArray<Entry> => [
  ...(hasInbox ? [{ tag: "Inbox", label: "Inbox", icon: InboxIcon, href: AppRoute.Inbox.href() }] : []),
  ...installedApps.map((app) => ({ tag: `app:${app.id}`, label: app.name, icon: LayoutGridIcon, href: AppRoute.OpenApp.href({ params: { id: app.id } }), app: app.id })),
];

const needing = (count: number) => (count === 1 ? "1 account needs a sign-in" : `${count} accounts need a sign-in`);

const needsId = "accounts-in-need";

const openerName = (count: number) => (count === 0 ? "Sidebar" : `Sidebar, ${needing(count)}`);

const strays = (route: AppRoute, location: string) => route._tag === "NotFound" || (route._tag === "Tool" && inputsOf(location) === undefined);

const goHome = () => Router.replace(AppRoute, home()).pipe(Command.asNoop);

const homeTitle = () => titleOf(home(), AppRoute.print(home()), null);

const titleOf = (route: AppRoute, location: string, assistant: string | null): string =>
  AppRoute.match(route, {
    Inbox: () => "Inbox",
    Message: () => "Inbox",
    Activity: () => "Activity",
    AccountActivity: () => "Activity",
    Accounts: () => accounts.label,
    Account: () => assistant ?? accountCopy.title,
    Recording: () => assistant ?? recordingCopy.title,
    Assistants: () => "Assistants",
    Assistant: () => assistant ?? "Assistant",
    AssistantIntegration: ({ params }) => assistant ?? params.integration,
    Registration: () => assistant ?? "Assistant",
    RegistrationIntegration: ({ params }) => assistant ?? params.integration,
    Integration: ({ params }) => params.id,
    Tool: ({ params }) => (inputsOf(location) === undefined ? homeTitle() : params.name),
    Settings: () => "Settings",
    Access: () => desktopCopy.title,
    Storage: () => storageCopy.title,
    PrivateNetwork: () => networkCopy.title,
    ConnectionDetails: () => detailsCopy.title,
    AccessIntegration: ({ params }) => assistant ?? params.integration,
    Apps: () => "Apps",
    OpenApp: ({ params }) => appById(params.id)?.name ?? "App not found",
    NotFound: homeTitle,
  });

const stepOf = (disconnections: ReadonlyArray<typeof Running.Type>, client: typeof Leaves.Type.client) => disconnections.find(({ program }) => program === programOf(client).id)?.step;

const inSettings = (route: AppRoute) => route._tag === "Access" || route._tag === "Storage" || route._tag === "PrivateNetwork" || route._tag === "ConnectionDetails";

const sectionOf = (route: AppRoute) =>
  route._tag === "Message" ? "Inbox" : inSettings(route) || route._tag === "AccessIntegration" ? "Settings" : route._tag === "Account" || route._tag === "Recording" ? "Accounts" : route._tag === "AccountActivity" ? "Activity" : named(route) ? "Assistants" : route._tag === "OpenApp" ? `app:${route.params.id}` : route._tag;

const listsRegistrations = (route: AppRoute) => route._tag === "Assistants" || route._tag === "Registration" || route._tag === "RegistrationIntegration";

type Parent = Pick<Entry, "label" | "href">;

const parentsOf = (route: AppRoute, holder: string | null): ReadonlyArray<Parent> => {
  const label = holder ?? "Assistant";
  if (route._tag === "Account") return [accounts];
  if (route._tag === "Recording") return [accounts, { label: holder ?? accountCopy.title, href: AppRoute.Account.href({ params: { selector: route.params.selector } }) }];
  if (route._tag === "Assistant" || route._tag === "Registration") return [assistants];
  if (route._tag === "AssistantIntegration") return [assistants, { label, href: AppRoute.Assistant.href({ params: { id: route.params.id } }) }];
  if (route._tag === "RegistrationIntegration") return [assistants, { label, href: AppRoute.Registration.href({ params: { registration: route.params.registration } }) }];
  if (route._tag === "AccessIntegration") return [settings, { label: desktopCopy.title, href: AppRoute.Access.href() }];
  return inSettings(route) ? [settings] : [];
};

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
    holder: Schema.NullOr(Schema.String),
    naming: Schema.Boolean,
    editing: Schema.NullOr(Editing),
    pressed: Schema.NullOr(Pressed),
    offers: Schema.Array(Offer),
    removal: RemovalStep,
    entry: AccountEntry,
    renews: Schema.NullOr(Target),
    arrivals: Schema.Number,
    sidebar: Schema.Boolean,
    apps: SavedView.fields.apps,
    visit: Schema.Number,
    width: Schema.Number,
    needs: Schema.Number,
    hasNew: Schema.Boolean,
    device: Schema.String,
    waiting: Schema.NullOr(Schema.String),
    hasAssistants: Schema.Boolean,
    choosing: Schema.Boolean,
    elsewhere: Schema.Boolean,
    connecting: Schema.Boolean,
    leaves: Schema.NullOr(Leaves),
    leaving: Schema.NullOr(ConnectRequest.fields.client),
    asksToLeave: Schema.Boolean,
    asksToRemove: Schema.Boolean,
    hasEnded: Schema.Boolean,
    toList: Schema.Boolean,
    disconnections: Schema.Array(Running),
    tellsDeleted: Schema.Boolean,
  }),
  message: AppMessage,
}).make({
  init: ($) => {
    const model = {
      route: $.props.route,
      location: $.props.location,
      assistant: null,
      holder: null,
      naming: named($.props.route),
      editing: null,
      pressed: null,
      offers: [],
      removal: "closed" as const,
      entry: "remove" as const,
      renews: null,
      arrivals: 0,
      sidebar: $.props.sidebar,
      apps: $.props.apps,
      visit: 0,
      width: clampWidth($.props.width),
      needs: 0,
      hasNew: false,
      device: "",
      waiting: null,
      hasAssistants: false,
      choosing: false,
      elsewhere: false,
      connecting: false,
      leaves: null,
      leaving: null,
      asksToLeave: false,
      asksToRemove: false,
      hasEnded: false,
      toList: false,
      disconnections: [],
      tellsDeleted: false,
    };
    const opened = $.set(model);
    return strays(model.route, model.location) ? opened.run(goHome()) : opened;
  },
  update: ($, message) => {
    const persist = (next: typeof $.model) => SaveView.make({ location: AppRoute.print(next.route), sidebar: next.sidebar, apps: next.apps, width: next.width }).pipe(Command.asNoop);
    return AppMessage.match(message, {
      ChangedRoute: ({ route, location }) => {
        const next = { ...$.model, route, location };
        return $.evolve({ route, location, assistant: null, holder: null, naming: named(route), editing: null, pressed: null, offers: [], renews: null, removal: "closed", choosing: false, leaves: null, asksToRemove: false, hasEnded: false, asksToLeave: $.model.toList && route._tag === "Assistants", toList: false, arrivals: $.model.arrivals + 1, visit: $.model.visit + 1 }).run(strays(route, location) ? goHome() : persist(next), HideSignIn.make({ leaves: true }).pipe(Command.asNoop));
      },
      ChangedSidebar: ({ open }) => {
        const next =
          $.model.route._tag === "OpenApp" ? { ...$.model, apps: { ...$.model.apps, [$.model.route.params.id]: open } } : { ...$.model, sidebar: open };
        return $.evolve({ sidebar: next.sidebar, apps: next.apps }).run(persist(next));
      },
      FollowedLink: ({ location, account, replace }) => {
        const focus = HtmlCommand.focus(Heading, () => AppMessage.Focused());
        const opened = $.evolve({ visit: $.model.visit + 1 });
        const visited = account === null ? opened : opened.run(LeaveUnknownAccount.make({ selector: account }).pipe(Command.asNoop));
        if (location === $.model.location) return visited.run(focus);
        const samePage = pathOf(location) === pathOf($.model.location);
        const navigate = Navigate.make({ href: location, replace: replace || samePage }).pipe(Command.asNoop);
        return samePage ? visited.run(navigate, focus) : visited.run(navigate);
      },
      NamedAssistant: ({ label, leaves }) => $.evolve({ assistant: label, naming: false, leaves }),
      NamedIntegration: ({ holder, label }) => $.evolve({ holder, assistant: label, naming: false, leaves: null }),
      ChangedEditing: ({ editing }) => $.evolve({ editing }),
      Pressed: ({ step }) => $.evolve({ pressed: { step, at: ($.model.pressed?.at ?? 0) + 1 } }),
      NamedAccount: ({ label, offers, renews }) => $.evolve({ assistant: label, naming: false, offers, renews, removal: offers.length > 0 && ($.model.removal === "menu" || offers.includes($.model.entry)) ? $.model.removal : "closed" }),
      ChangedMenu: ({ open }) => $.evolve({ removal: menuStep($.model.removal, open) }),
      PickedOffer: ({ offer }) => {
        if (offer !== "activity") return $.evolve({ entry: offer, removal: "dialog" });
        const closed = $.evolve({ removal: "closed" });
        return $.model.route._tag === "Account" ? closed.run(Router.push(AppRoute, AppRoute.AccountActivity({ params: { account: $.model.route.params.selector } })).pipe(Command.asNoop)) : closed;
      },
      AskedEntry: ({ entry }) => ($.model.removal === "closed" ? $.evolve({ entry, removal: "dialog" }) : $),
      DismissedDialog: () => $.evolve({ removal: "closed" }),
      PickedSignIn: ({ target }) => $.evolve({ removal: "closed" }).run(AskSignIn.make({ target, opener: openers.more(target.account ?? "") }).pipe(Command.asNoop)),
      ChoseOpenLink: () => $.evolve({}).run(HtmlCommand.focus(Heading, () => AppMessage.Focused())),
      Focused: () => $.model,
      MovedEdge: ({ width, done }) => {
        const next = { ...$.model, width: clampWidth(width) };
        return done ? $.evolve({ width: next.width }).run(persist(next)) : $.evolve({ width: next.width });
      },
      CountedNeeds: ({ count }) => $.evolve({ needs: count }),
      ChangedNew: ({ any }) => $.evolve({ hasNew: any }),
      NamedDevice: ({ name }) => $.evolve({ device: name }),
      ChangedEngine: ({ phase }) => $.evolve({ waiting: waitingText(phase) }),
      ListedAssistants: ({ any }) => $.evolve({ hasAssistants: any }),
      AskedConnect: () => $.evolve({ choosing: true, elsewhere: false }),
      AskedElsewhere: () => $.evolve({ choosing: true, elsewhere: true }),
      AskedConnectAgain: ({ client, profile }) => $.evolve({ choosing: true, elsewhere: false }).run(ConnectAssistant.make({ client, profile, confirmed: null }).pipe(Command.asNoop)),
      DismissedConnect: () => $.evolve({ choosing: false }),
      ClosedDialog: () => $.evolve({}).run(KeepFocus.make().pipe(Command.asNoop)),
      ChangedConnection: ({ connecting }) => $.evolve({ connecting }),
      AskedDisconnect: ({ client }) => {
        const opened = $.evolve({ leaving: client, asksToLeave: true });
        const step = stepOf($.model.disconnections, client);
        const outdated = step === "asked" || (step === "answered" && $.model.leaves?.ended === false);
        return outdated ? opened.run(ForgetDisconnection.make({ client }).pipe(Command.asNoop)) : opened;
      },
      EndedDisconnect: () => ($.model.route._tag === "Assistants" ? $ : $.evolve({ toList: true }).run(Navigate.make({ href: AppRoute.Assistants.href(), replace: false }).pipe(Command.asNoop))),
      DismissedDisconnect: () => $.evolve({ asksToLeave: false, toList: false }),
      NamedRecording: ({ holder, label, ended }) => $.evolve({ holder, assistant: label, naming: false, leaves: null, hasEnded: ended }),
      AskedRemove: () => $.evolve({ asksToRemove: true }),
      DismissedRemove: () => $.evolve({ asksToRemove: false }),
      EndedRemove: () => $.evolve({ asksToRemove: false }).run(Navigate.make({ href: AppRoute.Assistants.href(), replace: true }).pipe(Command.asNoop)),
      DeletedRecording: () => {
        const { route } = $.model;
        return route._tag === "Recording" ? $.evolve({ asksToRemove: false }).run(Navigate.make({ href: AppRoute.Account.href({ params: { selector: route.params.selector } }), replace: true }).pipe(Command.asNoop)) : $;
      },
      SawDeleted: ({ account }) => {
        const seen = $.evolve({ tellsDeleted: account !== null });
        return account === null ? seen : seen.run(LeaveDeletedAccount.make({ selector: account }).pipe(Command.asNoop));
      },
      ChangedDisconnections: ({ disconnections }) => $.evolve({ disconnections }),
    });
  },
  subscriptions: ({ model }) => [Router.subscription(AppRoute, model.route, (route, location) => AppMessage.ChangedRoute({ route, location: location.url })), Subscription.make("links", links),
    Subscription.make("needs", Stream.map(knowns, (known) => AppMessage.CountedNeeds({ count: inNeed(known).length }))),
    Subscription.make("new", Stream.map(anyUnseen, (any) => AppMessage.ChangedNew({ any }))),
    ...(listsRegistrations(model.route) ? [] : [Subscription.make("registrations", Stream.drain(rereadingAside(readRegistrations, places.assistants)))]),
    Subscription.make("device", Stream.fromEffect(Effect.map(Effect.promise(() => deviceName().catch(() => "")), (name) => AppMessage.NamedDevice({ name })))),
    Subscription.make("engine", Stream.map(enginePhases, (phase) => AppMessage.ChangedEngine({ phase }))),
    Subscription.make("connecting", Stream.map(connectionChanges, (connection) => AppMessage.ChangedConnection({ connecting: connection?.step === "connecting" }))),
    Subscription.make("deleted", Stream.map(deletedLast, (deleted) => AppMessage.SawDeleted({ account: deleted?.account ?? null }))),
    Subscription.make("disconnections", Stream.map(disconnections, (disconnections) => AppMessage.ChangedDisconnections({ disconnections }))),
  ],
  head: ({ model }) => [Head.titleTemplate((title) => `${title} - OwnMCP`), Head.title([model.holder, titleOf(model.route, model.location, model.assistant)].filter((part) => part !== null).join(" / ")), HtmlHead.lang("en")],
  view: (h, model) => {
    const section = sectionOf(model.route);
    const { location, waiting, connecting, leaves } = model;
    const leavingNow = model.asksToLeave || model.disconnections.some(({ step }) => step === "disconnecting");
    const every = model.choosing || connecting || leavingNow ? often : minute;
    const leavingStep = leaves === null ? undefined : stepOf(model.disconnections, leaves.client);
    const title = titleOf(model.route, location, model.assistant);
    const parents = parentsOf(model.route, model.holder);
    const entry = (item: Entry, link: SidebarParts["link"], openLink: SidebarParts["openLink"]) =>
      SidebarMenuItem(h)
        .key(item.tag)
        .children(
          SidebarMenuButton(h, {
            element: (location === item.href ? openLink : link)(h.a).attrs({ href: item.href, "aria-current": section === item.tag ? "page" : undefined, "data-app": item.app, "aria-describedby": item.tag === "Accounts" && model.needs > 0 ? needsId : undefined }),
            isActive: section === item.tag,
          }).children(
            Icon(h, item.icon),
            h.span.class("truncate").children(item.label),
            item.tag === "Assistants" && model.hasNew ? h.span.class("text-muted-foreground ml-auto shrink-0 text-xs font-medium").children(newWord) : null,
          ),
          item.tag === "Accounts" && model.needs > 0
            ? SidebarMenuBadge(h, { class: "gap-1.5" }).children(
                h.span.class("size-1.5 rounded-full bg-destructive").attr("aria-hidden", "true"),
                h.span.attr("aria-hidden", "true").children(String(model.needs)),
                h.span.class("sr-only").attr("id", needsId).children(needing(model.needs)),
              )
            : null,
        );
    return SidebarProvider(h, {
      props: { open: sidebarOpen(model), closeOn: model.visit },
      onEmit: { Changed: ({ open }) => AppMessage.ChangedSidebar({ open }), ChoseOpenLink: () => AppMessage.ChoseOpenLink() },
      view: (sidebar) => {
        const shown = sidebar.isMobile ? sidebar.openMobile : sidebar.open;
        const docked = sidebar.open && !sidebar.isMobile;
        return SidebarWrapper(h, sidebar, {
          class: "relative h-svh min-h-0 overflow-hidden has-[[data-slot=sidebar-edge][data-resizing]]:[--sidebar-duration:0ms]!",
          style: { "--sidebar-width": `${model.width}px` },
        }).children(
          Sidebar(h, sidebar, {
            variant: "inset",
            collapsible: "fade",
            id: "sidebar",
            backdrop: "supports-backdrop-filter:backdrop-blur-none",
          }).children(
            mac ? h.div.class(sidebar.isMobile ? "h-10 shrink-0" : "-mx-2 -mt-2 h-12 shrink-0").attrs({ "data-slot": "sidebar-titlebar", "data-tauri-drag-region": "" }) : null,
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
              SidebarContent(h).children(
                SidebarGroup(h).children(SidebarMenu(h).children(sections.map((item) => entry(item, sidebar.link, sidebar.openLink)))),
                appEntries().length === 0
                  ? null
                  : SidebarGroup(h).children(
                      SidebarGroupLabel(h).children("Apps"),
                      h.nav.attrs({ "aria-label": "Apps" }).children(SidebarMenu(h).children(appEntries().map((item) => entry(item, sidebar.link, sidebar.openLink)))),
                    ),
              ),
              SidebarFooter(h).children(SidebarMenu(h).children(entry(settings, sidebar.link, sidebar.openLink))),
            ),
          ),
          docked
            ? SidebarEdge(h, {
                class: "start-[calc(var(--sidebar-width)-4px)] end-auto",
                width: model.width,
                min: sidebarWidth.min,
                max: sidebarWidth.max,
                onMove: (move) => AppMessage.MovedEdge(move),
              })
            : null,
          SidebarInset(h, {
            class: "z-20 min-h-0 overflow-hidden",
          }).attr("inert", sidebar.isMobile && sidebar.openMobile ? "" : undefined).children(
            h.div.class("flex min-h-0 flex-1 flex-col").attr("data-slot", "sidebar-panel").children(
              h.header.class("flex h-12 shrink-0 items-center gap-2 pr-6 pl-[18px]").attrs({ "data-tauri-drag-region": mac ? "" : undefined }).children(
                mac
                  ? h.div
                      .class(cn("w-[62px] shrink-0 self-stretch ease-(--sidebar-ease) md:transition-[width,margin] md:duration-(--sidebar-duration)", docked && "md:-mr-2 md:w-0"))
                      .attrs({ "data-slot": "sidebar-window-controls", "data-tauri-drag-region": "", "aria-hidden": "true" })
                  : null,
                SidebarTrigger(h, sidebar, {
                  class: "relative",
                  mark:
                    shown || model.needs === 0
                      ? null
                      : h.span
                          .class(cn("pointer-events-none absolute top-0 right-0 size-2 rounded-full bg-destructive ring-2 ring-background animate-in fade-in-0 fill-mode-[backwards] motion-reduce:animate-none", sidebar.isMobile ? "delay-200" : "delay-(--sidebar-duration)"))
                          .attrs({ "data-slot": "sidebar-attention", "aria-hidden": "true" }),
                }).attrs({ "aria-label": openerName(shown ? 0 : model.needs), "aria-controls": "sidebar" }),
                Separator(h, { orientation: "vertical", class: "data-[orientation=vertical]:h-4 self-center" }),
                ...parents.map(({ label, href }, at) =>
                  h.div.key(`parent ${at}`).class(cn("-mr-0.5 flex items-center gap-1.5 text-sm", at === 0 ? "shrink-0 pl-2" : "min-w-0", (model.editing !== null || model.route._tag === "Recording") && "max-md:hidden")).children(
                    h.a.class("text-muted-foreground hover:text-foreground truncate rounded-sm").attr("href", href).children(h.bdi.children(label)),
                    Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-3.5 shrink-0" }),
                  ),
                ),
                h.h1.key("heading").ref(Heading).onMount(FocusUnlessHeld()).class(cn("min-w-0 truncate text-sm outline-none", parents.length > 0 ? "font-normal" : "pl-2 font-semibold", model.route._tag === "Recording" && "max-md:pl-2")).attrs({ tabindex: "-1", autofocus: model.arrivals > 0 && !(model.route._tag === "Accounts" && model.tellsDeleted) ? "" : undefined, "aria-busy": model.naming ? "true" : undefined, "data-tauri-drag-region": mac ? "" : undefined }).children(model.route._tag === "Registration" ? h.bdi.children(title) : title),
                model.offers.length > 0
                  ? h.div.attr("data-part", "more").class("ml-auto shrink-0").children(
                      AccountPageMenu(h, {
                        offers: model.offers,
                        step: model.removal,
                        onOpenChange: (open) => AppMessage.ChangedMenu({ open }),
                        onSignIn: model.renews === null || waiting !== null ? null : AppMessage.PickedSignIn({ target: model.renews }),
                        onPick: (offer) => AppMessage.PickedOffer({ offer }),
                      }),
                    )
                  : model.route._tag === "Accounts"
                    ? AddButton(h, { key: "add", props: { waiting: waiting !== null } })
                    : null,
                model.route._tag === "Assistants" && model.hasAssistants
                  ? Button(h, { variant: "outline", size: "sm", class: "ml-auto shrink-0", onPress: AppMessage.AskedConnect() }).attr("aria-haspopup", "dialog").children(Icon(h, PlusIcon), connectLabel)
                  : null,
                model.route._tag === "Registration" && model.assistant !== null
                  ? Button(h, { variant: "outline", size: "sm", class: "ml-auto shrink-0", onPress: AppMessage.AskedRemove() }).attr("aria-haspopup", "dialog").children(removeLabel)
                  : null,
                model.route._tag === "Recording" && model.hasEnded
                  ? Button(h, { variant: "outline", size: "sm", class: "ml-auto shrink-0", props: { disabled: waiting !== null, focusableWhenDisabled: true }, onPress: AppMessage.AskedRemove() }).attr("aria-haspopup", "dialog").children(recordingCopy.delete)
                  : null,
                leaves !== null && (!leaves.ended || leavingStep !== undefined)
                  ? Button(h, { variant: "outline", size: "sm", class: "ml-auto shrink-0", onPress: AppMessage.AskedDisconnect({ client: leaves.client }) })
                      .attr("aria-haspopup", "dialog")
                      .children(leavingStep === "disconnecting" ? disconnectLabel.running : disconnectLabel.idle)
                  : null,
                model.editing === null
                  ? null
                  : h.div.key("editing").class("ml-auto flex min-w-0 shrink-[99] items-center gap-2").children(
                      model.editing.note === null ? null : h.p.attr("data-slot", "save-note").class("text-muted-foreground truncate text-sm leading-5 max-lg:hidden").children(model.editing.note),
                      Button(h, { variant: "outline", size: "sm", class: "shrink-0", props: { disabled: model.editing.saving, focusableWhenDisabled: true }, onPress: AppMessage.Pressed({ step: "cancel" }) }).children("Cancel"),
                      Button(h, { size: "sm", class: "shrink-0", props: { disabled: model.editing.saving, focusableWhenDisabled: true }, onPress: AppMessage.Pressed({ step: "save" }) }).children("Save"),
                    ),
              ),
              Separator(h),
              Scrolled(h, { location, visit: model.visit, arrivals: model.arrivals })(
                waiting === closing ? Empty(h).attr("role", "status").children(EmptyHeader(h).children(EmptyTitle(h).children(closing))) : AppRoute.match(model.route, {
                  Inbox: () => Inbox(h, { key: "/inbox", props: { selected: null, visit: model.visit } }),
                  Message: ({ params }) => Inbox(h, { key: "/inbox", props: { selected: params.id, visit: model.visit } }),
                  Settings: () => Settings(h, { key: "/settings" }),
                  Storage: () => Storage(h, { key: "/settings/storage" }),
                  PrivateNetwork: () => PrivateNetwork(h, { key: "/settings/private-network", props: { every }, onEmit: { AskedSetUp: () => AppMessage.AskedElsewhere() } }),
                  ConnectionDetails: () => ConnectionDetails(h, { key: "/settings/connection-details" }),
                  Access: () => Assistant(h, { key: location, props: { holder: desktop, waiting, every: minute, connecting, asksToRemove: false } }),
                  AccessIntegration: ({ params }) =>
                    AssistantIntegration(h, {
                      key: location,
                      props: { holder: desktop, integration: params.integration, account: inputsOf(location)?.find(([key]) => key === "account")?.[1] ?? null, waiting, pressed: model.pressed },
                      onEmit: integrationEvents,
                    }),
                  Apps: () => Launcher(h),
                  OpenApp: ({ params }) => {
                    const app = appById(params.id);
                    return app === undefined ? h.p.class("text-muted-foreground text-sm").children("This app is not installed.") : AppSurface(h, app);
                  },
                  Activity: () => Activity(h, { key: "/activity", props: { waiting, account: null } }),
                  AccountActivity: ({ params }) => Activity(h, { key: location, props: { waiting, account: params.account } }),
                  Accounts: () => Accounts(h, { key: "/accounts", props: { waiting } }),
                  Account: ({ params }) => Account(h, {
                      key: location,
                      props: { selector: params.selector, waiting, asking: model.removal === "dialog", entry: model.entry },
                      onEmit: { Named: ({ label, offers, renews }) => AppMessage.NamedAccount({ label, offers, renews }), Asked: ({ entry }) => AppMessage.AskedEntry({ entry }), Dismissed: () => AppMessage.DismissedDialog() },
                    }),
                  Recording: ({ params }) =>
                    Recording(h, {
                      key: location,
                      props: { account: params.selector, recording: params.recording, waiting, asking: model.asksToRemove },
                      onEmit: { Named: ({ holder, label, ended }) => AppMessage.NamedRecording({ holder, label, ended }), Deleted: () => AppMessage.DeletedRecording(), Dismissed: () => AppMessage.DismissedRemove() },
                    }),
                  Assistants: () =>
                    Assistants(h, {
                      key: "/assistants",
                      props: { waiting, every },
                      onEmit: { Listed: ({ any }) => AppMessage.ListedAssistants({ any }), AskedConnect: () => AppMessage.AskedConnect() },
                    }),
                  Assistant: ({ params }) =>
                    Assistant(h, {
                      key: location,
                      props: { holder: stdio(params.id), waiting, every, connecting, asksToRemove: false },
                      onEmit: assistantEvents,
                    }),
                  AssistantIntegration: ({ params }) =>
                    AssistantIntegration(h, {
                      key: location,
                      props: { holder: stdio(params.id), integration: params.integration, account: inputsOf(location)?.find(([key]) => key === "account")?.[1] ?? null, waiting, pressed: model.pressed },
                      onEmit: integrationEvents,
                    }),
                  Registration: ({ params }) =>
                    Assistant(h, {
                      key: location,
                      props: { holder: registration(params.registration), waiting, every, connecting, asksToRemove: model.asksToRemove },
                      onEmit: assistantEvents,
                    }),
                  RegistrationIntegration: ({ params }) =>
                    AssistantIntegration(h, {
                      key: location,
                      props: { holder: registration(params.registration), integration: params.integration, account: inputsOf(location)?.find(([key]) => key === "account")?.[1] ?? null, waiting, pressed: model.pressed },
                      onEmit: integrationEvents,
                    }),
                  Integration: () => h.p.class("text-muted-foreground text-sm").children("Integration"),
                  Tool: ({ params }) => {
                    const inputs = inputsOf(location);
                    return inputs === undefined ? null : Tool(h, { key: location, props: { location, integration: params.integration, name: params.name, inputs, waiting } });
                  },
                  NotFound: () => null,
                }),
              ),
              ConnectDialog(h, { key: "connect", props: { open: model.choosing && waiting !== closing, elsewhere: model.elsewhere, waiting }, onEmit: { Dismissed: () => AppMessage.DismissedConnect(), Closed: () => AppMessage.ClosedDialog() } }),
              DisconnectDialog(h, { key: "disconnect", props: { open: model.asksToLeave && waiting !== closing, client: model.leaving }, onEmit: { Ended: () => AppMessage.EndedDisconnect(), Dismissed: () => AppMessage.DismissedDisconnect(), Closed: () => AppMessage.ClosedDialog() } }),
            ),
          ),
          waiting === closing ? null : SignIn(h, { key: "sign-in", props: { waiting: waiting !== null } }),
        );
      },
    });
  },
}).pipe(Component.provide([ConnectAssistant.layer, ForgetDisconnection.layer, KeepFocus.layer, SaveView.layer, Navigate.layer, LeaveDeletedAccount.layer, LeaveUnknownAccount.layer]));
