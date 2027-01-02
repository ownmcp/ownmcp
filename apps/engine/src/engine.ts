import { actionCommands } from "@ownmcp.dev/actions/cli";
import { InstallationId, ProfileId } from "@ownmcp.dev/contracts/profile";
import { actions, nouns } from "@ownmcp.dev/actions/registry";
import { reasonOf, traceOf } from "@ownmcp.dev/core/log";
import type { View } from "@ownmcp.dev/core/tool";
import path from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { layerInstalled as carrierInstalled } from "@ownmcp.dev/mirror/carrier";
import { layerFor } from "@ownmcp.dev/mirror/credential";
import { layerInstalled as unicodeInstalled } from "@ownmcp.dev/mirror/unicode";
import { Cause, ConfigProvider, Console, Duration, Effect, Layer, Logger, Option, Runtime, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { CliConfig, CliError, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";
import { layerAccountTurns } from "./account-lifecycle.ts";
import { layerAccountData } from "./account-data.ts";
import { layerAccountRegistry, layerRegistered } from "./account-registry.ts";
import { AccountSource, layerAccounts, Recipes } from "./accounts.ts";
import { layerActions, platformToolOf } from "./actions.ts";
import type { AdmissionServices } from "./admission.ts";
import { withBridges } from "./bridge/connections.ts";
import { Development } from "./bridge/own-bridges.ts";
import { layerBusy, layerOccupied } from "./busy.ts";
import { type Candidates, layerCandidates } from "./candidates.ts";
import { heldInstallation } from "./clients/installation.ts";
import { layerClientConfigurator } from "./clients/layer.ts";
import { callEngine, pastOpening } from "./cli.ts";
import { layerCompanions } from "./companion.ts";
import { companionOrigin } from "./companion-origin.ts";
import { layerConnects } from "./connect.ts";
import { Broken, daemonWith, type MirrorPlace, type OwnInstallation, type RouteDriver, stores } from "./daemon.ts";
import { layerDeviceActivity } from "./device-activity.ts";
import { AccountLease, layerPlatformDispatcher, platformDefinitions } from "./dispatch.ts";
import { dataDirectory, type Endpoint } from "./endpoint.ts";
import { layerEventAuthority } from "./events/authority.ts";
import { callProbe, probeIssuer } from "./probe-issuer.ts";
import { probeCarrier, probeStore } from "./probe-store.ts";
import { probeLifecycle } from "./probe-lifecycle.ts";
import { probeSearch } from "./probe-search.ts";
import { probeUnicode } from "./probe-unicode.ts";
import { probeTime } from "./probe-time.ts";
import { doctor } from "./doctor.ts";
import { EngineFenced, UsageError } from "./errors.ts";
import { layerFeeds } from "./events/feed.ts";
import { engineFence, fenceIn } from "./fence-file.ts";
import { homeFolders } from "./home-folder.ts";
import { DesktopApp } from "./launch.ts";
import { layerChromeLease } from "./lease.ts";
import { keepMemoryOutOfDumps } from "./linux/memory-dumps.ts";
import { lineOf } from "./log.ts";
import { SessionTransport, writeGrace } from "./session.ts";
import { type FenceStore, layerPlatform } from "./platform.ts";
import { layerGrantAuthority } from "./policy.ts";
import { layerProfiles } from "./profiles.ts";
import { layerNeeds } from "./need.ts";
import type { Provider } from "./offered.ts";
import { layerSavedAccounts } from "./saved-accounts.ts";
import { layerSettings } from "./settings.ts";
import { layerPrivateRecipes } from "./private-recipes.ts";
import { layerRecipeChanges, type RecipeFollower } from "./recipe-changes.ts";
import { layerArrivals, layerRegistrations } from "./registrations.ts";
import { recipe } from "./recipe.ts";
import { layerRecipes, type RecipeSource } from "./recipes.ts";
import { followRegistry, layerRegistryRecipes } from "./registry.ts";
import { stdio } from "./shim.ts";
import { withStepValues } from "./step-command.ts";
import { type IssuerStore, layerIssuer } from "./tailscale-route/issuer/issuer.ts";
import { serveDriver } from "./tailscale-route/serve/driver.ts";
import { layerRouteSwitch, type RouteDriven } from "./tailscale-route/serve/switch.ts";
import { underSupervisor } from "./supervised.ts";
import { system } from "./system.ts";
import { escapingConsole } from "./terminal.ts";
import type { Toolbox } from "./tools.ts";
import { Transport } from "./transport.ts";
import { version } from "./version.ts";
import { recipeOfView } from "./views.ts";

const engineLog = Logger.make<unknown, string>((options) =>
  Logger.formatSimple.log({
    ...options,
    message: [...[options.message].flat().map((part) => (typeof part === "string" ? part : traceOf(part))), ...options.cause.reasons.map(reasonOf)],
    cause: Cause.empty,
  }),
);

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

export const productCommands = actionCommands(actions, pastOpening(withStepValues(callEngine)), nouns);

type Commands = typeof productCommands;

const probing = () => process.env["OWNMCP_PROBE"] === "1";

const installedMirror = (installation: string, credentials = layerFor()): MirrorPlace => {
  const journalServices = Layer.mergeAll(credentials, carrierInstalled, Reactivity.layer);
  return { installation, stores, journalServices, unicode: unicodeInstalled };
};

const fenceWait = Duration.seconds(15);

const fencedAt = (data: string, wait: Duration.Duration) =>
  Effect.gen(function* () {
    const fence = yield* engineFence(data, wait);
    if (fence._tag === "Held") return yield* new EngineFenced({ fence: fenceIn(data), reason: "another engine or a browser profile reset holds it" });
    if (fence._tag === "Unknown") return yield* new EngineFenced({ fence: fenceIn(data), reason: fence.reason });
  });

export type Enrolment = Layer.Layer<AccountSource | Recipes | AccountLease, never, Candidates | FenceStore>;

const registered = (data: string, recipes?: RecipeSource): Enrolment =>
  layerChromeLease(data).pipe(Layer.provideMerge(Layer.merge(layerRegistered, recipes === undefined ? layerRegistryRecipes(data) : layerRecipes(recipes))), Layer.provide(BunServices.layer));

const withPlatformTools = (toolbox: ProductToolbox) =>
  Effect.gen(function* () {
    const held = yield* toolbox;
    const recipes = yield* Recipes;
    const added = new Map<string, Provider>();
    const reported = new Map<string, string>();
    const addNew = Effect.gen(function* () {
      const { tools, refused, taken, refusedViews } = yield* platformDefinitions;
      const warnings = new Map([
        ...refused.map(({ integration, reason }) => [integration, `The recipe of ${integration} ${reason}. Its tools stay off.`] as const),
        ...taken.map(({ integration, tool, holder }) => [`${integration}.${tool}`, `The tool ${tool} of ${integration} stays off, because ${holder} has a tool with this name.`] as const),
        ...refusedViews.map(({ integration, entity, reason }) => [`${integration}/${entity}`, `The view of ${entity} in the recipe of ${integration} does not build: ${reason}. Its tools answer with text.`] as const),
      ]);
      for (const source of reported.keys()) if (!warnings.has(source)) reported.delete(source);
      for (const [source, warning] of warnings) {
        if (reported.get(source) === warning) continue;
        reported.set(source, warning);
        yield* Effect.logWarning(warning);
      }
      const served = new Set(tools.map(({ definition }) => definition.name));
      const removed = [...added.keys()].filter((name) => !served.has(name));
      const fresh = tools.filter(({ provider, definition }) => added.get(definition.name) !== provider);
      if (removed.length === 0 && fresh.length === 0) return;
      for (const name of removed) added.delete(name);
      for (const { provider, definition } of fresh) added.set(definition.name, provider);
      yield* held.change({ added: yield* Effect.forEach(fresh, ({ definition }) => platformToolOf(definition)), removed });
    });
    yield* addNew;
    yield* Effect.forkScoped(Stream.runForEach(Stream.merge((yield* AccountSource).changes, recipes.changes), () => addNew));
    return {
      ...held,
      isWithdrawn: (view: View) => {
        const recipe = recipeOfView(view);
        return recipe !== undefined && recipes.isWithdrawn(recipe);
      },
    };
  });

export const platformOf = (place: MirrorPlace, installation: OwnInstallation, enrolment: Enrolment, follow: RecipeFollower = followRegistry, origin = companionOrigin) =>
  Layer.mergeAll(Layer.provideMerge(layerBusy, layerActions), layerPlatformDispatcher, layerNeeds, layerArrivals, layerFeeds(installation).pipe(Layer.provide(layerGrantAuthority))).pipe(
    Layer.provideMerge(Layer.mergeAll(layerRegistrations.pipe(Layer.provideMerge(layerProfiles(path.join(place.installation, "profiles.json")))), layerDeviceActivity(path.join(place.installation, "activity.json")), layerRouteSwitch(path.join(place.installation, "tailscale-route.json")), Layer.provideMerge(Layer.merge(layerAccountData, Layer.provideMerge(layerPrivateRecipes, layerRecipeChanges(follow))), layerConnects))),
    Layer.provideMerge(Layer.mergeAll(layerAccounts, layerSavedAccounts(place.installation), layerSettings, layerClientConfigurator(place.installation, installation))),
    Layer.provideMerge(layerAccountTurns),
    Layer.provideMerge(Layer.provideMerge(withBridges(place.installation, enrolment), Layer.merge(Layer.provideMerge(layerPlatform(place), layerIssuer(place)), layerCandidates))),
    Layer.provideMerge(Layer.mergeAll(layerAccountRegistry(place.installation), layerOccupied, layerCompanions(origin))),
    Layer.provideMerge(layerEventAuthority),
  );

export const fencedDaemon = (
  toolbox: ProductToolbox,
  place: MirrorPlace,
  options: { readonly target?: Endpoint; readonly wait?: Duration.Duration; readonly daemonLayer?: Layer.Layer<never>; readonly enrolment?: Enrolment; readonly recipes?: RecipeSource; readonly follow?: RecipeFollower; readonly origin?: string; readonly route?: RouteDriver<IssuerStore | RouteDriven> } = {},
) =>
  Effect.flatMap(heldInstallation(place.installation), (installation) =>
    daemonWith(withPlatformTools(toolbox), installation, options.target, fencedAt(place.installation, options.wait ?? fenceWait), platformOf(place, installation, options.enrolment ?? registered(place.installation, options.recipes), options.follow, options.origin), options.route ?? serveDriver),
  ).pipe(Effect.provide(options.daemonLayer ?? Layer.empty));

const probeOver = (toolbox: ProductToolbox, daemonLayer: Layer.Layer<never>) => {
  const issuer = probeIssuer(({ folder, credentials, tools, target, route }) => {
    const probed = Effect.tap(toolbox, (held) => held.change({ added: tools(held), removed: [] }));
    return fencedDaemon(probed, installedMirror(folder, credentials), { daemonLayer, target, route });
  });
  return Command.make("probe").pipe(Command.withSubcommands([probeTime, probeCarrier, probeStore, probeUnicode, probeSearch, probeLifecycle, issuer]));
};

const modes = (toolbox: ProductToolbox, grace: number, daemonLayer: Layer.Layer<never>, commands: Commands, recipes?: RecipeSource) =>
  Command.make("ownmcp-engine").pipe(
    Command.withSubcommands([
      Command.make("daemon", { supervised: Flag.Boolean("supervised").pipe(Flag.withDefault(false)), dev: Flag.Boolean("dev").pipe(Flag.withDescription("Run the bridges in the folder folder-bridges of the data directory"), Flag.withDefault(false)) }, ({ supervised, dev }) =>
        Effect.flatMap(dataDirectory, (data) =>
          supervised
            ? underSupervisor(fencedDaemon(toolbox, installedMirror(data), { daemonLayer, ...(recipes === undefined ? {} : { recipes }) }))
            : fencedDaemon(toolbox, installedMirror(data), { daemonLayer, ...(recipes === undefined ? {} : { recipes }) }),
        ).pipe(Effect.provideService(Development, dev)),
      ),
      Command.make(
        "stdio",
        { profile: Flag.String("client-profile").pipe(Flag.withSchema(ProfileId), Flag.optional), installation: Flag.String("installation").pipe(Flag.withSchema(InstallationId), Flag.optional) },
        ({ profile, installation }) => Effect.scoped(stdio(grace, Option.getOrUndefined(profile), Option.getOrUndefined(installation))),
      ),
      doctor,
      ...(probing() ? [probeOver(toolbox, daemonLayer)] : []),
    ]),
  );

const publicCommand = (commands: Commands | ReturnType<typeof probedCommands>) => Command.make("ownmcp").pipe(Command.withSubcommands([...commands, recipe]), Command.provideEffect(Console.Console, escapingConsole));

const probedCommands = (folder: string) => actionCommands(actions, pastOpening(withStepValues(callProbe(folder))), nouns);

const reported = (daemon: boolean) => (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))) return Effect.void;
  if (daemon) return Effect.logError(cause);
  return Option.match(Cause.findErrorOption(cause), {
    onSome: (error) => Effect.logError(error instanceof Error ? error.message : String(error)),
    onNone: () => Effect.logError(Cause.pretty(cause)),
  });
};

