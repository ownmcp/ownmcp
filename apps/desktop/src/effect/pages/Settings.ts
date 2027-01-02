import { RouteState } from "@ownmcp.dev/contracts/tailscale";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { mac, windows } from "$lib/platform.ts";
import { answered, observed, recoveryRow, type Restart } from "$lib/recovery.ts";
import { readings } from "$lib/setting.ts";
import { engine, enginePhases, engineStates, installUpdate, restartEngine, retryUpdate, updates } from "$lib/shell.ts";
import { desktopCopy } from "../access/copy.ts";
import { known as knowns } from "../accounts.ts";
import { failureText, places } from "../catalog.ts";
import { Known } from "../connecting.ts";
import { integrationCopy, lastCheck, newerOf } from "../integration-copy.ts";
import { detailsCopy, networkCopy, titleOf } from "../private-network.ts";
import { routeReads } from "../private-network-run.ts";
import { AppRoute } from "../routes.ts";
import { CheckIntegrations, reachNewest } from "../sign-in.ts";
import { storageCopy } from "../storage.ts";
import { Button } from "../ui/button.ts";
import { Icon } from "../ui/icon.ts";
import { ChevronRightIcon, RotateCwIcon } from "../ui/icons.ts";
import { Label } from "../ui/label.ts";
import { Switch } from "../ui/switch.ts";
import { anew, begun, Reach, replied, Reply, untried } from "../places.ts";
import { updateRow, type UpdateRow, UpdatesSeen } from "../updates.ts";
import { WayButtons } from "../ways.ts";

const EngineState = Schema.Struct({ phase: Schema.String, since: Schema.Number, episode: Schema.Number, version: Schema.String });

const RestartState = Schema.Struct({ pending: Schema.optionalKey(Schema.Number), refused: Schema.optionalKey(Schema.Number) });

const Checks = Schema.Struct({ registry: Known.fields.registry, sites: Known.fields.sites, runs: Schema.Boolean, now: Schema.Number });

const Wanted = Schema.Literals(["install", "again"]);

const Kept = Schema.Struct({ autostart: Schema.Boolean, updates: Schema.Boolean });

const Setting = Schema.Literals(["autostart", "updates"]);

const Change = { setting: Setting, on: Schema.Boolean };

const SettingsMessage = UiSchema.TaggedEnum({
  ChangedEngine: { state: EngineState },
  SawUpdates: { shown: UpdatesSeen, held: Schema.Boolean, now: Schema.Number },
  ClickedUpdate: { wanted: Wanted },
  AnsweredUpdate: { accepted: Schema.Boolean },
  ClickedNewest: {},
  ReachedNewest: { reply: Reply },
  Focused: {},
  ReadSettings: { kept: Kept },
  FailedRead: { failure: Schema.String },
  Toggled: Change,
  Changed: Change,
  FailedChange: { setting: Setting, failure: Schema.String },
  ClickedRestart: { episode: Schema.Number },
  AnsweredRestart: { episode: Schema.Number, accepted: Schema.Boolean },
  SawChecks: { checks: Checks },
  SawRoute: { state: Schema.NullOr(RouteState) },
  ClickedCheck: {},
  ClickedSitesNewest: {},
  ReachedSitesNewest: { reply: Reply },
});

const read = Effect.scoped(
  Effect.flatMap(engine, (client) =>
    Effect.map(client["settings show"]({}), ({ autostart, updates }) => ({ autostart, updates })),
  ),
);

const placeOf = { autostart: places.openAtLogin, updates: places.updateAutomatically } as const;

class ChangeSetting extends Command.Service<ChangeSetting>()("ownmcp/ChangeSetting", {
  args: Change,
  success: SettingsMessage,
}) {
  static readonly layer = this.toLayer(({ setting, on }) =>
    Effect.scoped(Effect.flatMap(engine, (client) => client["settings set"](setting === "autostart" ? { autostart: on } : { updates: on }))).pipe(
      Effect.match({
        onFailure: (error) => SettingsMessage.FailedChange({ setting, failure: failureText(error, placeOf[setting]) }),
        onSuccess: (kept) => SettingsMessage.Changed({ setting, on: kept[setting] }),
      }),
    ),
  );
}

