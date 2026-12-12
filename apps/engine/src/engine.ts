import { actionCommands } from "@ownmcp/actions/cli";
import { InstallationId, ProfileId } from "@ownmcp/contracts/profile";
import { actions } from "@ownmcp/actions/registry";
import * as BunServices from "@effect/platform-bun/BunServices";
import { layerInstalled as carrierInstalled } from "@ownmcp/mirror/carrier";
import { layerFor } from "@ownmcp/mirror/credential";
import { layerInstalled as unicodeInstalled } from "@ownmcp/mirror/unicode";
import { Cause, ConfigProvider, Console, Duration, Effect, Layer, Logger, Option, Runtime, type Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import { CliConfig, CliError, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";
import { layerActions } from "./actions.ts";
import { ClientConfigurator } from "./clients/configurator.ts";
import { layerClientConfigurator } from "./clients/layer.ts";
import { type AdmissionServices, layerNoAccounts } from "./admission.ts";
import { callEngine } from "./cli.ts";
import { daemon, layerMirror, type MirrorPlace } from "./daemon.ts";
import { dataDirectory, profilesFile } from "./endpoint.ts";
import { probeCarrier, probeStore } from "./probe-store.ts";
import { probeLifecycle } from "./probe-lifecycle.ts";
import { probeSearch } from "./probe-search.ts";
import { probeUnicode } from "./probe-unicode.ts";
import { probeTime } from "./probe-time.ts";
import { doctor } from "./doctor.ts";
import { EngineFenced, UsageError } from "./errors.ts";
import { engineFence, fenceIn } from "./fence-file.ts";
import { DesktopApp } from "./launch.ts";
import { SessionTransport, writeGrace } from "./session.ts";
import { layerProfiles } from "./profiles.ts";
import { recipe } from "./recipe.ts";
import { stdio } from "./shim.ts";
import { ShellControl, SupervisorChannel, supervisorChannel } from "./supervised.ts";
import type { Toolbox } from "./tools.ts";
import { Transport } from "./transport.ts";
import { version } from "./version.ts";

const stderrLogger = Logger.layer([Logger.withConsoleError(Logger.formatSimple)]);

const shownOn = (commandPath: ReadonlyArray<string>) => (commandPath.includes("stdio") ? Console.error : Console.log);

const usageOnStderr = CliOutput.layerPresenter({
  present: (event) =>
    Effect.gen(function* () {
      const formatter = yield* CliOutput.Formatter;
      switch (event._tag) {
        case "InvalidInvocation":
          return yield* Console.error(`${formatter.formatHelpDoc(event.helpDoc)}\n${formatter.formatErrors(event.errors)}`);
        case "Help":
          return yield* (event.reason === "Implicit" ? Console.error : shownOn(event.commandPath))(formatter.formatHelpDoc(event.helpDoc));
        case "Version":
          return yield* Console.log(formatter.formatVersion(event.name, event.version));
      }
    }),
});

const versionFlag = GlobalFlag.Action({
  flag: GlobalFlag.Version.flag,
  run: (_, { command, commandPath, version }) =>
    Effect.gen(function* () {
      const formatter = yield* CliOutput.Formatter;
      yield* shownOn(commandPath)(formatter.formatVersion(command.name, version));
    }),
});

const builtIns = CliConfig.layer({ builtIns: [GlobalFlag.Help, versionFlag] });

type ProductToolbox = Effect.Effect<Toolbox, never, AdmissionServices>;

export const productCommands = actionCommands(actions, callEngine(actions));

type Commands = typeof productCommands;

const probe = Command.make("probe").pipe(Command.withSubcommands([probeTime, probeCarrier, probeStore, probeUnicode, probeSearch, probeLifecycle]));

const probing = () => process.env["OWNMCP_PROBE"] === "1";

const installedMirror = (installation: string): MirrorPlace => ({
  installation,
  services: Layer.mergeAll(layerFor(), carrierInstalled, unicodeInstalled, Reactivity.layer),
});

const daemonServices = (daemonLayer: Layer.Layer<never>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const mirror = layerMirror(installedMirror(yield* dataDirectory));
      return Layer.mergeAll(daemonLayer, layerProfiles(yield* profilesFile), layerActions.pipe(Layer.provideMerge(layerNoAccounts))).pipe(Layer.provideMerge(mirror), Layer.provideMerge(layerClientConfigurator));
    }),
  );

