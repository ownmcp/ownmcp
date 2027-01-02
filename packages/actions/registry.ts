import { AccountDeletion, AccountDeletionRequest, AccountFiles, AccountFilesRequest, DataDeletion, DataDeletionRequest, FolderOpened } from "@ownmcp.dev/contracts/account-data";
import { AttemptId, AttemptRequest, AttemptState, IntentId, JournalStart, WriteList, WritePage, WriteState } from "@ownmcp.dev/contracts/attempt";
import { CaptureDelete, CaptureDeletion } from "@ownmcp.dev/contracts/capture";
import { AccountConnectRequest, AccountConnectState, AccountLabel, AccountSelector, type SignInStepKind } from "@ownmcp.dev/contracts/connect";
import { DeviceAttemptsShown } from "@ownmcp.dev/contracts/device-activity";
import { CatalogError, type SettingsRead } from "@ownmcp.dev/contracts/errors";
import { FeedRead, FeedSnapshot, Position } from "@ownmcp.dev/contracts/feed";
import { AccountChange, AccountEnd, AccountList, GrantAccess, GrantSave, GrantSaved, IntegrationActions, IntegrationActionsRequest, IntegrationList, Principal as GrantPrincipal, Registration, RegistryShown, Unconfirmed } from "@ownmcp.dev/contracts/grant";
import { SettingsExported, SettingsImported } from "@ownmcp.dev/contracts/portable-settings";
import { ProfileId } from "@ownmcp.dev/contracts/profile";
import { Observation } from "@ownmcp.dev/contracts/result";
import { ActivityList, ActivityPage, LimitChange, LimitSet, LimitShow, LimitShown, ScheduleChange, ScheduleOff, ScheduleSet, ScheduleShow, ScheduleShown } from "@ownmcp.dev/contracts/settings";
import { ReclaimReceipt, StorageChecked, StorageReclaim, StorageRenew, StorageRenewal, StorageShown } from "@ownmcp.dev/contracts/storage";
import { RouteChange, RouteShown } from "@ownmcp.dev/contracts/tailscale";
import { Context, Effect, Fiber, Layer, Schema, Stream, SubscriptionRef } from "effect";
import { OpenRpc, Rpc, RpcGroup } from "effect/rpc";
import { ConnectRequest, Connected, Detected, Disconnected, Setup, UndoRequest } from "./clients.ts";
import { captureReport, connectReport, deletionReport, integrationReport, renewalReport, undoReport } from "./reports.ts";

export type EffectClass = "read" | "write";

export type Switched = "desktopControl" | "recording";

export type McpExposure = Switched | "client" | "none";

export type Audience = "owner" | "client";

export type Entry = "ipc" | "cli" | "mcp" | "mcpDesktopControl" | "mcpRecording";

export type Declared = Rpc.AnyWithProps & {
  readonly payloadSchema: Schema.Codec<unknown, unknown>;
  readonly successSchema: Schema.Codec<unknown, unknown>;
  readonly errorSchema: Schema.Codec<CatalogError, unknown>;
};

export const ActionEffect = Context.Reference<EffectClass>("ownmcp/actions/ActionEffect", { defaultValue: () => "write" });

export const ActionJournaled = Context.Reference<boolean>("ownmcp/actions/ActionJournaled", { defaultValue: () => false });

export const ActionMcp = Context.Reference<McpExposure>("ownmcp/actions/ActionMcp", { defaultValue: () => "none" });

export const ActionAudience = Context.Reference<Audience>("ownmcp/actions/ActionAudience", { defaultValue: () => "owner" });

const ActionCli = Context.Reference<boolean>("ownmcp/actions/ActionCli", { defaultValue: () => true });

export const ActionEnvelope = Context.Reference<boolean>("ownmcp/actions/ActionEnvelope", { defaultValue: () => false });

export const CommandPath = Context.Reference<readonly string[]>("ownmcp/actions/CommandPath", { defaultValue: () => [] });

export const RevisionRead = Context.Reference<SettingsRead | undefined>("ownmcp/actions/RevisionRead", { defaultValue: () => undefined });

type Reported = (result: unknown, request: unknown) => string | undefined;

const ActionReport = Context.Reference<Reported>("ownmcp/actions/ActionReport", { defaultValue: () => () => undefined });

export type Exits<Result> = { readonly reply: (result: Result) => number; readonly failure: number };

const ActionSecretStdin = Context.Reference<boolean>("ownmcp/actions/ActionSecretStdin", { defaultValue: () => false });

const ActionExits = Context.Reference<Exits<unknown> | undefined>("ownmcp/actions/ActionExits", { defaultValue: () => undefined });

type Word<Text extends string> = Text extends "" | `${string} ${string}` ? never : Text;

export type ActionNameForm<Name extends string> = Name extends "schema"
  ? Name
  : Name extends `app records ${infer Verb}`
    ? [Word<Verb>] extends [never]
      ? never
      : Name
    : Name extends `${infer Noun} ${infer Verb}`
    ? [Word<Noun>, Word<Verb>] extends [never, unknown] | [unknown, never]
      ? never
      : Name
    : never;

type Exposure = { readonly audience: "client"; readonly mcp: "client" } | { readonly audience?: "owner"; readonly mcp: Switched | "none" };

export type ActionOptions<Payload extends Schema.Top, Success extends Schema.Top, Error extends Schema.Top> = Exposure & {
  readonly description: string;
  readonly effect: EffectClass;
  readonly payload: Payload;
  readonly success: Success;
  readonly error: Error;
  readonly journaled?: true;
  readonly envelope?: true;
  readonly cli?: false;
  readonly revisionRead?: SettingsRead;
  readonly report?: (result: Success["Type"], request: Payload["Type"]) => string;
  readonly exits?: Exits<Success["Type"]>;
  readonly secretStdin?: true;
};

const strict = { onExcessProperty: "error" } as const;

const reporting = <Payload extends Schema.Top, Success extends Schema.Top>(payload: Payload, success: Success, report: (result: Success["Type"], request: Payload["Type"]) => string): Reported => {
  const isResult = Schema.is(success);
  const isRequest = Schema.is(payload);
  return (result, request) => (isResult(result) && isRequest(request) ? report(result, request) : undefined);
};

const exiting = <Success extends Schema.Top>(success: Success, { reply, failure }: Exits<Success["Type"]>): Exits<unknown> => {
  const isResult = Schema.is(success);
  return { reply: (result) => (isResult(result) ? reply(result) : failure), failure };
};