class RestartEngine extends Command.Service<RestartEngine>()("ownmcp/RestartEngine", {
  args: { episode: Schema.Number },
  success: SettingsMessage,
}) {
  static readonly layer = this.toLayer(({ episode }) =>
    Effect.promise(() =>
      restartEngine(episode).then(
        () => true,
        () => false,
      ),
    ).pipe(Effect.map((accepted) => SettingsMessage.AnsweredRestart({ episode, accepted }))),
  );
}

class ActOnUpdate extends Command.Service<ActOnUpdate>()("ownmcp/ActOnUpdate", {
  args: { wanted: Wanted },
  success: SettingsMessage,
}) {
  static readonly layer = this.toLayer(({ wanted }) =>
    Effect.promise(() =>
      (wanted === "install" ? installUpdate() : retryUpdate()).then(
        () => true,
        () => false,
      ),
    ).pipe(Effect.map((accepted) => SettingsMessage.AnsweredUpdate({ accepted }))),
  );
}

const VersionRow = Html.ref("Settings.version", "div");

const holdsUpdate = () => document.activeElement?.closest("[data-part=update]") != null;

const waits = mac ? "OwnMCP starts with your Mac and waits in the menu bar" : "OwnMCP starts when you sign in and waits in the system tray";

const updatesText = mac || windows ? "OwnMCP and integrations. OwnMCP restarts itself when idle." : "Integrations only. You install a new OwnMCP yourself.";

const toRestart = (restart: Restart): typeof RestartState.Type => ({
  ...(restart.pending === undefined ? {} : { pending: restart.pending }),
  ...(restart.refused === undefined ? {} : { refused: restart.refused }),
});

const row = <Msg>(h: Html.H<Msg>) => h.div.class("flex h-14 items-center gap-3 px-4");

const linkRow = <Msg>(h: Html.H<Msg>, { href, title, subtitle }: { readonly href: string; readonly title: string; readonly subtitle: string | null }) =>
  h.a.class("flex h-14 items-center gap-3 px-4").attr("href", href).children(
    h.div.class("flex min-w-0 grow flex-col").children(
      h.p.class("truncate text-sm leading-5 font-medium").children(title),
      subtitle === null ? null : h.p.class("text-muted-foreground truncate text-xs leading-4").children(subtitle),
    ),
    Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4 shrink-0" }),
  );

const versionRow = (h: Html.H<typeof SettingsMessage.Type>, { title, text, button, busy }: UpdateRow, { asked, newest }: { readonly asked: boolean; readonly newest: Reach }) => {
  const props = { disabled: busy || asked, focusableWhenDisabled: true };
  return h.div.key("version").ref(VersionRow).attrs({ tabindex: "-1", "data-part": "version" }).class("flex min-h-14 items-center gap-3 px-4 py-2 outline-none").children(
    h.div.class("flex min-w-0 grow flex-col").attr("role", "status").children(
      h.p.class("text-sm leading-5 font-medium text-balance wrap-break-word").children(title),
      text === null ? null : h.p.class("text-muted-foreground text-xs leading-4 text-pretty").children(text),
    ),
    button === null
      ? null
      : h.div.key(button).class("contents").attr("data-part", "update").children(
          button === "install"
            ? Button(h, { size: "sm", props, onPress: SettingsMessage.ClickedUpdate({ wanted: "install" }) }).children(Icon(h, RotateCwIcon), "Restart to update")
            : button === "again"
              ? Button(h, { variant: "outline", size: "sm", props, onPress: SettingsMessage.ClickedUpdate({ wanted: "again" }) }).children("Try again")
              : WayButtons(h, [{ way: "newest", variant: "outline" }], { trying: false, reach: newest, onCheck: SettingsMessage.Focused(), onNewest: SettingsMessage.ClickedNewest() }),
        ),
  );
};

