import { type Connected, ConnectRequest } from "@ownmcp.dev/actions/clients";
import { accessBack, affected, observations } from "@ownmcp.dev/actions/reports";
import { ClosedProfile } from "@ownmcp.dev/contracts/profile";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { mac } from "$lib/platform.ts";
import { engine } from "$lib/shell.ts";
import { wordOf } from "./account-state.ts";
import { type LocalClientId, nameOf, offeredPrograms, programOf } from "./assistant-programs.ts";
import { SiteLogo, Use, useOf } from "./assistant-sites.ts";
import { connecting, failureText, places } from "./catalog.ts";
import { ConnectAssistant, Connection, connectionChanges, ForgetConnection, HandBundle, isExtension, ShowBundle } from "./assistant-connect-run.ts";
import { questionIn, type Row, rowsIn, type Screen, screenOf, Seen } from "./assistant-connect-screen.ts";
import { allOf, anyOf, card, copyLine, CopyTextButton, FoldBox, header, link, linkBox, statusLine, TextBox, textOf, untilArmed } from "./assistant-dialog.ts";
import { CopyText } from "./copy.ts";
import { ProgramLogo } from "./logo.ts";
import { failureLine, waitingOrFailure } from "./pages/lines.ts";
import { rereading } from "./pages/reads.ts";
import { AppRoute } from "./routes.ts";
import { Button } from "./ui/button.ts";
import { Dialog, DialogBody, DialogContent, DialogFooter, type DialogParts } from "./ui/dialog.ts";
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
  noAccount: (name: string) => `Add an account first, then ${name} can use it.`,
  addAccount: "Add account",
  noAccess: (name: string) => `${name} cannot use any account yet.`,
  chooseAccounts: "Choose accounts",
  unreadable: (file: string) => `OwnMCP cannot read ${file} any more. Repair it in an editor, then select "Connect" again.`,
  unfinished: (file: string, seen: string) => `The last change of ${file} did not finish. ${seen} Select "Connect" again.`,
  unsupported: (name: string, build: string) => `${name} ${build} cannot use OwnMCP yet. Update it, then select "Connect" again.`,
  cancel: "Cancel",
  done: "Done",
  close: "Close",
};

export const often = 5_000;