export const action = <const Name extends string, Payload extends Schema.Top, Success extends Schema.Top, Error extends Schema.Top & { readonly Type: CatalogError }>(
  name: Name & ActionNameForm<Name>,
  { description, effect, audience, mcp, payload, success, error, journaled, envelope, cli, revisionRead, report, exits, secretStdin }: ActionOptions<Payload, Success, Error>,
) =>
  Rpc.make(name, { payload, success, error })
    .annotate(OpenRpc.Description, description)
    .annotate(ActionEffect, effect)
    .annotate(ActionJournaled, effect === "write" && journaled === true)
    .annotate(ActionMcp, mcp)
    .annotate(ActionAudience, audience ?? "owner")
    .annotate(ActionEnvelope, envelope === true)
    .annotate(ActionCli, cli !== false)
    .annotate(CommandPath, name.split(" "))
    .annotate(RevisionRead, revisionRead)
    .annotate(ActionReport, report === undefined ? () => undefined : reporting(payload, success, report))
    .annotate(ActionExits, exits === undefined ? undefined : exiting(success, exits))
    .annotate(ActionSecretStdin, secretStdin === true)
    .annotate(Rpc.ParseOptions, strict);

export const reportOf = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionReport);

export const exitsOf = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionExits);

export const takesSecretStdin = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionSecretStdin);

export const revisionReadOf = (rpc: Rpc.Any) => Context.get(rpc.annotations, RevisionRead);

export const mcpNameOf = (rpc: Rpc.Any) => `ownmcp_${Context.get(rpc.annotations, CommandPath).join("_").replaceAll("-", "_")}`;

export const effectOf = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionEffect);

export const isJournaledAction = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionJournaled);

export const mcpOf = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionMcp);

export const audienceOf = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionAudience);

export const isEnvelope = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionEnvelope);

const mcpEntryOf = (rpc: Rpc.Any): ReadonlyArray<Entry> => {
  if (audienceOf(rpc) === "client") return ["mcp"];
  switch (mcpOf(rpc)) {
    case "desktopControl":
      return ["mcpDesktopControl"];
    case "recording":
      return ["mcpRecording"];
    default:
      return [];
  }
};

const cliEntryOf = (rpc: Rpc.Any): ReadonlyArray<Entry> => (Context.get(rpc.annotations, ActionCli) ? ["cli"] : []);

export const entriesOf = (rpc: Rpc.Any): ReadonlyArray<Entry> => ["ipc", ...cliEntryOf(rpc), ...mcpEntryOf(rpc)];

const prefixes = (path: readonly string[], other: readonly string[]) => path.length < other.length && path.every((word, index) => other[index] === word);

export class ActionCollision extends Schema.TaggedError<ActionCollision>()("ActionCollision", { reason: Schema.String }) {}

export const collisionsOf = (rpcs: readonly Rpc.Any[]): readonly ActionCollision[] => {
  const names = rpcs.map((rpc) => rpc._tag);
  const mcpNames = rpcs.map(mcpNameOf);
  const paths = rpcs.map((rpc) => Context.get(rpc.annotations, CommandPath));
  return [
    ...names.filter((name, index) => names.indexOf(name) !== index).map((name) => new ActionCollision({ reason: `two actions are named ${name}` })),
    ...mcpNames.filter((name, index) => mcpNames.indexOf(name) !== index).map((name) => new ActionCollision({ reason: `two actions share the MCP name ${name}` })),
    ...paths.flatMap((path) => paths.filter((other) => prefixes(path, other)).map((other) => new ActionCollision({ reason: `the command ${path.join(" ")} is a prefix of ${other.join(" ")}` }))),
  ];
};

export const RunningWrites = Context.Reference<SubscriptionRef.SubscriptionRef<number>>("ownmcp/actions/RunningWrites", { defaultValue: () => Effect.runSync(SubscriptionRef.make(0)) });

export const Wanted = Context.Reference<Effect.Effect<boolean>>("ownmcp/actions/Wanted", { defaultValue: () => Effect.succeed(true) });

const startedWrite = <A, E, R>(request: Effect.Effect<A, E, R>, left: (write: Fiber.Fiber<A, E>) => Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    const running = yield* RunningWrites;
    const wanted = yield* Wanted;
    let isWanted = true;
    const counted = Effect.ensuring(
      Effect.andThen(SubscriptionRef.update(running, (count) => count + 1), Effect.provideService(request, Wanted, Effect.suspend(() => (isWanted ? wanted : Effect.succeed(false))))),
      SubscriptionRef.update(running, (count) => count - 1),
    );
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(Effect.forkDetach(Effect.uninterruptible(counted)), (write) => Effect.onInterrupt(restore(Fiber.join(write)), () => Effect.andThen(Effect.sync(() => void (isWanted = false)), left(write)))),
    );
  });

export const admittedWrite = <A, E, R>(request: Effect.Effect<A, E, R>) => startedWrite(request, Fiber.interrupt);

export const writeOnItsOwn = <A, E, R>(request: Effect.Effect<A, E, R>) => startedWrite(request, () => Effect.void);

export const layerRunningWrites = Layer.effect(RunningWrites)(SubscriptionRef.make(0));

export const writesSettled = Effect.gen(function* () {
  const running = yield* RunningWrites;
  yield* SubscriptionRef.changes(running).pipe(Stream.filter((count) => count === 0), Stream.take(1), Stream.runDrain);
});

export const wholeWrite = <Rpcs extends Rpc.Any>(rpcs: RpcGroup.RpcGroup<Rpcs>) =>
  Effect.succeed(<A, E, R>(request: Effect.Effect<A, E, R>, { tag }: { readonly tag: string }) => {
    const rpc = rpcs.requests.get(tag);
    return rpc === undefined || effectOf(rpc) === "read" ? request : admittedWrite(request);
  });

export const group = <const Rpcs extends readonly Rpc.Any[]>(...rpcs: Rpcs) => {
  const [collision] = collisionsOf(rpcs);
  if (collision !== undefined) throw collision;
  return RpcGroup.make(...rpcs);
};

const JsonSchemaDocument = Schema.Record(Schema.String, Schema.Json);

const Settings = Schema.Struct({ autostart: Schema.Boolean, updates: Schema.Boolean });

const SettingsChange = Schema.Struct({ autostart: Schema.optionalKey(Schema.Boolean), updates: Schema.optionalKey(Schema.Boolean) });

