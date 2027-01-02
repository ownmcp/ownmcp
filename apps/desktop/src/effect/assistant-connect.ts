import { type Connected, ConnectRequest } from "@ownmcp.dev/actions/clients";
import { ClientRegistration } from "@ownmcp.dev/actions/registry";
import { accessBack, affected, observations } from "@ownmcp.dev/actions/reports";
import { ClosedProfile } from "@ownmcp.dev/contracts/profile";
import { RouteShown } from "@ownmcp.dev/contracts/tailscale";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { mac, thisDevice } from "$lib/platform.ts";
import { engine } from "$lib/shell.ts";
import { stdio } from "./access/contract.ts";
import { type LocalClientId, nameOf, offeredPrograms, programOf } from "./assistant-programs.ts";
import { SiteLogo, siteName, Use, useOf } from "./assistant-sites.ts";
import { connecting, failureText, places } from "./catalog.ts";
import { ConnectAssistant, Connection, connectionChanges, ForgetConnection, HandBundle, isExtension, ShowBundle } from "./assistant-connect-run.ts";
import { questionIn, type Row, rowsIn, type Screen, screenOf, Seen } from "./assistant-connect-screen.ts";
import { allOf, anyOf, card, copyLine, CopyTextButton, FoldBox, header, link, linkBox, statusLine, TextBox, textOf, untilArmed } from "./assistant-dialog.ts";
import { elsewhereProgram, elsewhereStep, elsewhereText } from "./assistant-elsewhere.ts";
import { signInsFromNow } from "./assistant-elsewhere-run.ts";
import { connectCopy } from "./connect-copy.ts";
import { CopyText } from "./copy.ts";
import { Halted, halted } from "./halts.ts";
import { ProgramLogo } from "./logo.ts";
import { failureLine, waitingOrFailure } from "./pages/lines.ts";
import { rereading } from "./pages/reads.ts";
import { networkCopy } from "./private-network.ts";
import { routeReadsAside } from "./private-network-run.ts";
import { NeutralLogo, quoted } from "./registration-view.ts";
import { unreadSentence } from "./registration-words.ts";
import { AppRoute } from "./routes.ts";
import { Button, buttonVariants } from "./ui/button.ts";
import { Checkbox } from "./ui/checkbox.ts";
import { ComeIntoView, Dialog, type DialogChildren, DialogContent, DialogFooter, type DialogFrame, type DialogParts, LeaveButton } from "./ui/dialog.ts";
import { Icon } from "./ui/icon.ts";
import { ChevronRightIcon } from "./ui/icons.ts";
import { cn } from "./ui/utils.ts";

