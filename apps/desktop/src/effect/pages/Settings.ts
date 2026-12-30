import { RouteState } from "@ownmcp.dev/contracts/tailscale";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { mac } from "$lib/platform.ts";
import { answered, observed, recoveryRow, type Restart } from "$lib/recovery.ts";
import { readings } from "$lib/setting.ts";
import { engine, enginePhases, engineStates, restartEngine } from "$lib/shell.ts";
import { desktopCopy } from "../access/copy.ts";
import { known as knowns } from "../accounts.ts";
import { failureText, places } from "../catalog.ts";
import { Known } from "../connecting.ts";
import { CopyText } from "../copy.ts";
import { integrationCopy, lastCheck } from "../integration-copy.ts";
import { detailsCopy, networkCopy, titleOf } from "../private-network.ts";
import { routeReads } from "../private-network-run.ts";
import { AppRoute } from "../routes.ts";
import { CheckIntegrations, CopyNewestLink } from "../sign-in.ts";
import { storageCopy } from "../storage.ts";
import { Button } from "../ui/button.ts";
import { Icon } from "../ui/icon.ts";
import { ChevronRightIcon, RotateCwIcon } from "../ui/icons.ts";
import { Label } from "../ui/label.ts";
import { Switch } from "../ui/switch.ts";
import { WayButtons } from "../ways.ts";

const EngineState = Schema.Struct({ phase: Schema.String, since: Schema.Number, episode: Schema.Number, version: Schema.String });

const RestartState = Schema.Struct({ pending: Schema.optionalKey(Schema.Number), refused: Schema.optionalKey(Schema.Number) });

const Checks = Schema.Struct({ registry: Known.fields.registry, runs: Schema.Boolean, now: Schema.Number });

const SettingsMessage = UiSchema.TaggedEnum({
  ChangedEngine: { state: EngineState },
  ReadSettings: { autostart: Schema.Boolean, version: Schema.String },
  FailedRead: { failure: Schema.String },
  ToggledAutostart: { wanted: Schema.Boolean },
  SucceededAutostart: { autostart: Schema.Boolean },
  FailedAutostart: { failure: Schema.String },
  ClickedRestart: { episode: Schema.Number },
  AnsweredRestart: { episode: Schema.Number, accepted: Schema.Boolean },
  SawChecks: { checks: Checks },
  SawRoute: { state: Schema.NullOr(RouteState) },
  ClickedCheck: {},
  ClickedCopy: {},
  Copied: { done: Schema.Boolean },
});

const read = Effect.scoped(
  Effect.flatMap(engine, (client) =>
    Effect.all({ setting: client["settings show"]({}), status: client["status show"]({}) }).pipe(
      Effect.map(({ setting, status }) => ({ autostart: setting.autostart, version: status.version })),
    ),
  ),
);