export const SettingsNoDeps = Html.component({
  name: "Settings",
  model: Schema.Struct({
    kept: Schema.NullOr(Kept),
    changing: Schema.Array(Setting),
    updates: Schema.NullOr(UpdatesSeen),
    now: Schema.Number,
    asked: Schema.Boolean,
    newest: Reach,
    failure: Schema.NullOr(Schema.String),
    current: Schema.NullOr(EngineState),
    restart: RestartState,
    checks: Checks,
    route: Schema.NullOr(RouteState),
    sitesNewest: Reach,
  }),
  message: SettingsMessage,
}).make({
  init: () => ({ kept: null, changing: [], updates: null, now: 0, asked: false, newest: untried, failure: null, current: null, restart: {}, checks: { registry: null, sites: null, runs: false, now: 0 }, route: null, sitesNewest: untried }),
  update: ($, message) => {
    const without = (setting: typeof Setting.Type) => $.model.changing.filter((other) => other !== setting);
    return SettingsMessage.match(message, {
      ChangedEngine: ({ state }) => $.evolve({ current: state, restart: toRestart(observed($.model.restart, state)) }),
      SawUpdates: ({ shown, held, now }) => {
        const buttonOf = (seen: typeof UpdatesSeen.Type | null) => (seen === null ? null : updateRow(seen, { now, reached: null }).button);
        const evolved = $.evolve({ updates: shown, now, asked: false, newest: anew($.model.newest) });
        return held && buttonOf(shown) !== buttonOf($.model.updates) ? evolved.run(HtmlCommand.focus(VersionRow, () => SettingsMessage.Focused())) : evolved;
      },
      ClickedUpdate: ({ wanted }) => ($.model.asked ? $ : $.evolve({ asked: true }).run(ActOnUpdate.make({ wanted }))),
      AnsweredUpdate: ({ accepted }) => (accepted ? $ : $.evolve({ asked: false })),
      ClickedNewest: () => ($.model.newest.waits ? $ : $.evolve({ newest: begun($.model.newest) }).run(reachNewest($.model.newest).pipe(Command.map((reply) => SettingsMessage.ReachedNewest({ reply }))))),
      ReachedNewest: ({ reply }) => $.evolve({ newest: replied($.model.newest, reply) }),
      Focused: () => $,
      ReadSettings: ({ kept }) => $.evolve({ kept, failure: null }),
      FailedRead: ({ failure }) => $.evolve({ failure }),
      Toggled: ({ setting, on }) => ($.model.changing.includes(setting) ? $ : $.evolve({ changing: [...$.model.changing, setting] }).run(ChangeSetting.make({ setting, on }))),
      Changed: ({ setting, on }) => {
        const next = $.evolve({ kept: $.model.kept === null ? null : { ...$.model.kept, [setting]: on }, changing: without(setting), failure: null });
        return setting === "updates" && on && newerOf($.model.checks.sites).length > 0 ? next.run(CheckIntegrations.make({}).pipe(Command.asNoop)) : next;
      },
      FailedChange: ({ setting, failure }) => $.evolve({ changing: without(setting), failure }),
      ClickedRestart: ({ episode }) => $.evolve({ restart: { pending: episode } }).run(RestartEngine.make({ episode })),
      AnsweredRestart: ({ episode, accepted }) => $.evolve({ restart: toRestart(answered($.model.restart, episode, accepted)) }),
      SawChecks: ({ checks }) => $.evolve({ checks }),
      SawRoute: ({ state }) => $.evolve({ route: state }),
      ClickedCheck: () => $.evolve({}).run(CheckIntegrations.make({}).pipe(Command.asNoop)),
      ClickedSitesNewest: () => ($.model.sitesNewest.waits ? $ : $.evolve({ sitesNewest: begun($.model.sitesNewest) }).run(reachNewest($.model.sitesNewest).pipe(Command.map((reply) => SettingsMessage.ReachedSitesNewest({ reply }))))),
      ReachedSitesNewest: ({ reply }) => $.evolve({ sitesNewest: replied($.model.sitesNewest, reply) }),
    });
  },
  subscriptions: () => [
    Subscription.make(
      "engine",
      engineStates.pipe(Stream.map((state) => SettingsMessage.ChangedEngine({ state }))),
    ),
    Subscription.make(
      "updates",
      Stream.map(updates, (shown) => SettingsMessage.SawUpdates({ shown, held: holdsUpdate(), now: Date.now() })),
    ),
    Subscription.make(
      "checks",
      Stream.map(knowns, ({ registry, sites, checking }) => SettingsMessage.SawChecks({ checks: { registry, sites, runs: checking, now: Date.now() } })),
    ),
    Subscription.make(
      "route",
      Stream.map(routeReads, (read) => SettingsMessage.SawRoute({ state: "answer" in read ? read.answer.state : null })),
    ),
    Subscription.make(
      "readings",
      readings(enginePhases, read).pipe(
        Stream.map((reading) => ("failure" in reading ? SettingsMessage.FailedRead({ failure: failureText(reading.failure, places.settings) }) : SettingsMessage.ReadSettings({ kept: reading.answer }))),
      ),
    ),
  ],
  view: (h, model) => {
    const recovery = model.current === null ? undefined : recoveryRow(model.current, model.restart);
    const episode = model.current?.episode ?? 0;
    const { registry, sites, runs, now } = model.checks;
    const version = model.updates === null ? null : updateRow(model.updates, { now: model.now, reached: model.newest.reached });
    const last = registry === null ? null : lastCheck(registry, { newer: newerOf(sites), runs, reached: model.sitesNewest.reached, now });
    const switchRow = (setting: typeof Setting.Type, title: string, text: string) =>
      h.div.key(setting).class("flex min-h-14 items-center gap-3 px-4 py-2").children(
        h.div.class("flex min-w-0 grow flex-col").children(
          Label(h, { class: "truncate text-sm leading-5 font-medium" }).attr("for", setting).children(title),
          h.p.class("text-muted-foreground text-xs leading-4 text-pretty").children(text),
        ),
        Switch(h, {
          props: { checked: model.kept?.[setting] ?? false, disabled: model.kept === null || model.current?.phase !== "running", readOnly: model.changing.includes(setting) },
          onToggle: ({ checked }) => SettingsMessage.Toggled({ setting, on: checked }),
          class: "data-readonly:cursor-not-allowed data-readonly:opacity-50",
        }).attr("id", setting),
      );
    return h.div.class("contents").children(
      h.section.class("flex flex-col gap-2").children(
        h.h2.class("text-muted-foreground text-xs leading-4 font-medium").children("This device"),
        h.div.class("bg-background divide-border flex flex-col divide-y overflow-hidden rounded-[10px] border").children(
          switchRow("autostart", "Open at login", waits),
          recovery !== undefined
            ? row(h).children(
                h.div.class("flex min-w-0 grow flex-col").children(
                  h.p.class("truncate text-sm leading-5 font-medium").children(recovery.title),
                  h.p.class("text-muted-foreground truncate text-xs leading-4").children(recovery.sentence),
                ),
                Button(h, { size: "sm", props: { disabled: recovery.action !== "ready", focusableWhenDisabled: true }, onPress: SettingsMessage.ClickedRestart({ episode }) })
                  .attr("data-test", "restart-engine")
                  .children(Icon(h, RotateCwIcon), "Restart engine"),
              )
            : null,
          version === null || (recovery !== undefined && version.names === "installed") ? null : versionRow(h, version, model),
          switchRow("updates", "Update automatically", updatesText),
          linkRow(h, { href: AppRoute.Access.href(), title: desktopCopy.title, subtitle: desktopCopy.subtitle }),
          last === null
            ? null
            : h.div.key("integrations").class("flex min-h-14 items-center gap-3 px-4 py-2").children(
                h.div.class("flex min-w-0 grow flex-col").children(
                  h.p.class("truncate text-sm leading-5 font-medium").children(integrationCopy.settings),
                  h.p.attr("role", "status").class("text-muted-foreground text-xs leading-4 text-pretty").children(last.text),
                ),
                ...WayButtons(h, [{ way: last.way, variant: "outline" }], {
                  trying: last.runs || model.current?.phase !== "running",
                  reach: model.sitesNewest,
                  onCheck: SettingsMessage.ClickedCheck(),
                  onNewest: SettingsMessage.ClickedSitesNewest(),
                }),
              ),
          linkRow(h, { href: AppRoute.Storage.href(), title: storageCopy.title, subtitle: storageCopy.subtitle }),
        ),
      ),
      h.section.class("flex flex-col gap-2").children(
        h.h2.class("text-muted-foreground text-xs leading-4 font-medium").children(networkCopy.group),
        h.div.class("bg-background divide-border flex flex-col divide-y overflow-hidden rounded-[10px] border").children(
          linkRow(h, { href: AppRoute.PrivateNetwork.href(), title: networkCopy.title, subtitle: model.route === null ? null : titleOf(model.route) }),
          linkRow(h, { href: AppRoute.ConnectionDetails.href(), title: detailsCopy.title, subtitle: detailsCopy.subtitle }),
        ),
      ),
      recovery?.failed === true ? h.p.attrs({ role: "alert" }).class("text-destructive text-sm").children("OwnMCP could not restart the engine. Try again.") : null,
      model.failure !== null ? h.p.attrs({ role: "alert" }).class("text-destructive text-sm").children(model.failure) : null,
    );
  },
});

export const Settings = SettingsNoDeps.pipe(Component.provide([ChangeSetting.layer, RestartEngine.layer, ActOnUpdate.layer]));