const copy = {
  title: "Connect an assistant",
  about: "Choose the AI assistant you use.",
  found: "Found on this device",
  none: "OwnMCP did not find an assistant in the usual places.",
  installFirst: (names: ReadonlyArray<string>) => `Install ${anyOf(names)}, then return to this window.`,
  connect: "Connect",
  connecting: "Connecting",
  connected: "Connected",
  ask: (names: ReadonlyArray<string>) => `Connect ${allOf(names)}?`,
  shared: (names: ReadonlyArray<string>, more: boolean) =>
    [
      ...(names.length === 0 ? [] : names.length === 1 ? [`${allOf(names)} uses the same profile. It gets its access back too.`] : [`${allOf(names)} use the same profile. They get their access back too.`]),
      ...(more ? [`Another assistant may use ${names.length === 0 ? "the same profile" : "it as well"}. It then gets its access back too.`] : []),
    ].join(" "),
  step: (name: string) => `Add OwnMCP to ${name}`,
  paste: mac ? "Copy the text, paste it into the Terminal app and press Return." : "Copy the text, paste it into a terminal and press Enter.",
  replace: (key: string, file: string) => `Copy the text and put it in place of ${key} in ${file}.`,
  add: (file: string) => `Copy the text and add it to ${file}. Leave everything else in the file as it is. If there is no such file yet, create it.`,
  create: (file: string) => `Copy the text and save it as ${file}. If there is an empty file with this name already, use that one.`,
  begin: (file: string) => `Copy the text. Open ${file} and paste the text right after the first {. Leave everything else in the file as it is.`,
  insert: (servers: string, file: string) => `Copy the text. Open ${file}, find ${servers} and paste the text right after the { that follows it. Leave everything else in the file as it is.`,
  notices: "OwnMCP notices when you are done.",
  install: (name: string) => `Install OwnMCP in ${name}`,
  asks: (name: string) => `${name} opens and asks if you want to install OwnMCP. It warns you about access to your computer and can ask twice. Select "Install" each time.`,
  unopened: (name: string) => `OwnMCP could not open ${name}. Install OwnMCP there with these steps.`,
  silentApp: (name: string) => `If ${name} does not ask`,
  steps: (name: string) => [
    `Open ${name}, sign in if it asks, and go to Settings.`,
    'Select "Desktop app", then "Manage" next to "Extensions".',
    'Select "Advanced settings", then "Install extension", and choose the file OwnMCP.mcpb.',
    `Select "Install" each time ${name} asks.`,
  ],
  openAgain: "Open again",
  showFile: "Show the file",
  added: (name: string) => `Added to ${name}`,
  reopen: (name: string) => `Quit ${name} and open it again.`,
  thenAsk: (site: string) => `Then ask it something about your ${site} account.`,
  silent: (name: string, client: string) => `${name} has not opened OwnMCP yet. If you start it with a settings folder of its own, run ownmcp client connect --client ${client} in the terminal where you start it.`,
  opened: (name: string) => `${name} has opened OwnMCP`,
  nowAsk: (site: string) => `Now ask it something about your ${site} account.`,
  read: (name: string) => `${name} is connected`,
  readAbout: "It has read one of your accounts.",
  canUse: (name: string) => `${name} can use`,
  change: "Change",
  checking: "Checking the accounts",
  unread: "OwnMCP cannot check the accounts right now.",
  noAccount: (name: string) => `Add an integration first, then ${name} can use it.`,
  addAccount: connectCopy.add,
  noAccess: (name: string) => `${name} cannot use any account yet.`,
  chooseAccounts: "Choose accounts",
  unreadable: (file: string) => `OwnMCP cannot read ${file} any more. Repair it in an editor, then select "Connect" again.`,
  unfinished: (file: string, seen: string) => `The last change of ${file} did not finish. ${seen} Select "Connect" again.`,
  unsupported: (name: string, build: string) => `${name} ${build} cannot use OwnMCP yet. Update it, then select "Connect" again.`,
  elsewhere: "On another computer",
  overNetwork: "Over your private network",
  unmeasured: "This version of OwnMCP does not offer this on this system yet",
  setUp: "Set up",
  setUpElsewhere: (name: string) => `Set up ${name} on another computer`,
  stepElsewhere: "Add OwnMCP on the other computer",
  pasteElsewhere: "That computer has to be signed in to Tailscale as you. Copy the text, paste it into a terminal there and press Enter.",
  noBrowser: "That computer has no browser",
  withoutBrowser: "Claude Code then shows a link. Open it on another computer that is signed in to Tailscale as you, and follow what the terminal says.",
  openNetwork: `Open ${networkCopy.title}`,
  signedIn: " signed in",
  accountNext: "Connect an account next, so that it has something to work with.",
  cancel: "Cancel",
  done: "Done",
  close: "Close",
};

export const often = 5_000;

const Arrived = Schema.Struct({ registration: ClientRegistration, use: Schema.NullOr(Use) });