const ConnectMessage = UiSchema.TaggedEnum({
  Looked: { seen: Seen, use: Schema.NullOr(Use), at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String), at: Schema.Number },
  Changed: { connection: Schema.NullOr(Connection) },
  Armed: {},
  ClickedConnect: { client: ConnectRequest.fields.client, confirmed: Schema.NullOr(ClosedProfile) },
  ToggledText: {},
  ClickedOpenAgain: {},
  ClickedShowFile: {},
  ClickedCopy: { text: Schema.String },
  Copied: { done: Schema.Boolean },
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
    const use = profile === null ? null : yield* Effect.orElseSucceed(useOf(profile), () => null);
    return { seen, use };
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

const wayOf = ({ step: { command, key }, reason, destination }: Step) => {
  if (command !== undefined) return copy.paste;
  return reason === "replacement" ? copy.replace(key, destination) : copy.add(destination);
};

const program = <Msg>(h: Html.H<Msg>, client: LocalClientId) => ProgramLogo(h, { id: client });

const small = { tile: "size-8", logo: "size-4" };

const siteIn = (use: Use | null) => (use?.sites.find(({ state }) => state === "active") ?? use?.sites[0])?.label ?? "LinkedIn";

const canAsk = (use: Use | null) => use === null || use.sites.length > 0;

const shownSites = 4;

const useBox = <Msg>(h: Html.H<Msg>, name: string, profile: string, use: Use | null) => {
  const box = linkBox(h).key("use");
  const line = (text: string) => h.p.class("min-w-0 grow text-sm leading-5").children(text);
  const page = AppRoute.Assistant.href({ params: { id: profile } });
  if (use === null) return null;
  if (!use.hasAccounts) return box.children(line(copy.noAccount(name)), link(h, AppRoute.Accounts.href(), copy.addAccount));
  if (use.sites.length === 0) return box.children(line(copy.noAccess(name)), link(h, page, copy.chooseAccounts));
  const more = use.sites.length - shownSites;
  return box.children(
    h.p.class("shrink-0 text-sm leading-5").children(copy.canUse(name)),
    h.span.class("flex min-w-0 grow items-center gap-2").children(
      ...use.sites.slice(0, shownSites).map((site) =>
        h.span.key(site.integration).class("flex").attrs({ role: "img", "aria-label": site.state === "active" ? site.label : `${site.label}, ${wordOf(site.state).toLowerCase()}` }).children(SiteLogo(h, site)),
      ),
      more > 0 ? h.span.class("text-muted-foreground text-sm leading-5 tabular-nums").children(`+${more}`) : null,
    ),
    link(h, page, copy.change),
  );
};

export const ConnectDialogNoDeps = Html.component({
  name: "ConnectDialog",
  props: Schema.Struct({ open: Schema.Boolean, waiting: Schema.NullOr(Schema.String) }),
  model: Schema.Struct({
    seen: Schema.NullOr(Seen),
    use: Schema.NullOr(Use),
    failure: Schema.NullOr(Schema.String),
    now: Schema.Number,
    connection: Schema.NullOr(Connection),
    armed: Schema.Boolean,
    unfolded: Schema.Boolean,
    copied: Schema.NullOr(Schema.Boolean),
  }),
  message: ConnectMessage,
  events: ConnectEvents,
}).make({
  init: () => ({ seen: null, use: null, failure: null, now: 0, connection: null, armed: false, unfolded: false, copied: null }),
  update: ($, message) =>
    ConnectMessage.match(message, {
      Looked: ({ seen, use, at }) => $.evolve({ seen, use, failure: null, now: at }),
      Failed: ({ failure, at }) => $.evolve({ failure, now: at }),
      Changed: ({ connection }) => $.evolve({ connection, armed: false, unfolded: false, copied: null }),
      Armed: () => $.evolve({ armed: true }),
      ClickedConnect: ({ client, confirmed }) => $.evolve({}).run(ConnectAssistant.make({ client, confirmed, profile: null }).pipe(Command.asNoop)),
      ToggledText: () => $.evolve({ unfolded: !$.model.unfolded }),
      ClickedOpenAgain: () => $.evolve({}).run(HandBundle.make().pipe(Command.asNoop)),
      ClickedShowFile: () => $.evolve({}).run(ShowBundle.make().pipe(Command.asNoop)),
      ClickedCopy: ({ text }) => $.evolve({ copied: null }).run(CopyText.make({ text }).pipe(Command.map((done) => ConnectMessage.Copied({ done })))),
      Copied: ({ done }) => $.evolve({ copied: done, unfolded: $.model.unfolded || !done }),
      RequestedClose: () => $.emit(ConnectEvents.Dismissed()),
      Closed: () => $.emit(ConnectEvents.Closed()).run(ForgetConnection.make().pipe(Command.asNoop)),
    }),
  subscriptions: ({ props: { open }, model: { connection, armed } }) => {
    const asks = open && !armed && connection?.step === "stopped" && questionIn(connection) !== undefined;
    const profile = connection?.step === "answered" ? connection.profile : null;
    return [
      Subscription.make("connection", Stream.map(connectionChanges, (connection) => ConnectMessage.Changed({ connection }))),
      ...(asks ? [Subscription.make("arm", Stream.fromEffect(Effect.as(Effect.sleep(untilArmed), ConnectMessage.Armed())))] : []),
      ...(open ? [Subscription.make(`look ${profile ?? ""}`, rereading(look(profile), places.assistants, often).pipe(Stream.map((read) => ("failure" in read ? ConnectMessage.Failed(read) : ConnectMessage.Looked({ ...read.answer, at: read.at })))))] : []),
    ];
  },
  view: (h, model) => {
    const { connection, seen, use, armed, copied, unfolded } = model;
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
    const choose = (dialog: DialogParts) => {
      const rows = seen === null ? [] : rowsIn(seen);
      const refusal = refusalIn(connection);
      return [
        header(h, dialog, copy.title, copy.about, { class: "pr-8" }),
        rows.length === 0
          ? null
          : DialogBody(
              h,
              { key: "found", label: copy.found },
              h.section.class("flex flex-col gap-2").attr("aria-labelledby", "found-assistants").children(h.h3.attr("id", "found-assistants").class("text-muted-foreground text-xs leading-4 font-medium").children(copy.found), h.ul.attr("role", "list").class(card).children(rows.map(rowOf))),
            ),
        seen !== null && rows.length === 0 ? statusLine(h, copy.none) : null,
        seen !== null && rows.every(({ state }) => state === "refused") ? h.p.class("text-muted-foreground text-sm leading-5").children(copy.installFirst(offeredPrograms.map(({ name }) => name))) : null,
        refusal === null ? null : failureLine(h, refusal),
        waitingOrFailure(h, { loaded: seen !== null, waiting: h.props.waiting, failure: model.failure }),
      ];
    };
    const ask = (dialog: DialogParts, { client, question, running }: Extract<Screen, { readonly kind: "ask" }>) => {
      const names = question.returning.map((id) => nameOf({ id }));
      return [
        program(h, client),
        header(h, dialog, copy.ask([programOf(client).name, ...names]), copy.shared(names, question.unread.length > 0)),
        DialogFooter(h).children(
          Button(h, { variant: "outline", size: "sm", element: dialog.close(h.button) }).children(copy.cancel),
          Button(h, { size: "sm", props: { disabled: running || !armed, focusableWhenDisabled: true }, onPress: ConnectMessage.ClickedConnect({ client, confirmed: question }) }).children(running ? copy.connecting : copy.connect),
        ),
      ];
    };
    const step = (dialog: DialogParts, { answer: { client, result } }: Extract<Screen, { readonly kind: "step" }>) => {
      const text = textOf(result.step);
      return [
        program(h, client),
        header(h, dialog, copy.step(programOf(client).name), `${wayOf(result)} ${copy.notices}`),
        TextBox(h, { label: copy.step(programOf(client).name), text, unfolded, onToggle: ConnectMessage.ToggledText() }),
        ...sideEffects(result).map((line) => statusLine(h, line)),
        copyLine(h, copied),
        DialogFooter(h).children(
          Button(h, { variant: "outline", size: "sm", element: dialog.close(h.button) }).children(copy.cancel),
          CopyTextButton(h, { copied, onCopy: ConnectMessage.ClickedCopy({ text }) }),
        ),
      ];
    };
    const install = (dialog: DialogParts, { answer: { client, result, handed } }: Extract<Screen, { readonly kind: "step" }>) => {
      const { name } = programOf(client);
      const steps = h.ol.key("steps").class("text-muted-foreground flex list-decimal flex-col gap-1 pl-5 text-sm leading-5 text-pretty").children(copy.steps(name).map((text) => h.li.key(text).children(text)));
      const listed = handed !== true || unfolded;
      return [
        program(h, client),
        header(h, dialog, copy.install(name), `${handed === true ? copy.asks(name) : copy.unopened(name)} ${copy.notices}`),
        handed === true ? FoldBox(h, { label: copy.silentApp(name), name: copy.silentApp(name), unfolded, onToggle: ConnectMessage.ToggledText() }, h.div.class("px-3 py-2.5").children(steps)) : steps,
        ...sideEffects(result).map((line) => statusLine(h, line)),
        DialogFooter(h).children(
          Button(h, { variant: "outline", size: "sm", element: dialog.close(h.button) }).children(copy.cancel),
          Button(h, { size: "sm", onPress: listed ? ConnectMessage.ClickedShowFile() : ConnectMessage.ClickedOpenAgain() }).children(listed ? copy.showFile : copy.openAgain),
        ),
      ];
    };
    const outcome = (dialog: DialogParts, { kind, answer: { client, profile, result }, silent }: Extract<Screen, { readonly kind: "added" | "opened" | "read" }>) => {
      const { name } = programOf(client);
      const asksNow = canAsk(use) ? copy.nowAsk(siteIn(use)) : null;
      const about = {
        added: isExtension(result) ? asksNow : [copy.reopen(client === "codex-desktop" ? "ChatGPT" : name), ...(canAsk(use) ? [copy.thenAsk(siteIn(use))] : [])].join(" "),
        opened: asksNow,
        read: copy.readAbout,
      };
      return [
        program(h, client),
        header(h, dialog, copy[kind](name), about[kind]),
        useBox(h, name, profile, use),
        ...sideEffects(result).map((line) => statusLine(h, line)),
        silent ? statusLine(h, copy.silent(name, client)) : null,
        DialogFooter(h).children(Button(h, { size: "sm", element: dialog.close(h.button) }).children(copy.done)),
      ];
    };
    const content = (dialog: DialogParts) => {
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
      view: (dialog) => h.div.class("contents").children(DialogContent(h, dialog, { closeLabel: copy.close, class: screen.kind === "choose" ? "max-w-[min(28rem,calc(100%-2rem))]" : undefined }, ...content(dialog))),
    });
  },
});

export const ConnectDialog = ConnectDialogNoDeps.pipe(Component.provide([ConnectAssistant.layer, CopyText.layer, ForgetConnection.layer, HandBundle.layer, ShowBundle.layer]));