class SetAutostart extends Command.Service<SetAutostart>()("ownmcp/SetAutostart", {
  args: { wanted: Schema.Boolean },
  success: SettingsMessage,
}) {
  static readonly layer = this.toLayer(({ wanted }) =>
    Effect.scoped(Effect.flatMap(engine, (client) => client["settings set"]({ autostart: wanted }))).pipe(
      Effect.match({
        onFailure: (error) => SettingsMessage.FailedAutostart({ failure: failureText(error, places.openAtLogin) }),
        onSuccess: ({ autostart }) => SettingsMessage.SucceededAutostart({ autostart }),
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

const waits = mac ? "OwnMCP starts with your Mac and waits in the menu bar" : "OwnMCP starts when you sign in and waits in the system tray";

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

export const SettingsNoDeps = Html.component({
  name: "Settings",
  model: Schema.Struct({
    autostart: Schema.NullOr(Schema.Boolean),
    version: Schema.NullOr(Schema.String),
    failure: Schema.NullOr(Schema.String),
    pending: Schema.Boolean,
    current: Schema.NullOr(EngineState),
    restart: RestartState,
    checks: Checks,
    route: Schema.NullOr(RouteState),
    copied: Schema.NullOr(Schema.Boolean),
  }),
  message: SettingsMessage,
}).make({
  init: () => ({ autostart: null, version: null, failure: null, pending: false, current: null, restart: {}, checks: { registry: null, runs: false, now: 0 }, route: null, copied: null }),
  update: ($, message) =>
    SettingsMessage.match(message, {
      ChangedEngine: ({ state }) => $.evolve({ current: state, restart: toRestart(observed($.model.restart, state)) }),
      ReadSettings: ({ autostart, version }) => $.evolve({ autostart, version, failure: null }),
      FailedRead: ({ failure }) => $.evolve({ failure }),
      ToggledAutostart: ({ wanted }) => $.evolve({ pending: true }).run(SetAutostart.make({ wanted })),
      SucceededAutostart: ({ autostart }) => $.evolve({ autostart, pending: false, failure: null }),
      FailedAutostart: ({ failure }) => $.evolve({ pending: false, failure }),
      ClickedRestart: ({ episode }) => $.evolve({ restart: { pending: episode } }).run(RestartEngine.make({ episode })),
      AnsweredRestart: ({ episode, accepted }) => $.evolve({ restart: toRestart(answered($.model.restart, episode, accepted)) }),
      SawChecks: ({ checks }) => $.evolve({ checks }),
      SawRoute: ({ state }) => $.evolve({ route: state }),
      ClickedCheck: () => $.evolve({}).run(CheckIntegrations.make({ starts: null }).pipe(Command.asNoop)),
      ClickedCopy: () => $.evolve({ copied: null }).run(CopyNewestLink.pipe(Command.map((done) => SettingsMessage.Copied({ done })))),
      Copied: ({ done }) => $.evolve({ copied: done }),
    }),
  subscriptions: () => [
    Subscription.make(
      "engine",
      engineStates.pipe(Stream.map((state) => SettingsMessage.ChangedEngine({ state }))),
    ),
    Subscription.make(
      "checks",
      Stream.map(knowns, ({ registry, checking }) => SettingsMessage.SawChecks({ checks: { registry, runs: checking !== null, now: Date.now() } })),
    ),
    Subscription.make(
      "route",
      Stream.map(routeReads, (read) => SettingsMessage.SawRoute({ state: "answer" in read ? read.answer.state : null })),
    ),
    Subscription.make(
      "readings",
      readings(enginePhases, read).pipe(
        Stream.map((reading) => ("failure" in reading ? SettingsMessage.FailedRead({ failure: failureText(reading.failure, places.settings) }) : SettingsMessage.ReadSettings(reading.answer))),
      ),
    ),
  ],
  view: (h, model) => {
    const recovery = model.current === null ? undefined : recoveryRow(model.current, model.restart);
    const episode = model.current?.episode ?? 0;
    const { registry, runs, now } = model.checks;
    const last = registry === null ? null : lastCheck(registry, { runs, copied: model.copied, now });
    return h.div.class("contents").children(
      h.section.class("flex flex-col gap-2").children(
        h.h2.class("text-muted-foreground text-xs leading-4 font-medium").children("This device"),
        h.div.class("bg-background divide-border flex flex-col divide-y overflow-hidden rounded-[10px] border").children(
          row(h).children(
            h.div.class("flex min-w-0 grow flex-col").children(
              Label(h, { class: "truncate text-sm leading-5 font-medium" }).attr("for", "autostart").children("Open at login"),
              h.p.class("text-muted-foreground truncate text-xs leading-4").children(waits),
            ),
            Switch(h, {
              props: { checked: model.autostart ?? false, disabled: model.autostart === null || model.pending || model.current?.phase !== "running" },
              onToggle: ({ checked }) => SettingsMessage.ToggledAutostart({ wanted: checked }),
            }).attr("id", "autostart"),
          ),
          linkRow(h, { href: AppRoute.Access.href(), title: desktopCopy.title, subtitle: desktopCopy.subtitle }),
          linkRow(h, { href: AppRoute.Storage.href(), title: storageCopy.title, subtitle: storageCopy.subtitle }),
          last === null
            ? null
            : h.div.key("integrations").class("flex min-h-14 items-center gap-3 px-4 py-2").children(
                h.div.class("flex min-w-0 grow flex-col").children(
                  h.p.class("truncate text-sm leading-5 font-medium").children(integrationCopy.settings),
                  h.p.attr("role", "status").class("text-muted-foreground text-xs leading-4 text-pretty").children(last.text),
                ),
                ...WayButtons(h, [{ way: last.way, variant: "outline" }], {
                  trying: last.runs || model.current?.phase !== "running",
                  copied: model.copied,
                  onCheck: SettingsMessage.ClickedCheck(),
                  onCopy: SettingsMessage.ClickedCopy(),
                  class: "h-7 rounded-lg px-2.5",
                }),
              ),
          recovery !== undefined
            ? row(h).children(
                h.div.class("flex min-w-0 grow flex-col").children(
                  h.p.class("truncate text-sm leading-5 font-medium").children(recovery.title),
                  h.p.class("text-muted-foreground truncate text-xs leading-4").children(recovery.sentence),
                ),
                Button(h, { class: "h-7 gap-1.5 rounded-lg px-2.5", props: { disabled: recovery.action !== "ready" }, onPress: SettingsMessage.ClickedRestart({ episode }) })
                  .attr("data-test", "restart-engine")
                  .children(Icon(h, RotateCwIcon), "Restart engine"),
              )
            : model.version !== null
              ? row(h).children(h.p.class("truncate text-sm leading-5 font-medium").children(`OwnMCP ${model.version}`))
              : null,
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

export const Settings = SettingsNoDeps.pipe(Component.provide([SetAutostart.layer, RestartEngine.layer, CopyText.layer]));