const ConnectMessage = UiSchema.TaggedEnum({
  Looked: { seen: Seen, use: Schema.NullOr(Use), unreadUse: Schema.Boolean, at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String), at: Schema.Number },
  Changed: { connection: Schema.NullOr(Connection) },
  Armed: {},
  ReadRoute: { shown: RouteShown },
  FailedRoute: { failure: Schema.NullOr(Schema.String) },
  ClickedSetUp: {},
  ToggledNoBrowser: { checked: Schema.Boolean },
  SawSignIns: { arrived: Schema.NullOr(Arrived), unread: Schema.NullOr(Schema.String) },
  ClickedConnect: { client: ConnectRequest.fields.client, confirmed: Schema.NullOr(ClosedProfile) },
  ToggledText: {},
  ClickedOpenAgain: {},
  ClickedShowFile: {},
  ClickedCopy: { text: Schema.String },
  Copied: { done: Schema.Boolean },
  SawHalts: { halted: Halted },
  RequestedClose: {},
  Closed: {},
});

const ConnectEvents = UiSchema.TaggedEnum({ Dismissed: {}, Closed: {} });

const look = (profile: string | null) =>
  Effect.gen(function* () {
    const seen = yield* Effect.scoped(
      Effect.flatMap(engine, (client) =>
        Effect.gen(function* () {
          const { clients: found } = yield* client["client detect"]({});
          const { profiles } = yield* client["client list"]({ profilesOnly: true });
          const { clients: setup } = yield* client["client setup"]({});
          return { found, profiles, setup };
        }),
      ),
    );
    const use = profile === null ? null : yield* Effect.orElseSucceed(useOf(stdio(profile)), () => null);
    return { seen, use, unreadUse: profile !== null && use === null };
  });

const refusalIn = (connection: Connection | null): string | null => {
  if (connection === null || connection.step === "connecting") return null;
  const { name } = programOf(connection.client);
  if (connection.step === "stopped") return failureText(connection.error, connecting(name));
  const { result } = connection;
  if (result.state === "not_supported") return copy.unsupported(name, result.build);
  if (result.state !== "unresolved") return null;
  return result.observed === "unreadable" ? copy.unreadable(result.destination) : copy.unfinished(result.destination, observations[result.observed]);
};

const sideEffects = (result: Connected) => [...("changed" in result ? affected(result) : []), ...("alsoConnected" in result ? accessBack(result.alsoConnected) : [])];

type Step = Extract<Screen, { readonly kind: "step" }>["answer"]["result"];

const wayOf = ({ step: { command, key, place }, reason, destination }: Step) => {
  if (command !== undefined) return copy.paste;
  if (reason === "replacement") return copy.replace(key, destination);
  if (place === "whole_file") return copy.create(destination);
  if (place === "start_of_file") return copy.begin(destination);
  return place === "start_of_servers" ? copy.insert(key.split(".")[0] ?? key, destination) : copy.add(destination);
};

const program = <Msg>(h: Html.H<Msg>, client: LocalClientId) => ProgramLogo(h, { id: client });

const small = { tile: "size-8", logo: "size-4" };

const siteIn = (use: Use | null) => (use?.sites.find(({ state }) => state === "active") ?? use?.sites[0])?.label ?? "LinkedIn";

const canAsk = (use: Use | null) => use === null || use.sites.length > 0;

const shownSites = 4;

const useBox = <Msg>(h: Html.H<Msg>, name: string, page: string, use: Use | null, { halted, unread = false }: { readonly halted: Halted; readonly unread?: boolean }) => {
  const box = linkBox(h).key("use");
  const line = (text: string) => h.p.class("min-w-0 grow text-sm leading-5").children(text);
  if (use === null) return box.children(line(unread ? copy.unread : copy.checking), link(h, page, unread ? copy.chooseAccounts : copy.change));
  if (!use.hasAccounts) return box.children(line(copy.noAccount(name)), link(h, AppRoute.Accounts.href(), copy.addAccount));
  if (use.sites.length === 0) return box.children(line(copy.noAccess(name)), link(h, page, copy.chooseAccounts));
  const more = use.sites.length - shownSites;
  return box.children(
    h.p.class("shrink-0 text-sm leading-5").children(copy.canUse(name)),
    h.span.class("flex min-w-0 grow items-center gap-2").children(
      ...use.sites.slice(0, shownSites).map((site) =>
        h.span.key(site.integration).class("flex").attrs({ role: "img", "aria-label": siteName(site, halted) }).children(SiteLogo(h, site, halted)),
      ),
      more > 0 ? h.span.class("text-muted-foreground text-sm leading-5 tabular-nums").children(`+${more}`) : null,
    ),
    link(h, page, copy.change),
  );
};