export const schema = action("schema", {
  description: "Lists the names of the actions, or describes one action, such as \"schedule set\", with its effect class and its input and output schemas.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: Schema.Struct({ action: Schema.optionalKey(Schema.String) }),
  success: Schema.Union([
    Schema.Struct({ names: Schema.Array(Schema.String) }),
    Schema.Struct({ name: Schema.String, effect: Schema.Literals(["read", "write"]), input: JsonSchemaDocument, output: JsonSchemaDocument }),
  ]),
  error: CatalogError,
});

export const statusShow = action("status show", {
  description:
    "Returns the version of the engine and, in an installed copy, the absolute paths of its ownmcp command and its guides for the setup, for disconnecting an assistant, for a fresh start, for a signed-out account and for the events of an account. registry holds the version of each installed integration, the time of the last check for new versions that passed, and why the last check failed. An assistant gets no registry.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: Schema.Struct({}),
  success: Schema.Struct({ version: Schema.String, command: Schema.optionalKey(Schema.String), guides: Schema.optionalKey(Schema.Struct({ local: Schema.optionalKey(Schema.String), leaveClient: Schema.optionalKey(Schema.String), startFresh: Schema.optionalKey(Schema.String), signedOut: Schema.optionalKey(Schema.String), events: Schema.optionalKey(Schema.String) })), registry: Schema.optionalKey(RegistryShown) }),
  error: CatalogError,
});

const EffectiveFor = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("group"), profile: Schema.optionalKey(ProfileId) }),
  Schema.Struct({ _tag: Schema.Literal("account"), account: Schema.String }),
]);

const Effective = Schema.Union([
  Schema.Struct({ state: Schema.Literal("available") }),
  Schema.Struct({ state: Schema.Literal("blocked"), source: Schema.Literals(["group_off", "account_paused", "account_checkpoint", "signed_out", "account_disconnected", "account_deleting", "account_unsupported", "integration_not_installed"]) }),
]);

export const settingsShow = action("settings show", {
  description: "Returns the settings of the desktop app. With effectiveFor it also says whether a client's desktop-control group, or the site tools of one account, are available or blocked, and why. The answer costs no request and no budget.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: Schema.Struct({ effectiveFor: Schema.optionalKey(EffectiveFor) }),
  success: Schema.Struct({ ...Settings.fields, effective: Schema.optionalKey(Effective) }),
  error: CatalogError,
});

export const settingsSet = action("settings set", {
  description: "Changes the named settings of the desktop app and returns all of them: autostart opens it at login. updates lets it replace each integration by a newer version by itself, and install a new version of itself while it is idle or at its start, which it can do on macOS and Windows only. With updates off, an integration that works stays at its version until integration refresh. Turning updates on installs the versions that wait. A failure can leave the settings before it changed.",
  effect: "write",
  audience: "owner",
  mcp: "desktopControl",
  payload: SettingsChange,
  success: Settings,
  error: CatalogError,
});

const Recording = Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true)));

export const ClientProfile = Schema.Struct({ id: ProfileId, label: Schema.optionalKey(Schema.String), usedAt: Schema.optionalKey(Schema.DateTimeUtcFromString), answeredAt: Schema.optionalKey(Schema.DateTimeUtcFromString), connectionEndedAt: Schema.optionalKey(Schema.DateTimeUtcFromString), desktopControl: Schema.Boolean, recording: Recording, disconnected: Schema.optionalKey(Schema.Literal(true)) });

export type ClientProfile = typeof ClientProfile.Type;

export const ClientRegistration = Schema.Struct({
  ...Registration.fields,
  name: Schema.String,
  registeredAt: Schema.DateTimeUtcFromString,
  signedInAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  usedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  answeredAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  endsAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  desktopControl: Schema.Boolean,
  recording: Schema.Boolean,
  disconnected: Schema.optionalKey(Schema.Literal(true)),
});

export type ClientRegistration = typeof ClientRegistration.Type;

export const RemovedRegistration = Schema.Struct({ ...ClientRegistration.fields, ...Unconfirmed });

export const RegistrationsUnread = Schema.Literals(["locked", "lost", "unknown"]);

export type RegistrationsUnread = typeof RegistrationsUnread.Type;

export const clientList = action("client list", {
  description:
    "Lists client profiles: every profile of this device for the owner, and for a client its own profile alone. Each profile has its label, its last use, its desktop-control switch and its switch for recordings, and for the owner the assistant programs that client connect gave it to and answeredAt, the last time a read or a confirmed write on an account succeeded. connectionEndedAt is the time at which OwnMCP ended the connection of a client that did not confirm a change, and it is absent once that client has used OwnMCP again. registrations lists the assistants that registered over the private network in the same way: every one for the owner, and for such an assistant itself alone. Each has its issuer and clientId, the name it gave, the time it registered, the start of its last sign-in, its last use, both switches, and endsAt, the time at which the sign-in ends unless the assistant uses it before. disconnected marks one that a change of the owner closed for good. registrations is absent while they cannot be read, and registrationsUnread then says why: locked while the keychain or keyring is locked, lost when their store or its key is gone or damaged, and unknown for everything else, such as a key service that gives no answer. Reading them can take 5 seconds then. With profilesOnly the answer holds the profiles alone and comes at once.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: Schema.Struct({ profilesOnly: Schema.optionalKey(Schema.Boolean) }),
  success: Schema.Struct({
    profiles: Schema.Array(Schema.Struct({ ...ClientProfile.fields, programs: Schema.optionalKey(Schema.Array(Schema.String)) })),
    registrations: Schema.optionalKey(Schema.Array(ClientRegistration)),
    registrationsUnread: Schema.optionalKey(RegistrationsUnread),
  }),
  error: CatalogError,
});

export const clientGroup = action("client group", {
  description: "Turns the desktop-control tools on or off for one client profile, named by id, or for one registration, named by its clientId, and returns the profile or the registration. Exactly one of id and registration is given. This version keeps them off for a registration.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({ id: Schema.optionalKey(ProfileId), registration: Schema.optionalKey(Registration.fields.clientId), desktopControl: Schema.Boolean }),
  success: Schema.Union([ClientProfile, ClientRegistration]),
  error: CatalogError,
});

