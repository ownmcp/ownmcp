import { actionCommands } from "@ownmcp/actions/cli";
import { ProfileId } from "@ownmcp/contracts/profile";
import { actions } from "@ownmcp/actions/registry";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Cause, ConfigProvider, Console, Effect, Layer, Logger, Option, Runtime, Schema } from "effect";
import { CliConfig, CliError, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";
import { layerActions } from "./actions.ts";
import { callEngine } from "./cli.ts";
import { daemon } from "./daemon.ts";
import { profilesFile } from "./endpoint.ts";
import { doctor } from "./doctor.ts";
import { ClientProfileUnknown, UsageError } from "./errors.ts";
import { DesktopApp } from "./launch.ts";
import { SessionTransport, writeGrace } from "./session.ts";
import { layerProfiles } from "./profiles.ts";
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

export const productCommands = actionCommands(actions, callEngine(actions));

const Listed = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ id: Schema.String })) });

const isListed = Schema.is(Listed);

const known = (profile: string) =>
  Effect.flatMap(Effect.orElseSucceed(Effect.timeout(callEngine(actions)("client list", {}), "10 seconds"), () => undefined), (listed) =>
    isListed(listed) && !listed.profiles.some(({ id }) => id === profile) ? Effect.fail(new ClientProfileUnknown({ profile })) : Effect.void,
  );

type Commands = typeof productCommands;

const modes = (toolbox: Effect.Effect<Toolbox>, grace: number, daemonLayer: Layer.Layer<never>, commands: Commands) =>
  Command.make("ownmcp-engine").pipe(
    Command.withSubcommands([
      Command.make("daemon", { supervised: Flag.Boolean("supervised").pipe(Flag.withDefault(false)) }, ({ supervised }) =>
        Effect.provide(
          supervised ? Effect.scoped(Effect.flatMap(supervisorChannel, ({ channel, shell }) => daemon(toolbox).pipe(Effect.provideService(SupervisorChannel, channel), Effect.provideService(ShellControl, shell)))) : daemon(toolbox),
          Layer.merge(daemonLayer, Layer.unwrap(Effect.map(profilesFile, layerProfiles))),
        ),
      ),
      Command.make("stdio", { profile: Flag.String("client-profile").pipe(Flag.withSchema(ProfileId), Flag.optional) }, ({ profile }) =>
        Effect.scoped(Option.match(profile, { onNone: () => stdio(grace), onSome: (selected) => Effect.andThen(known(selected), stdio(grace, selected)) })),
      ),
      Command.make("doctor", {}, () => doctor),
      Command.make("cli").pipe(Command.withSubcommands(commands)),
    ]),
  );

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
    layerActions,
  ).pipe(Layer.provideMerge(stderrLogger));

const engine = (toolbox: Effect.Effect<Toolbox>, args: readonly string[], grace: number, daemonLayer: Layer.Layer<never>, commands: Commands) =>
  Command.runWith(modes(toolbox, grace, daemonLayer, commands), { version })(args).pipe(
    Effect.catchIf(CliError.isCliError, () => Effect.fail(new UsageError())),
    Effect.tapCause(reported),
    Effect.provide(engineLayer(grace)),
  );

export const runEngine = async (toolbox: Effect.Effect<Toolbox>, grace = writeGrace, daemonLayer: Layer.Layer<never> = Layer.empty, commands: Commands = productCommands) => {
  const exit = await Effect.runPromiseExit(engine(toolbox, process.argv.slice(2), grace, daemonLayer, commands));
  Runtime.defaultTeardown(exit, (code) => process.exit(code));
};