const unasked = { elsewhere: false, route: null, routeFailure: null, noBrowser: false, noticing: false, unnoticed: null, arrived: null };

const sawSignIns = (read: Stream.Success<typeof signInsFromNow>) => {
  if ("failure" in read) return ConnectMessage.SawSignIns({ arrived: null, unread: read.failure });
  if ("unread" in read.answer) return ConnectMessage.SawSignIns({ arrived: null, unread: unreadSentence(read.answer.unread) });
  const { registration, use } = read.answer;
  return ConnectMessage.SawSignIns({ arrived: registration === null ? null : { registration, use }, unread: null });
};

export const ConnectDialogNoDeps = Html.component({
  name: "ConnectDialog",
  props: Schema.Struct({ open: Schema.Boolean, elsewhere: Schema.Boolean, waiting: Schema.NullOr(Schema.String) }),
  model: Schema.Struct({
    seen: Schema.NullOr(Seen),
    use: Schema.NullOr(Use),
    unreadUse: Schema.Boolean,
    failure: Schema.NullOr(Schema.String),
    now: Schema.Number,
    connection: Schema.NullOr(Connection),
    armed: Schema.Boolean,
    unfolded: Schema.Boolean,
    copied: Schema.NullOr(Schema.Boolean),
    elsewhere: Schema.Boolean,
    route: Schema.NullOr(RouteShown),
    routeFailure: Schema.NullOr(Schema.String),
    noBrowser: Schema.Boolean,
    noticing: Schema.Boolean,
    unnoticed: Schema.NullOr(Schema.String),
    arrived: Schema.NullOr(Arrived),
    halted: Halted,
  }),
  message: ConnectMessage,
  events: ConnectEvents,
}).make({
  init: () => ({ seen: null, use: null, unreadUse: false, failure: null, now: 0, connection: null, armed: false, unfolded: false, copied: null, halted: {}, ...unasked }),
  update: ($, message) => {
    const elsewhere = $.props.elsewhere || $.model.elsewhere;
    return ConnectMessage.match(message, {
      Looked: ({ seen, use, unreadUse, at }) => $.evolve({ seen, use, unreadUse, failure: null, now: at }),
      Failed: ({ failure, at }) => $.evolve({ failure, now: at }),
      Changed: ({ connection }) => $.evolve({ connection, armed: false, ...(elsewhere ? {} : { unfolded: false, copied: null }) }),
      Armed: () => $.evolve({ armed: true }),
      ClickedConnect: ({ client, confirmed }) => $.evolve({}).run(ConnectAssistant.make({ client, confirmed, profile: null }).pipe(Command.asNoop)),
      ReadRoute: ({ shown }) => $.evolve({ route: shown, routeFailure: null, noticing: $.model.noticing || (elsewhere && shown.state === "ready"), ...(shown.address === $.model.route?.address ? {} : { copied: null }) }),
      FailedRoute: ({ failure }) => $.evolve({ routeFailure: failure }),
      ClickedSetUp: () => $.evolve({ elsewhere: true, noticing: $.model.route?.state === "ready", unfolded: false, copied: null }).run(ForgetConnection.make().pipe(Command.asNoop)),
      ToggledNoBrowser: ({ checked }) => $.evolve({ noBrowser: checked, copied: null }),
      SawSignIns: ({ arrived, unread }) => $.evolve({ arrived, unnoticed: unread }),
      ToggledText: () => $.evolve({ unfolded: !$.model.unfolded }),
      ClickedOpenAgain: () => $.evolve({}).run(HandBundle.make().pipe(Command.asNoop)),
      ClickedShowFile: () => $.evolve({}).run(ShowBundle.make().pipe(Command.asNoop)),
      ClickedCopy: ({ text }) => $.evolve({ copied: null }).run(CopyText.make({ text }).pipe(Command.map((done) => ConnectMessage.Copied({ done })))),
      Copied: ({ done }) => $.evolve({ copied: done, unfolded: $.model.unfolded || !done }),
      SawHalts: ({ halted }) => $.evolve({ halted }),
      RequestedClose: () => $.emit(ConnectEvents.Dismissed()),
      Closed: () => {
        const closed = $.evolve({ ...unasked, ...(elsewhere ? { unfolded: false, copied: null } : {}) }).emit(ConnectEvents.Closed());
        return elsewhere ? closed : closed.run(ForgetConnection.make().pipe(Command.asNoop));
      },
    });
  },
  subscriptions: ({ props, model: { connection, armed, noticing, arrived, ...model } }) => {
    const { open } = props;
    const elsewhere = props.elsewhere || model.elsewhere;
    const asks = open && !armed && connection?.step === "stopped" && questionIn(connection) !== undefined;
    const profile = connection?.step === "answered" ? connection.profile : null;
    return [
      Subscription.make("halts", Stream.map(halted, (halted) => ConnectMessage.SawHalts({ halted }))),
      Subscription.make("connection", Stream.map(connectionChanges, (connection) => ConnectMessage.Changed({ connection }))),
      ...(asks ? [Subscription.make("arm", Stream.fromEffect(Effect.as(Effect.sleep(untilArmed), ConnectMessage.Armed())))] : []),
      ...(open && arrived === null ? [Subscription.make("route", Stream.map(routeReadsAside, (read) => ("failure" in read ? ConnectMessage.FailedRoute({ failure: read.failure }) : ConnectMessage.ReadRoute({ shown: read.answer }))))] : []),
      ...(open && noticing && arrived === null ? [Subscription.make("sign-ins", Stream.map(signInsFromNow, sawSignIns))] : []),
      ...(open && !elsewhere ? [Subscription.make(`look ${profile ?? ""}`, rereading(look(profile), places.assistants, often).pipe(Stream.map((read) => ("failure" in read ? ConnectMessage.Failed(read) : ConnectMessage.Looked({ ...read.answer, at: read.at })))))] : []),
    ];
  },
  view: (h, model) => {
    const { connection, seen, use, armed, copied, unfolded, route, noBrowser, arrived } = model;
    const elsewhere = h.props.elsewhere || model.elsewhere;
    const screen = screenOf(connection, seen, model.now);
    const running = connection?.step === "connecting";
    const rowOf = (row: Row) => {
      const { program: shown, client } = row;
      const free = row.state !== "refused";
      const text = h.span.class("flex min-w-0 grow flex-col").children(
        h.span.class(cn("truncate text-sm leading-5 font-medium", !free && "text-muted-foreground")).children(shown.name),
        h.span.class("text-muted-foreground text-xs leading-4 text-pretty").children(free ? shown.about : shown.refusal),
      );
      const logo = ProgramLogo(h, { id: client }, { ...small, ...(free ? {} : { logo: "size-4 bg-ring" }) });
      const item = h.li.key(shown.id);
      if (row.state === "connected")
        return item.children(
          h.a
            .class("hover:bg-muted/50 flex min-h-14 items-center gap-3 px-3 py-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset")
            .attr("href", AppRoute.Assistant.href({ params: { id: row.profile } }))
            .children(logo, text, h.span.class("text-muted-foreground shrink-0 text-sm leading-5").children(copy.connected), Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4 shrink-0" })),
        );
      const label = running && connection.client === client ? copy.connecting : copy.connect;
      return item.class("flex min-h-14 items-center gap-3 px-3 py-2").children(
        logo,
        text,
        free
          ? Button(h, { variant: "outline", size: "sm", class: "shrink-0", props: { disabled: running, focusableWhenDisabled: true }, onPress: ConnectMessage.ClickedConnect({ client, confirmed: null }) })
              .attr("aria-label", `${label} ${shown.name}`)
              .children(label)
          : null,
      );
    };
    const section = (id: string, name: string) => h.section.key(id).class("flex flex-col gap-2").attr("aria-labelledby", id).children(h.h3.attr("id", id).class("text-muted-foreground text-xs leading-4 font-medium").children(name));
    const list = () => h.ul.attr("role", "list").class(card);
    const elsewhereRow = (offered: boolean) => {
      const { name } = programOf(elsewhereProgram);
      return h.li.class("flex min-h-14 items-center gap-3 px-3 py-2").children(
        ProgramLogo(h, { id: elsewhereProgram }, { ...small, ...(offered ? {} : { logo: "size-4 bg-ring" }) }),
        h.span.class("flex min-w-0 grow flex-col").children(
          h.span.class(cn("truncate text-sm leading-5 font-medium", !offered && "text-muted-foreground")).children(name),
          h.span.class("text-muted-foreground text-xs leading-4 text-pretty").children(offered ? copy.overNetwork : copy.unmeasured),
        ),
        offered
          ? Button(h, { variant: "outline", size: "sm", class: "shrink-0", props: { disabled: running, focusableWhenDisabled: true }, onPress: ConnectMessage.ClickedSetUp() })
              .attr("aria-label", copy.setUpElsewhere(name))
              .children(copy.setUp)
          : null,
      );
    };
    const framed = (dialog: DialogParts, parts: Pick<DialogFrame<typeof ConnectMessage.Type>, "label" | "logo" | "footer">, ...children: DialogChildren<typeof ConnectMessage.Type>) =>
      DialogContent(h, dialog, { closeLabel: copy.close, below: "12rem", class: "max-w-[min(28rem,calc(100%-2rem))]", ...parts }, ...children);
    const choose = (dialog: DialogParts) => {
      const rows = seen === null ? [] : rowsIn(seen);
      const refusal = refusalIn(connection);
      const failure = model.failure ?? model.routeFailure;
      const install = seen !== null && rows.every(({ state }) => state === "refused") ? h.p.key("install").class("text-muted-foreground text-sm leading-5").children(copy.installFirst(offeredPrograms.map(({ name }) => name))) : null;
      const shows = seen !== null || (route !== null && model.failure !== null);
      return framed(
        dialog,
        { label: copy.title },
        header(h, dialog, copy.title, copy.about, { class: "pr-8" }),
        !shows ? null : rows.length > 0 ? section("found-assistants", copy.found).children(list().children(rows.map(rowOf))) : seen === null ? null : statusLine(h, copy.none),
        shows ? install : null,
        !shows || route === null ? null : section("elsewhere-assistants", copy.elsewhere).children(list().children(elsewhereRow(route.state !== "unmeasured"))),
        refusal === null ? null : failureLine(h, refusal).onMount(ComeIntoView()),
        waitingOrFailure(h, { loaded: seen !== null, waiting: h.props.waiting, failure })?.onMount(ComeIntoView()) ?? null,
      );
    };
    const arrival = (dialog: DialogParts, { registration, use: reach }: typeof Arrived.Type) => {
      const about = reach === null ? null : !reach.hasAccounts ? copy.accountNext : canAsk(reach) ? copy.nowAsk(siteIn(reach)) : null;
      return framed(
        dialog,
        { label: registration.name, logo: NeutralLogo(h), footer: DialogFooter(h, { apart: true }).children(LeaveButton(h, dialog, copy.done)) },
        header(h, dialog, h.span.children(quoted(h, registration.name), copy.signedIn), about, { class: "leading-5 wrap-anywhere" }),
        reach?.hasAccounts === true ? useBox(h, "It", AppRoute.Registration.href({ params: { registration: registration.clientId } }), reach, { halted: model.halted }) : null,
      );
    };
    const there = route === null ? null : elsewhereStep(route, thisDevice);
    const setUp = (dialog: DialogParts) => {
      if (arrived !== null) return arrival(dialog, arrived);
      const text = there?.kind === "ready" ? elsewhereText(there.address, noBrowser) : null;
      return framed(
        dialog,
        {
          label: copy.stepElsewhere,
          logo: program(h, elsewhereProgram),
          footer: DialogFooter(h, { apart: true }).children(
            LeaveButton(h, dialog, copy.cancel),
            text !== null
              ? CopyTextButton(h, { copied, onCopy: ConnectMessage.ClickedCopy({ text }) })
              : there === null
                ? null
                : h.a.key("network").class(buttonVariants({ size: "sm" })).attr("href", AppRoute.PrivateNetwork.href()).children(copy.openNetwork),
          ),
        },
        there?.kind === "closed" ? header(h, dialog, there.title, there.text) : header(h, dialog, copy.stepElsewhere, `${copy.pasteElsewhere} ${copy.notices}`),
        text === null
          ? null
          : h.div.key("commands").class("flex min-h-0 flex-col gap-3").children(
              TextBox(h, { text, unfolded, onToggle: ConnectMessage.ToggledText() }),
              h.div.class("flex items-start gap-3 rounded-[10px] border px-3 py-2.5").children(
                Checkbox(h, { key: "no-browser", props: { id: "no-browser", checked: noBrowser }, describedBy: noBrowser ? "no-browser-help" : undefined, onToggle: ({ checked }) => ConnectMessage.ToggledNoBrowser({ checked }) }),
                h.div.class("flex min-w-0 grow flex-col gap-1").children(
                  h.label.attr("for", "no-browser").class("text-sm leading-4").children(copy.noBrowser),
                  noBrowser ? h.p.attr("id", "no-browser-help").class("text-muted-foreground text-xs leading-4 text-pretty").children(copy.withoutBrowser) : null,
                ),
              ),
            ),
        text === null ? null : copyLine(h, copied),
        there?.kind !== "ready" || model.unnoticed === null || model.unnoticed === model.routeFailure ? null : statusLine(h, model.unnoticed).onMount(ComeIntoView()),
        waitingOrFailure(h, { loaded: route !== null, waiting: h.props.waiting, failure: model.routeFailure })?.onMount(ComeIntoView()) ?? null,
      );
    };
    const ask = (dialog: DialogParts, { client, question, running }: Extract<Screen, { readonly kind: "ask" }>) => {
      const names = question.returning.map((id) => nameOf({ id }));
      const title = copy.ask([programOf(client).name, ...names]);
      return framed(
        dialog,
        {
          label: title,
          logo: program(h, client),
          footer: DialogFooter(h, { apart: true }).children(
            LeaveButton(h, dialog, copy.cancel),
            Button(h, { size: "sm", props: { disabled: running || !armed, focusableWhenDisabled: true }, onPress: ConnectMessage.ClickedConnect({ client, confirmed: question }) }).children(running ? copy.connecting : copy.connect),
          ),
        },
        header(h, dialog, title, copy.shared(names, question.unread.length > 0)),
      );
    };
    const step = (dialog: DialogParts, { answer: { client, result } }: Extract<Screen, { readonly kind: "step" }>) => {
      const text = textOf(result.step);
      const title = copy.step(programOf(client).name);
      return framed(
        dialog,
        {
          label: title,
          logo: program(h, client),
          footer: DialogFooter(h, { apart: true }).children(LeaveButton(h, dialog, copy.cancel), CopyTextButton(h, { copied, onCopy: ConnectMessage.ClickedCopy({ text }) })),
        },
        header(h, dialog, title, `${wayOf(result)} ${copy.notices}`),
        TextBox(h, { text, unfolded, onToggle: ConnectMessage.ToggledText() }),
        ...sideEffects(result).map((line) => statusLine(h, line)),
        copyLine(h, copied),
      );
    };
    const install = (dialog: DialogParts, { answer: { client, result, handed } }: Extract<Screen, { readonly kind: "step" }>) => {
      const { name } = programOf(client);
      const steps = h.ol.key("steps").class("text-muted-foreground flex list-decimal flex-col gap-1 pl-5 text-sm leading-5 text-pretty").children(copy.steps(name).map((text) => h.li.key(text).children(text)));
      const listed = handed !== true || unfolded;
      return framed(
        dialog,
        {
          label: copy.install(name),
          logo: program(h, client),
          footer: DialogFooter(h, { apart: true }).children(
            LeaveButton(h, dialog, copy.cancel),
            Button(h, { size: "sm", onPress: listed ? ConnectMessage.ClickedShowFile() : ConnectMessage.ClickedOpenAgain() }).children(listed ? copy.showFile : copy.openAgain),
          ),
        },
        header(h, dialog, copy.install(name), `${handed === true ? copy.asks(name) : copy.unopened(name)} ${copy.notices}`),
        handed === true ? FoldBox(h, { name: copy.silentApp(name), unfolded, onToggle: ConnectMessage.ToggledText() }, h.div.class("px-3 py-2.5").children(steps)) : steps,
        ...sideEffects(result).map((line) => statusLine(h, line)),
      );
    };
    const outcome = (dialog: DialogParts, { kind, answer: { client, profile, result }, silent }: Extract<Screen, { readonly kind: "added" | "opened" | "read" }>) => {
      const { name } = programOf(client);
      const asksNow = canAsk(use) ? copy.nowAsk(siteIn(use)) : null;
      const about = {
        added: isExtension(result) ? asksNow : [copy.reopen(client === "codex-desktop" ? "ChatGPT" : name), ...(canAsk(use) ? [copy.thenAsk(siteIn(use))] : [])].join(" "),
        opened: asksNow,
        read: copy.readAbout,
      };
      return framed(
        dialog,
        { label: copy[kind](name), logo: program(h, client), footer: DialogFooter(h, { apart: true }).children(LeaveButton(h, dialog, copy.done)) },
        header(h, dialog, copy[kind](name), about[kind]),
        useBox(h, name, AppRoute.Assistant.href({ params: { id: profile } }), use, { halted: model.halted, unread: model.unreadUse || model.failure !== null }),
        ...sideEffects(result).map((line) => statusLine(h, line)),
        silent ? statusLine(h, copy.silent(name, client)) : null,
      );
    };
    const content = (dialog: DialogParts) => {
      if (elsewhere) return setUp(dialog);
      switch (screen.kind) {
        case "choose":
          return choose(dialog);
        case "ask":
          return ask(dialog, screen);
        case "step":
          return isExtension(screen.answer.result) ? install(dialog, screen) : step(dialog, screen);
        case "added":
        case "opened":
        case "read":
          return outcome(dialog, screen);
      }
    };
    return Dialog(h, {
      key: "connect",
      open: h.props.open,
      onClose: ConnectMessage.RequestedClose(),
      onClosed: ConnectMessage.Closed(),
      view: (dialog) => h.div.class("contents").children(content(dialog)),
    });
  },
});

export const ConnectDialog = ConnectDialogNoDeps.pipe(Component.provide([ConnectAssistant.layer, CopyText.layer, ForgetConnection.layer, HandBundle.layer, ShowBundle.layer]));