export const clientRecording = action("client recording", {
  description: "Lets one client profile, named by id, or one registration, named by its clientId, record tasks on websites, or stops it, and returns the profile or the registration. Exactly one of id and registration is given. A client may record from the start. Recording gives no further right on an account: starting one in an account needs Read and write there.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({ id: Schema.optionalKey(ProfileId), registration: Schema.optionalKey(Registration.fields.clientId), recording: Schema.Boolean }),
  success: Schema.Union([ClientProfile, ClientRegistration]),
  error: CatalogError,
});

export const clientAccess = action("client access", {
  description: "Returns the saved grant of one client profile, of one registration or of the desktop with its revision, which client grant takes as expectedRevision.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({ principal: GrantPrincipal }),
  success: GrantAccess,
  error: CatalogError,
});

export const clientGrant = action("client grant", {
  description:
    "Replaces the grant of one client profile, of one registration or of the desktop against the revision that client access returned, and returns the saved grant with its new revision. edit names, per account or connection, the new tools the user accepted, and the accounts that leave the selection. unconfirmed names each assistant that did not confirm the end within 10 seconds. It may still show stored data that it had already received.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  revisionRead: "client access",
  payload: GrantSave,
  success: GrantSaved,
  error: CatalogError,
});

export const clientRemove = action("client remove", {
  description: "Removes one registration, named by its clientId, and returns it as it was. Its tokens and its grant end at once. The assistant has to register and sign in again. unconfirmed names each assistant that did not confirm the end within 10 seconds. It may still show stored data that it had already received.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({ registration: Registration.fields.clientId }),
  success: RemovedRegistration,
  error: CatalogError,
});

export const clientDetect = action("client detect", {
  description: "Says for each assistant program with local setup whether it is found on this device, with the kind of signal that found it, not found, or unknown because not every installation signal of the program could be checked on this system. It checks that files exist, reads no file content, starts no program and sends nothing.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({}),
  success: Schema.Struct({ clients: Schema.Array(Detected) }),
  error: CatalogError,
});

export const clientSetup = action("client setup", {
  description:
    "Says for each assistant program with local setup whether its personal settings file holds the entry that client connect would write now, or whether its extension from OwnMCP does, and for each account whether it is signed in and whether its store opened. It takes the entry ownmcp from the settings files of these programs and the start command from the extension OwnMCP, and nothing else from them, an entry of another installation comes with the step that replaces it, and needs_version_after names the last build of a program that cannot use a right entry. It starts no program, asks for no key, sends nothing and changes nothing. deletedTextLeft counts the accounts whose search index still holds deleted text after a cleaning that did not finish, and is absent when there is none. What it cannot tell within a second is unknown, and accounts is absent while the accounts cannot be read.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({}),
  success: Setup,
  error: CatalogError,
});

export const clientConnect = action("client connect", {
  description:
    "Adds an entry for OwnMCP to an assistant's settings file where OwnMCP can write it safely, leaving everything else as it is. Otherwise, OwnMCP leaves the settings file untouched and prints the command or entry to add by hand. For the Claude app on macOS and Windows, OwnMCP writes a file to its own data folder instead, which the person opens and installs in Claude. Running this command again is safe. When it would open a closed profile that the settings of another disconnected assistant still name, it changes nothing and names that assistant, unless others is true. When no installed version of the assistant can use OwnMCP yet, it changes nothing and returns not_supported with the installed version.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: ConnectRequest,
  success: Connected,
  error: CatalogError,
  report: connectReport,
});

export const clientUndo = action("client undo", {
  description:
    "Ends the access of one assistant program: every profile that client connect gave it since its last undo, and every one that its settings or its extension from OwnMCP name, is closed until client connect opens it again with the rights it had. Its running sessions end, no waiting call of it is sent, and the answer comes once no step of it runs any more, after 60 seconds at most. When another assistant uses one of these profiles, it changes nothing and names it, unless others is true. It names the default profile when a program that gave the same name used it in the last 30 days, which is a hint at a setup by hand and no proof. Then it removes the entry for OwnMCP from the assistant's settings file, leaving everything else as it is. An entry that OwnMCP did not write stays. Where OwnMCP cannot remove its entry safely, it leaves the file untouched and prints the step to do by hand. It deletes the file it made for the Claude app, and an extension that is still installed there stays until the person removes it. unconfirmed names each assistant that did not confirm the end within 10 seconds. It may still show stored data that it had already received.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: UndoRequest,
  success: Disconnected,
  error: CatalogError,
  report: undoReport,
});

export const accountList = action("account list", {
  description: "Lists the accounts on this device: every account for the owner, and for a client the accounts its grant opens at read or read and write. Each account has its selector, label, integration, execution placement and state: active, paused, checkpoint, signed out, disconnected, deleting or unsupported. A disconnected account keeps its stored data, and no tool runs on it. A deleting account has nothing left but data that ownmcp could not delete yet, and it leaves the list once that is gone. The execution placement device is the only one this version supports. An account with another one is unsupported, and no tool runs on it. Where integrationInstalled is false, no tool runs on the account, and until it is disconnected, limit and schedule actions answer RecipeRemoved. The list is sorted by integration, then by the order in which the accounts were connected. The owner also gets the sign-ins that are running, each with its attempt id, integration and state, and the account it repairs.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: Schema.Struct({}),
  success: AccountList,
  error: CatalogError,
});

const AccountRequest = Schema.Struct({ account: AccountSelector });

export const accountPause = action("account pause", {
  description:
    "Pauses one account and returns it with its state. Until account resume no tool of its site runs on it, and a call ends with the error AccountPaused. A repeated write still returns its receipt. The account keeps its place in every list, its grants and its stored data, and its limits and active times can still change. Requests that are already at the site end first, within 60 seconds. unconfirmed names each assistant that did not confirm the end within 10 seconds. It may still show stored data that it had already received.",
  effect: "write",
  audience: "owner",
  mcp: "desktopControl",
  payload: AccountRequest,
  success: AccountEnd,
  error: CatalogError,
});

export const accountResume = action("account resume", {
  description: "Ends the pause of one account and returns it with its state: active, or signedOut or checkpoint when it needs a new sign-in.",
  effect: "write",
  audience: "owner",
  mcp: "desktopControl",
  payload: AccountRequest,
  success: AccountChange,
  error: CatalogError,
});

