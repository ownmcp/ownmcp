import type { CatalogError, ToolResultError } from "@ownmcp/contracts/errors";
import { grantDenied, isWrite } from "@ownmcp/core/grant";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import type { JsonObject, ToolDefinition } from "@ownmcp/core/tool";
import { type ActionName, actions, admittedWrite, attemptShow, clientConnect, clientDetect, clientGrant, clientGroup, clientList, clientUndo, effectOf, type Input, layerRunningWrites, limitSet, mcpNameOf, mcpOf, type Output, revisionReadOf, schema, scheduleOff, scheduleSet, settingsSet, settingsShow, statusShow } from "@ownmcp/actions/registry";
import { Context, Effect, Fiber, type FileSystem, Layer, Option, Schema } from "effect";
import { OpenRpc, type Rpc } from "effect/rpc";
import { defaultProfile } from "@ownmcp/contracts/profile";
import { type LocalDefinition, localClients } from "@ownmcp/actions/clients";
import { readAttempt } from "@ownmcp/core/attempt";
import { ClientConfigurator, type Configurator } from "./clients/configurator.ts";
import { installedClients } from "./clients/detect.ts";
import { admit, type AdmissionServices, callerAuthorities, PlatformDispatch, WriteJournal } from "./admission.ts";
import { type Caller, owner, Principal, Profiles } from "./profiles.ts";
import { scheduleOff as turnScheduleOff, setLimit, setSchedule } from "./settings-actions.ts";
import { showStatus } from "./status.ts";
import { ShellControl } from "./supervised.ts";
import { type EngineTool, engineTool } from "./tools.ts";

const JsonSchemaDocument = Schema.Record(Schema.String, Schema.Json);

const documentOf = (schema: Schema.Top) => {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  return Effect.orDie(Schema.decodeUnknownEffect(JsonSchemaDocument)(Object.keys(definitions).length === 0 ? root : { ...root, $defs: definitions }));
};

const describe = (name: string) => {
  const rpc = actions.requests.get(name);
  if (rpc === undefined) return Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No action has this name." }, { origin: "caller", text: name }], paths: ["/action"] });
  return Effect.all({ name: Effect.succeed(rpc._tag), effect: Effect.succeed(effectOf(rpc)), input: documentOf(rpc.payloadSchema), output: documentOf(rpc.successSchema) });
};

const configured = <A>(use: (configurator: Configurator) => Effect.Effect<A, CatalogError, Principal>) =>
  Effect.gen(function* () {
    const principal = yield* Principal;
    if (principal._tag !== "Owner") return yield* Effect.fail(grantDenied);
    const configurator = yield* ClientConfigurator;
    if (Option.isNone(configurator)) return yield* Effect.fail<CatalogError>({ _tag: "StoreRefused" });
    return yield* use(configurator.value);
  });

const definitionOf = (client: LocalDefinition["id"]) => {
  const definition = localClients.find(({ id }) => id === client);
  return definition === undefined
    ? Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No assistant program with local setup has this id." }, { origin: "caller", text: client }], paths: ["/client"] })
    : Effect.succeed(definition);
};

type Handlers = { readonly [A in ActionName]: (input: Input<A>) => Effect.Effect<Output<A>, CatalogError, AdmissionServices | Principal | FileSystem.FileSystem> };

const handlers = {
  schema: ({ action }) => (action === undefined ? Effect.succeed({ names: [...actions.requests.keys()] }) : describe(action)),
  "status show": showStatus,
  "settings show": ({ effectiveFor }) =>
    Effect.gen(function* () {
      const shell = yield* ShellControl;
      const autostart = yield* shell.autostart;
      if (effectiveFor === undefined) return { autostart };
      const principal = yield* Principal;
      if (principal._tag === "Profile" && effectiveFor.profile !== undefined && effectiveFor.profile !== principal.profile) {
        return yield* Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "An MCP client reads the group of its own profile only." }], paths: ["/effectiveFor/profile"] });
      }
      const given = principal._tag === "Owner" && effectiveFor.profile !== undefined;
      const id = principal._tag === "Profile" ? principal.profile : (effectiveFor.profile ?? defaultProfile);
      const profiles = yield* Profiles;
      const profile = yield* profiles.find(id);
      if (Option.isNone(profile)) {
        return yield* Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }, { origin: "caller", text: id }], paths: given ? ["/effectiveFor/profile"] : [] });
      }
      return { autostart, effective: profile.value.desktopControl ? { state: "available" as const } : { state: "blocked" as const, source: "group_off" as const } };
    }),
  "settings set": ({ autostart }) =>
    Effect.gen(function* () {
      const shell = yield* ShellControl;
      return { autostart: yield* shell.setAutostart(autostart) };
    }),
  "client list": () =>
    Effect.gen(function* () {
      const profiles = yield* Profiles;
      return { profiles: yield* profiles.all };
    }),
  "client group": ({ id, desktopControl }) =>
    Effect.gen(function* () {
      const profiles = yield* Profiles;
      return yield* profiles.setGroup(id, desktopControl).pipe(Effect.mapError((error): CatalogError => (error._tag === "InputInvalid" ? { ...error, paths: ["/id"] } : error)));
    }),
  "client grant": (grant) =>
    Effect.gen(function* () {
      const profiles = yield* Profiles;
      return yield* profiles.setGrant(grant).pipe(Effect.mapError((error): CatalogError => (error._tag === "InputInvalid" ? { ...error, paths: ["/principal/profile"] } : error)));
    }),
  "client detect": () =>
    Effect.gen(function* () {
      const principal = yield* Principal;
      if (principal._tag !== "Owner") return yield* Effect.fail(grantDenied);
      return yield* installedClients;
    }),
  "client connect": ({ client, profile }) =>
    configured((configurator) =>
      Effect.gen(function* () {
        const definition = yield* definitionOf(client);
        const id = profile ?? defaultProfile;
        const profiles = yield* Profiles;
        if (Option.isNone(yield* profiles.find(id))) {
          return yield* Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }, { origin: "caller", text: id }], paths: ["/profile"] });
        }
        return yield* configurator.connect({ client: definition, profile: id });
      }),
    ),
  "client undo": ({ client }) =>
    configured((configurator) => Effect.flatMap(definitionOf(client), (definition) => configurator.undo({ client: definition }))),
  "attempt show": (request) =>
    Effect.gen(function* () {
      const current = yield* callerAuthorities;
      return yield* readAttempt(current, request, yield* WriteJournal);
    }),
  "schedule set": setSchedule,
  "schedule off": turnScheduleOff,
  "limit set": setLimit,
} satisfies Handlers;