const fenceWait = Duration.seconds(15);

const fenced = Effect.gen(function* () {
  const data = yield* dataDirectory;
  const fence = yield* engineFence(data, fenceWait);
  if (fence._tag === "Held") return yield* new EngineFenced({ fence: fenceIn(data), reason: "another engine or a browser profile reset holds it" });
  if (fence._tag === "Unknown") return yield* new EngineFenced({ fence: fenceIn(data), reason: fence.reason });
});

const reconciled = <E>(fence: Effect.Effect<void, E, Scope.Scope>) => Effect.andThen(fence, Effect.flatMap(ClientConfigurator, Option.match({ onNone: () => Effect.void, onSome: (configurator) => configurator.reconcile })));

const modes = (toolbox: ProductToolbox, grace: number, daemonLayer: Layer.Layer<never>, commands: Commands) =>
  Command.make("ownmcp-engine").pipe(
    Command.withSubcommands([
      Command.make("daemon", { supervised: Flag.Boolean("supervised").pipe(Flag.withDefault(false)) }, ({ supervised }) =>
        Effect.provide(
          supervised
            ? Effect.scoped(Effect.flatMap(supervisorChannel, ({ channel, shell }) => daemon(toolbox, undefined, reconciled(fenced)).pipe(Effect.provideService(SupervisorChannel, channel), Effect.provideService(ShellControl, shell))))
            : daemon(toolbox, undefined, reconciled(fenced)),
          daemonServices(daemonLayer),
        ),
      ),
      Command.make(
        "stdio",
        { profile: Flag.String("client-profile").pipe(Flag.withSchema(ProfileId), Flag.optional), installation: Flag.String("installation").pipe(Flag.withSchema(InstallationId), Flag.optional) },
        ({ profile, installation }) => Effect.scoped(stdio(grace, Option.getOrUndefined(profile), Option.getOrUndefined(installation))),
      ),
      doctor,
      ...(probing() ? [probe] : []),
    ]),
  );

const publicCommand = (commands: Commands) => Command.make("ownmcp").pipe(Command.withSubcommands([...commands, recipe]));

const reported = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))) return Effect.void;
  return Option.match(Cause.findErrorOption(cause), {
    onSome: (error) => Effect.logError(error instanceof Error ? error.message : String(error)),
    onNone: () => Effect.logError(Cause.pretty(cause)),
  });
};

const engineLayer = (grace: number) =>
  Layer.mergeAll(
    BunServices.layer,
    usageOnStderr,
    builtIns,
    ConfigProvider.layer(ConfigProvider.fromEnv()),
    Transport.layer,
    SessionTransport.native(grace),
    DesktopApp.layer.pipe(Layer.provide(BunServices.layer)),
  ).pipe(Layer.provideMerge(stderrLogger));

const program = (toolbox: ProductToolbox, args: readonly string[], grace: number, daemonLayer: Layer.Layer<never>, commands: Commands) =>
  Effect.gen(function* () {
    const [mode, ...rest] = args;
    if (mode === "cli") return yield* Command.runWith(publicCommand(commands), { version })(rest);
    return yield* Command.runWith(modes(toolbox, grace, daemonLayer, commands), { version })(args);
  });

const engine = (toolbox: ProductToolbox, args: readonly string[], grace: number, daemonLayer: Layer.Layer<never>, commands: Commands) =>
  program(toolbox, args, grace, daemonLayer, commands).pipe(
    Effect.catchIf(CliError.isCliError, () => Effect.fail(new UsageError())),
    Effect.tapCause(reported),
    Effect.provide(engineLayer(grace)),
  );

export const runEngine = async (toolbox: ProductToolbox, grace = writeGrace, daemonLayer: Layer.Layer<never> = Layer.empty, commands: Commands = productCommands) => {
  const exit = await Effect.runPromiseExit(engine(toolbox, process.argv.slice(2), grace, daemonLayer, commands));
  Runtime.defaultTeardown(exit, (code) => process.exit(code));
};