export const accountDisconnect = action("account disconnect", {
  description:
    "Disconnects one account and returns it with its state. Requests that are already at the site have 5 seconds to end, then the browser of the account and its sign-in window close. A read that still runs ends with AccountDisconnected. A write that ends in this time answers as usual, a later one with OutcomeUnknown, and attempt show says what became of it. From then on no tool runs on the account, and a call on it ends with the error AccountDisconnected. Its stored data, its grants, its limits and active times stay. A call on a disconnected account changes nothing. The tools of a site with no connected account leave the tool list. unconfirmed names each assistant that did not confirm the end within 10 seconds. It may still show stored data that it had already received.",
  effect: "write",
  audience: "owner",
  mcp: "desktopControl",
  payload: AccountRequest,
  success: AccountEnd,
  error: CatalogError,
});

export const accountLabel = action("account label", {
  description:
    "Renames one account and returns it with its state and its new label of 1 to 60 characters, without the spaces around it. The selector, the stored data, the grants, the limits and the active times stay. A disconnected account can be renamed too. An account that is being deleted keeps its label.",
  effect: "write",
  audience: "owner",
  mcp: "desktopControl",
  payload: Schema.Struct({ ...AccountRequest.fields, label: AccountLabel }),
  success: Schema.Struct({ ...AccountChange.fields, label: Schema.String }),
  error: CatalogError,
});

const connectExits: { readonly [S in Exclude<AccountConnectState["state"], "step">]: number } = { connected: 0, expired: 3, refused: 4, cancelled: 5, waiting: 6, opening: 7, checking: 7 };

const stepExits: { readonly [K in SignInStepKind]: number } = { browser: 6, input: 7, unlock: 7, display: 7 };

export const accountConnect = action("account connect", {
  description:
    "Connects an account of one site, or repairs the sign-in of one account, through a sign-in window at the device. The form start, or no form, takes integration and an optional label of 1 to 60 characters for a new account, or account for a repair, and returns the attempt. While an attempt for the same site or account runs, start returns that attempt. The forms follow, present and cancel take attempt. follow returns the state: opening, waiting until the window closes, step, checking, connected, cancelled, expired or refused. Some sites sign in step by step: step names what the person does next and where, and cutoff the time at which that ends. It never has the code, the address of the page or a value, which the person alone sees. While the site checks a value or a code, checking names its step. expired means that the time was over, refused that the site did not accept the sign-in. finish automatic means the window closes by itself after the sign-in, close_window that the person has to close it. With the state that the caller knows, opening, waiting, step or checking, it waits up to 25 seconds until state, step, finish or cooldown is another one. With step or checking, the caller names the id of the known step in step. With a step and no state, follow is refused unless that step asks for a value now. cooldown is a wait that the site asked for: if the window closes before until, the attempt fails with Cooldown. During a wait, start fails with Cooldown. connected names the account that signed in: after a start that returned a running attempt, this can be another account than the one asked for. A failed attempt answers with its error. present brings the window to the front. cancel ends the attempt. A result can be read for 10 minutes after the end. An assistant has the forms start and follow, and the person signs in in the window on this device. After a closed window, a cancel or a failed sign-in, start opens no new window for an assistant for 10 minutes and returns that result again. connected leaves out an account that the user has not allowed for the assistant. If a site already has a connected account that the user has not allowed for the assistant, start is refused.",
  effect: "write",
  audience: "owner",
  mcp: "desktopControl",
  payload: AccountConnectRequest,
  success: AccountConnectState,
  error: CatalogError,
  exits: { reply: (reply) => (reply.state === "step" ? stepExits[reply.step.kind] : connectExits[reply.state]), failure: 1 },
  secretStdin: true,
});

export const accountDeleteData = action("account delete-data", {
  description:
    "Deletes stored data of one disconnected account by class and returns each class with its result. The class mirror is the stored content of the site with its search index and its key. The class browser is the browser folder of the account with its sign-in. The class capture is every recording of the account. The saved files of an account are not deleted here: while it has some, the class file is retained with their folder and their number, and the OwnMCP app ends the deletion. When account delete already waits to delete them, this call tries that again, and emptied names their folder once they are deleted. A class that cannot be deleted yet is held with its cause. ownmcp tries it again every 30 seconds and at its next start. A class that still has data and was not named is retained: the account stays disconnected, and it cannot be connected while another class is held. Once nothing but held classes is left, the state is deleting: the account takes no call, no pause and no connection, and a new sign-in makes a new account. Once no class has data left, the state is erased, and the account leaves account list for good. The record of its writes, its grants, its limits and their history stay. A connected account is refused. Disconnect it first. unconfirmed names each assistant that may still show stored data of the account that it had already received.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: DataDeletionRequest,
  success: DataDeletion,
  error: CatalogError,
  report: deletionReport,
});

export const accountFiles = action("account files", {
  description:
    "Returns the folder with the saved files of one account, their number and their size. others says whether the folder holds files that OwnMCP did not save, or unknown while the folder cannot be read. While a deletion of the account is open, choice says what it does with the files. While it waits for its files, deletion names what is left: the whole folder, or the first file that could not be deleted.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  cli: false,
  payload: AccountFilesRequest,
  success: AccountFiles,
  error: CatalogError,
});

export const accountOpenFolder = action("account open-folder", {
  description: "Opens the folder with the saved files of one account in the file manager of the device, and returns whether it opened. The caller names the account alone, and OwnMCP finds the folder, also after the account was erased with its files kept.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  cli: false,
  payload: AccountFilesRequest,
  success: FolderOpened,
  error: CatalogError,
});

export const accountDelete = action("account delete", {
  description:
    "Deletes everything that OwnMCP saved for one disconnected account. files decides about its saved files, and without it the call is refused. With delete, the folder of the account goes with every file in it, and while the folder or a file cannot be deleted, files in the answer names what is left. With keep, OwnMCP forgets its files, every file stays where it is, and the deletion does not wait for the folder. While a deletion waits for its files, a second call with keep ends the wait. After keep, a call with delete is refused. In the class file of the answer, emptied names the folder whose files are deleted, and folder names the folder whose files stay. kept is true once the account is erased and its folder still holds a file. A call for an erased account deletes nothing and returns the same answer. unconfirmed names each assistant that may still show stored data of the account that it had already received.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  cli: false,
  payload: AccountDeletionRequest,
  success: AccountDeletion,
  error: CatalogError,
});

export const captureDelete = action("capture delete", {
  description:
    "Deletes every recording of one account or of one site from this device, with the file and its key. It takes either account or site, where a site is the host that the recording was started for. Without both it changes nothing. A recording that runs for it ends. The deletion is erased, or held with its cause when a part cannot be deleted yet: ownmcp tries it again every 30 seconds and at its next start. When the browser and the messages of a disconnected account were deleted before, the account then leaves account list for good. Every answer returns the accounts and sites that have recordings, each with its bytes on the disk and whether ownmcp can open its file.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: CaptureDelete,
  success: CaptureDeletion,
  error: CatalogError,
  report: captureReport,
});