export const layerActionsFor = (caller: Caller) => Layer.mergeAll(actions.toLayer(actions.of(handlers)), layerRunningWrites).pipe(Layer.provide([Layer.succeed(Principal)(caller), BunFileSystem.layer]));

export const layerActions = layerActionsFor(owner);

const asToolError = (error: CatalogError): Effect.Effect<never, ToolResultError> =>
  error._tag === "DesktopAppNotRunning" ? Effect.die(new Error("The engine runs without the desktop app.")) : Effect.fail(error);

const describedBy = (rpc: Rpc.Any) => Option.getOrElse(Context.getOption(rpc.annotations, OpenRpc.Description), () => rpc._tag);

const read = { readOnlyHint: true } as const;

const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

type Codec = Schema.Codec<unknown, JsonObject>;

export const toolOf = <I extends Codec, O extends Codec>(rpc: Rpc.Any & { readonly payloadSchema: I; readonly successSchema: O }, handler: (input: I["Type"]) => Effect.Effect<O["Type"], CatalogError, Principal>) => {
  const revisionRead = revisionReadOf(rpc);
  const shared = { name: mcpNameOf(rpc), description: describedBy(rpc), input: rpc.payloadSchema, output: rpc.successSchema, ...(revisionRead === undefined ? {} : { revisionRead }) };
  const run = (input: I["Type"]) => Effect.catch(handler(input), asToolError);
  const tool = effectOf(rpc) === "read" ? engineTool({ ...shared, annotations: read }, run) : engineTool({ ...shared, annotations: write }, (input) => Effect.flatMap(Effect.forkDetach(admittedWrite(run(input))), Fiber.join));
  return mcpOf(rpc) === "desktopControl" ? { ...tool, desktopControl: true as const } : tool;
};

export const platformToolOf = Effect.fnUntraced(function* (definition: ToolDefinition) {
  const { dispatch } = yield* PlatformDispatch;
  const services = yield* Effect.context<AdmissionServices>();
  const run = (input: Schema.Json) =>
    admit(definition.name, input).pipe(
      Effect.provideContext(services),
      Effect.catchTag("Unlisted", () => Effect.fail(grantDenied)),
      Effect.flatMap((admitted): Effect.Effect<Schema.Json, CatalogError, Principal> => {
        if (admitted._tag === "Recorded") return Effect.succeed(admitted.record);
        const sent = dispatch(admitted.authority, input);
        return isWrite(admitted.authority) ? Effect.flatMap(Effect.forkDetach(admittedWrite(sent)), Fiber.join) : sent;
      }),
      Effect.catch(asToolError),
    );
  const tool: EngineTool = { definition, run };
  return tool;
});

export const statusTool = toolOf(statusShow, handlers["status show"]);

const toolsOf = (services: Context.Context<AdmissionServices>): { readonly [A in ActionName]: EngineTool } => ({
  schema: toolOf(schema, handlers.schema),
  "status show": statusTool,
  "settings show": toolOf(settingsShow, handlers["settings show"]),
  "settings set": toolOf(settingsSet, handlers["settings set"]),
  "client list": toolOf(clientList, handlers["client list"]),
  "client group": toolOf(clientGroup, handlers["client group"]),
  "client grant": toolOf(clientGrant, handlers["client grant"]),
  "client detect": toolOf(clientDetect, () => Effect.provide(handlers["client detect"](), BunFileSystem.layer)),
  "client connect": toolOf(clientConnect, handlers["client connect"]),
  "client undo": toolOf(clientUndo, handlers["client undo"]),
  "attempt show": toolOf(attemptShow, (request) => Effect.provideContext(handlers["attempt show"](request), services)),
  "schedule set": toolOf(scheduleSet, (request) => Effect.provideContext(handlers["schedule set"](request), services)),
  "schedule off": toolOf(scheduleOff, (request) => Effect.provideContext(handlers["schedule off"](request), services)),
  "limit set": toolOf(limitSet, (request) => Effect.provideContext(handlers["limit set"](request), services)),
});

export const actionTools = Effect.map(Effect.context<AdmissionServices>(), (services) => {
  const tools = toolsOf(services);
  return [...actions.requests.values()].flatMap((rpc) => (mcpOf(rpc) === "none" ? [] : [tools[rpc._tag]]));
});