const engineLayer = (grace: number, log: Logger.Logger<unknown, string>) =>
  Layer.mergeAll(
    BunServices.layer,
    usageOnStderr,
    builtIns,
    ConfigProvider.layer(ConfigProvider.fromEnv()),
    Transport.layer,
    SessionTransport.native(grace),
    DesktopApp.layer.pipe(Layer.provide(BunServices.layer)),
  ).pipe(Layer.provideMerge(Logger.layer([Logger.withConsoleError(log)])));

const program = (toolbox: ProductToolbox, args: readonly string[], grace: number, daemonLayer: Layer.Layer<never>, commands: Commands, recipes?: RecipeSource) =>
  Effect.gen(function* () {
    const [mode, ...rest] = args;
    if (mode === "cli") return yield* Command.runWith(publicCommand(commands), { version })(rest);
    if (probing() && mode === "probe" && rest[0] === "cli") return yield* Command.runWith(publicCommand(probedCommands(rest[1] ?? "")), { version })(rest.slice(2));
    return yield* Command.runWith(modes(toolbox, grace, daemonLayer, commands, recipes), { version })(args);
  });

export const stopWithin = 20_000;

const endsOnUncaught = (written: (line: string) => string, within: number) => {
  const broken = Promise.withResolvers<void>();
  let ending: ReturnType<typeof setTimeout> | undefined;
  const expired = () => {
    console.error(`The engine did not stop within ${within} ms after an error that nothing caught, so its process ends.`);
    process.exit(1);
  };
  const uncaught = (error: unknown) => {
    ending ??= setTimeout(expired, within);
    broken.resolve();
    console.error(written(`An error that nothing caught: ${traceOf(error)}`));
  };
  process.on("uncaughtException", uncaught);
  process.on("unhandledRejection", uncaught);
  return { broken: Effect.promise(() => broken.promise), codeOf: (code: number) => (ending === undefined ? code : 1) };
};