export const integrationList = action("integration list", {
  description:
    "Lists the sites of this version of ownmcp, sorted by name, each with its integration id, its name, its one-colour SVG logo and how a person signs in. With auth browserSession, account connect opens a window for the sign-in. With auth steps, the sign-in runs in steps, such as a code to scan. With auth anonymous, the site needs no sign-in, and account connect adds its account without a window. A site is in the list with and without an account. For the owner, newerVersion names a newer version of an integration that fits and waits, because updates is off in settings show or cannot be read. integration refresh installs it. A site whose recipe ownmcp refuses is left out, and a version without sites returns an empty list.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: Schema.Struct({}),
  success: IntegrationList,
  error: CatalogError,
  report: integrationReport,
});

export const integrationRefresh = action("integration refresh", {
  description:
    "Asks the OwnMCP registry at registry.ownmcp.dev for new versions of the integrations now, installs what fits this version of ownmcp, also while updates is off in settings show, and returns the version of each integration, the time of the last check that passed and why this check failed. needsNewerApp says that a newer version of an integration waits for an update of the app. The app also asks by itself, at each start and every 6 hours.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({}),
  success: RegistryShown,
  error: CatalogError,
});

export const integrationActions = action("integration actions", {
  description:
    "Returns the name and the one-colour SVG logo of one installed integration, and lists every action of it by name, each with its effect across all roles, its origins, its group and the entity kinds it touches, whatever a client's grant allows.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: IntegrationActionsRequest,
  success: IntegrationActions,
  error: CatalogError,
});

export const attemptShow = action("attempt show", {
  description: "Returns the state of an earlier write by its tool, account and intent id, or by its attempt id. An unclear write returns attemptId and until, before which no second copy goes out. The caller needs its current write grant for the tool and account of that write, and the read sends nothing to a platform. journalSince is the time when OwnMCP started a new journal, or the time of the last write on an account whose data was deleted. A write up to that time has the state absent here, but it may have reached the site. With journalSince, absent does not mean never sent, so ask the user before you send it again.",
  effect: "read",
  audience: "client",
  mcp: "client",
  payload: AttemptRequest,
  success: AttemptState,
  error: CatalogError,
});

export const attemptList = action("attempt list", {
  description:
    "Lists the caller's writes of one tool on one account, newest first, each with its attempt id and state, at most limit of them (20 when limit is absent). The caller needs its current write grant for the tool and account, and the read sends nothing to a platform. journalSince is the time when OwnMCP started a new journal. A write from before that time is missing from this list, but it may have reached the site, so ask the user before you send it again.",
  effect: "read",
  audience: "client",
  mcp: "client",
  payload: Schema.Struct({ tool: Schema.String, account: Schema.String, limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))) }),
  success: Schema.Struct({ attempts: Schema.Array(Schema.Struct({ attemptId: AttemptId, state: WriteState })), ...JournalStart.fields }),
  error: CatalogError,
});

export const attemptCheck = action("attempt check", {
  description:
    "Checks once whether an earlier write with the state maybe_committed reached the site, by its tool, account and intent id, or by its attempt id. It reads from the site and never sends the write again. If the site has the message, the state becomes committed, and value holds the id, the chat and the time of the message. If the site has none or does not answer the lookup, or the integration cannot look up a write, the state stays maybe_committed, which does not prove that the write was not sent. An error is about the check alone and says nothing about the write, so do not send the write again because of one. If the state is still maybe_committed after a second check, stop and ask the user to look on the site. A write with any other state is returned as it is, without a request to the site. The caller needs its current write grant for the tool and account of that write.",
  effect: "read",
  audience: "client",
  mcp: "client",
  payload: AttemptRequest,
  success: AttemptState,
  error: CatalogError,
});

const ToolResult = Schema.Struct({ result: Schema.Json, attemptId: Schema.optionalKey(AttemptId), observation: Schema.optionalKey(Observation) });

const ToolInput = Schema.Record(Schema.String, Schema.Json);

export const toolCall = action("tool call", {
  description:
    "Calls one tool of a connected site with its input, on the named account or on the one account that can run it. A write takes an intent id: a retry with the same id and input sends only if no earlier attempt since the start of the journal could have reached the site. After the user's yes to a second copy, repeatOf with the named attempt replaces the intent id and sends once. A first write returns its attempt id beside the result. A read returns its source, its read time and its author beside the result. fresh: true skips the stored answer and reads the site.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  envelope: true,
  payload: Schema.Struct({ tool: Schema.String, account: Schema.optionalKey(Schema.String), input: ToolInput, intentId: Schema.optionalKey(IntentId), repeatOf: Schema.optionalKey(Schema.String), fresh: Schema.optionalKey(Schema.Boolean) }),
  success: ToolResult,
  error: CatalogError,
});

export const catalogList = action("catalog list", {
  description: "Lists the tools that the grant of the desktop shows, each with its name, integration, description, effect class and input schema. A tool the grant hides is absent.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  cli: false,
  payload: Schema.Struct({}),
  success: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String, integration: Schema.String, description: Schema.String, effect: Schema.Literals(["read", "write"]), input: JsonSchemaDocument })) }),
  error: CatalogError,
});

export const catalogCall = action("catalog call", {
  description:
    "Calls one tool that catalog list shows, as the desktop, with its input on the named account. A write takes an intent id: a retry with the same id, account and input sends only if no earlier attempt since the start of the journal could have reached the site. After the user's yes to a second copy, repeatOf with the named attempt replaces the intent id and sends once. A first write returns its attempt id beside the result. A read returns its source, its read time and its author beside the result.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  cli: false,
  payload: Schema.Struct({ tool: Schema.String, account: Schema.String, input: ToolInput, intentId: Schema.optionalKey(IntentId), repeatOf: Schema.optionalKey(Schema.String) }),
  success: ToolResult,
  error: CatalogError,
});

export const scheduleShow = action("schedule show", {
  description:
    "Returns the active times of one account with their revisions and, per rule, its next opening and closing from the instant from (now when absent) in the rule's zone. With classes it also returns the joint openings of those classes from from until until (seven days later when absent, at most 366 days) and the admission decision at from.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: ScheduleShow,
  success: ScheduleShown,
  error: CatalogError,
});

export const scheduleSet = action("schedule set", {
  description:
    "Changes the active times of one account in one of three forms: one rule with its revision, the ordered list of rules with the aggregate revision, or a restore of a rule's earlier value by the id of the change that replaced it.",
  effect: "write",
  audience: "owner",
  mcp: "desktopControl",
  revisionRead: "schedule show",
  payload: ScheduleSet,
  success: ScheduleChange,
  error: CatalogError,
});

export const scheduleOff = action("schedule off", {
  description: "Turns the active times of one account off with the aggregate revision and keeps its rules and closed dates.",
  effect: "write",
  audience: "owner",
  mcp: "desktopControl",
  revisionRead: "schedule show",
  payload: ScheduleOff,
  success: ScheduleChange,
  error: CatalogError,
});

export const limitShow = action("limit show", {
  description:
    "Returns per action class, route and the day total of one account its label and window, the configured limit with its revision, the integration's maximum, the effective limit after any share, the spent and remaining count in the current window, its reset and the scope install. The spentReason deleted_account says that a new account counts what a deleted account of the same site has spent in this window, and journal_renewed says that OwnMCP started a new journal and counts this limit as used up until its reset.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: LimitShow,
  success: LimitShown,
  error: CatalogError,
});

export const limitSet = action("limit set", {
  description:
    "Sets the configured limit of an action class, a route or the day total of one account with its revision, up to the integration's maximum for that key, or restores an earlier value by the id of the change that replaced it.",
  effect: "write",
  audience: "owner",
  mcp: "desktopControl",
  revisionRead: "limit show",
  payload: LimitSet,
  success: LimitChange,
  error: CatalogError,
});

export const settingsExport = action("settings export", {
  description:
    "Returns the limits and active times that someone set on the connected accounts, as one JSON object for settings import. Each account has its selector, integration and label. The object holds no sign-in, grant, client, history or path. A limit or schedule that nobody changed is left out. An account whose integration is not loaded is listed without limits and schedule.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({}),
  success: SettingsExported,
  error: CatalogError,
});

export const settingsImport = action("settings import", {
  description:
    "Sets limits and active times from the JSON object that settings export returns, on the accounts with the same selectors. The answer says for each limit and schedule whether it was applied, unchanged, skipped or refused. An imported schedule replaces the current one without an undo. Run settings export first to keep the old state. An object with another format, a newer version, an unknown field or an account named twice changes nothing.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: Schema.Record(Schema.String, Schema.Json),
  success: SettingsImported,
  error: CatalogError,
});

export const activityList = action("activity list", {
  description:
    "Lists the committed changes of the limits and active times of one account, newest first, at most limit of them (20 when limit is absent), and the cursor of the next page, which is null on the last one. A change with retained history has its values before and after and says whether it is the current one of its setting. A limit set or schedule set takes its change id as reverses to restore the value before it. An assistant sees which changes the owner, itself or another assistant made, the last without a name.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: ActivityList,
  success: ActivityPage,
  error: CatalogError,
});

export const activityDevice = action("activity device", {
  description:
    "Lists the calls that change this device, newest first, for the owner: the newest 100 of the owner and of each assistant. They are settings set, client group, client grant, client remove, client connect, client undo, account pause, account resume, account disconnect, account label, account connect in its forms start and cancel, account delete-data, capture delete with an account or a site, storage reclaim, storage renew with a store, and tailscale route. first sign-in is no call: it says that an assistant on the private network signed in for the first time. registrations holds the name of every such assistant that this device still has, and is absent while OwnMCP has not been able to read them. For a site, capture delete has the target null. Each one has its time, its caller, its target and its outcome. An outcome of kind failed names the error that the call returned, and part of the change may have been made. The outcome is unknown when no answer arrived or none has arrived yet. The owner's calls name the interface or the command line as the caller reports it, or null. A newer version of OwnMCP can add calls to this list, so an entry with another action has only its id, its time, its caller and that action for sure.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({}),
  success: DeviceAttemptsShown,
  error: CatalogError,
});

export const activityWrites = action("activity writes", {
  description:
    "Lists the writes of the owner, of the desktop app and of every assistant to the connected sites, newest first, for the owner, at most limit of them (20 when limit is absent), and the cursor of the next page, which is null on the last one. With account it lists the writes on that account alone, also after its data was deleted. Each write has its attempt id, tool, account, integration, caller, time, end and state. The time is that of the send, or of the call while nothing was sent. The end is null while it runs. The tool is null for a write from before OwnMCP kept it, and the integration is null when this device no longer knows the account. The input and the result of a write are not in the list. A write that a restart held back can still go out later under the same attempt id, and it then has the state and the time of that send. A repeat of any other unsent write is a new entry. journalSince says that OwnMCP started a new journal at that time, and the writes from before it are unknown here. registrations holds the name of every assistant on the private network that this device still has, and is absent while OwnMCP has not been able to read them.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: WriteList,
  success: WritePage,
  error: CatalogError,
});

export const storageShow = action("storage show", {
  description: "Returns the bytes of local storage per destination and category, each temporary copy that storage reclaim can remove under an opaque selection id, the bytes of each account of account list without those copies, and the bytes of all other files.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: Schema.Struct({}),
  success: StorageShown,
  error: CatalogError,
});

export const storageCheck = action("storage check", {
  description:
    "Returns the state of the stores of this device: the journal, the settings, accounts, which is the register of sign-ins, account_list, and registrations, which holds the assistants on the private network and is listed once this device has made it. It opens a closed store when that is possible now, creates none, and answers within about 5 seconds also when the key service gives no answer. ready also stands for a store that does not exist because no account was ever added. locked ends when the user unlocks the keychain or keyring. missing, key_missing and unreadable stand for a store that is lost. key_malformed stands for a key in the key service that OwnMCP cannot use, so neither a new store nor a new installation works until that key is removed there. unknown is every other state, and the call that needs the store names the error. reason is storage_full when the disk of a store that OwnMCP cannot open has no space left, newer_version when a newer version of OwnMCP made its file, so an update of OwnMCP opens it again, and null for everything else. Neither means that data is lost. With restartFirst, OwnMCP can use the file only after OwnMCP is started again. canRenew tells whether storage renew can start a new store now. renewedAt is the time when it last did.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({}),
  success: StorageChecked,
  error: CatalogError,
});