export const runCommand = async <E>(command: Effect.Effect<void, E, Layer.Success<ReturnType<typeof engineLayer>>>, args: readonly string[], grace = writeGrace, within = stopWithin) => {
  keepMemoryOutOfDumps();
  const daemon = args[0] === "daemon";
  const serves = daemon || (args[0] === "probe" && args[1] === "issuer");
  const written = lineOf(system, daemon ? homeFolders() : []);
  const { broken, codeOf } = serves ? endsOnUncaught(written, within) : { broken: Effect.never, codeOf: (code: number) => code };
  setInterval(() => undefined, 2 ** 31 - 1);
  const exit = await Effect.runPromiseExit(
    command.pipe(
      Effect.catchIf(CliError.isCliError, () => Effect.fail(new UsageError())),
      Effect.tapCause(reported(daemon)),
      Effect.provideService(Broken, broken),
      Effect.provide(engineLayer(grace, daemon ? Logger.map(engineLog, written) : Logger.formatSimple)),
    ),
  );
  Runtime.defaultTeardown(exit, (code) => process.exit(codeOf(code)));
};

export const runEngine = (toolbox: ProductToolbox, grace = writeGrace, daemonLayer: Layer.Layer<never> = Layer.empty, commands: Commands = productCommands, recipes?: RecipeSource) => {
  const args = process.argv.slice(2);
  return runCommand(program(toolbox, args, grace, daemonLayer, commands, recipes), args, grace);
};