export const storageReclaim = action("storage reclaim", {
  description: "Removes temporary copies that OwnMCP rebuilds or fetches again, by the selection ids of one destination that storage show returns.",
  effect: "write",
  audience: "owner",
  mcp: "desktopControl",
  payload: StorageReclaim,
  success: ReclaimReceipt,
  error: CatalogError,
});

export const storageRenew = action("storage renew", {
  description:
    "Starts a new journal, settings or registrations store after its file or its key went missing, or when the file is damaged. Without store it changes nothing and returns each lost store with what a new one loses. With store journal, settings or registrations it creates that file. A file that is still there moves beside the new one, with the time and .lost at the end of its name. OwnMCP keeps each such file until the data of every account on this device is deleted. It refuses a store that works, a store whose key cannot be looked up now, a file that went missing or turned out to be damaged while OwnMCP ran until OwnMCP is started again, and accounts and account_list, which this version cannot renew. A new journal knows no earlier message, so a message that was already sent can be sent a second time once the limits are free again. All day and class limits of every account then count as used up until they reset, at the earliest after one hour, and no stored answer is used again. After a new registrations store, each assistant on the private network has to sign in again and starts with new rights. The assistants on this device keep theirs.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: StorageRenew,
  success: StorageRenewal,
  error: CatalogError,
  report: renewalReport,
});

export const tailscaleShow = action("tailscale show", {
  description:
    "Returns whether the private network address over Tailscale is switched on, a warning while on, its state, the next step for the owner with the command it names, the address once it is ready, and the last observation of OwnMCP with its time. unmeasured stands for a system on which this version does not offer the address. withdrawal_unverified stands for a forward of Tailscale Serve that may still be there. captive is unchecked before the first observation, and unknown after it. The answer starts no program and opens no connection.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({}),
  success: RouteShown,
  error: CatalogError,
});

export const tailscaleRoute = action("tailscale route", {
  description:
    "Switches the private network address over Tailscale on or off and returns what tailscale show returns. While it is on, OwnMCP runs tailscale serve for port 443 of this device and lets nobody but the owner in Tailscale sign an assistant in. It leaves every other use of Tailscale Serve as it is. A switch-off that cannot be saved still closes the address and returns the state off_unsaved. While OwnMCP cannot confirm the withdrawal, it returns withdrawal_unverified instead. The answer comes once OwnMCP has read the state of Tailscale, and starting can still turn into ready or into an error state afterwards. The assistants stay registered while it is off.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: RouteChange,
  success: RouteShown,
  error: CatalogError,
});

export const eventRead = action("event read", {
  description:
    "Returns what changed in one account since a position, oldest first, and the position to read on from. Take the first position from feed snapshot. after is the position of the last result, or the position of one of its items. Each item is an event, or an entity whose stored content changed (updated). It has its kind, its id and its whole body, or removed is true. Apply an item only when its sequence is above the one you hold for the same kind and id, and leave the entity as it is when projection is kept. skipped says that a body is too large for a result, read it with a tool of the site. An empty list of items with the same position means that nothing changed. gap says that the site did not hand over everything there: read on from its resumeAfterGap, or take a new feed snapshot when it has none. notSearched names the kinds that the tools you may use here do not cover. The read sends nothing to the site and returns only what OwnMCP has stored. A position is refused once your rights, the integration or the stored data changed, and you then take a new feed snapshot.",
  effect: "read",
  audience: "client",
  mcp: "client",
  payload: Schema.Struct({ account: Schema.String, after: Position }),
  success: FeedRead,
  error: CatalogError,
});

export const feedSnapshot = action("feed snapshot", {
  description:
    "Returns what OwnMCP has stored of one account and a position from which event read tells what changes afterwards. Read every page first: pass the continuation of a page to get the next one, until it is null. Then read on with event read from the position, which is the same on every page, and the snapshot is complete once you have read to the end. Each entity has its kind, its id, its sequence and its whole body, or removed is true. skipped says that a body is too large for a result. notSearched names the kinds that the tools you may use here do not cover. The read sends nothing to the site, and what a tool only opened singly is missing here.",
  effect: "read",
  audience: "client",
  mcp: "client",
  payload: Schema.Struct({ account: Schema.String, continuation: Schema.optionalKey(Schema.String) }),
  success: FeedSnapshot,
  error: CatalogError,
});

export const actions = group(schema, statusShow, settingsShow, settingsSet, clientList, clientGroup, clientRecording, clientAccess, clientGrant, clientRemove, clientDetect, clientSetup, clientConnect, clientUndo, accountList, accountPause, accountResume, accountDisconnect, accountLabel, accountConnect, accountDeleteData, accountFiles, accountOpenFolder, accountDelete, captureDelete, integrationList, integrationRefresh, integrationActions, attemptShow, attemptList, attemptCheck, toolCall, catalogList, catalogCall, scheduleShow, scheduleSet, scheduleOff, limitShow, limitSet, settingsExport, settingsImport, activityList, activityDevice, activityWrites, storageShow, storageCheck, storageReclaim, storageRenew, tailscaleShow, tailscaleRoute, eventRead, feedSnapshot);

export type Actions = RpcGroup.Rpcs<typeof actions>;

export type ActionName = Actions["_tag"];

type NounOf<Name extends string> = Name extends `${infer Noun} ${string}` ? Noun : never;

export const nouns = {
  status: "Shows the version of OwnMCP and where its command is.",
  settings: "Shows and changes the settings of the app.",
  client: "Connects assistants and sets what each one can use.",
  account: "Lists the accounts on this device.",
  capture: "Lists and deletes recordings of sites.",
  integration: "Lists the sites of this version and what each one can do.",
  attempt: "Shows and checks what happened to an earlier write.",
  tool: "Runs a tool on one of the accounts.",
  catalog: "Lists and runs the tools the app can use.",
  schedule: "Shows and sets the active times of an account.",
  limit: "Shows and sets the limits of an account.",
  activity: "Lists what changed on this device.",
  storage: "Shows how much space OwnMCP uses and frees some of it.",
  tailscale: "Shows and switches the address for the private network over Tailscale.",
  event: "Reads what changed in an account.",
  feed: "Reads what OwnMCP has stored of an account.",
} as const satisfies { readonly [Noun in NounOf<ActionName>]: string };

export type ActionServices = Rpc.ToHandler<Actions>;

type Declaration<A extends ActionName> = Extract<Actions, { readonly _tag: A }>;

export type Input<A extends ActionName> = Rpc.Payload<Declaration<A>>;

export type Output<A extends ActionName> = Rpc.Success<Declaration<A>>;
