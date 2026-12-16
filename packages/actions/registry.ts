import { AttemptRequest, AttemptState } from "@ownmcp/contracts/attempt";
import { CatalogError, type SettingsRead } from "@ownmcp/contracts/errors";
import { Grant } from "@ownmcp/contracts/grant";
import { ProfileId } from "@ownmcp/contracts/profile";
import { LimitChange, LimitSet, ScheduleChange, ScheduleOff, ScheduleSet } from "@ownmcp/contracts/settings";
import { ReclaimReceipt, StorageReclaim, StorageShown } from "@ownmcp/contracts/storage";
import { Context, Effect, Layer, Schema, Stream, SubscriptionRef } from "effect";
import { OpenRpc, Rpc, RpcGroup } from "effect/rpc";

export type EffectClass = "read" | "write";

export type McpExposure = "desktopControl" | "client" | "none";

export type Declared = Rpc.AnyWithProps & {
  readonly payloadSchema: Schema.Codec<unknown, unknown>;
  readonly successSchema: Schema.Codec<unknown, unknown>;
  readonly errorSchema: Schema.Codec<CatalogError, unknown>;
};

export const ActionEffect = Context.Reference<EffectClass>("ownmcp/actions/ActionEffect", { defaultValue: () => "write" });

export const ActionJournaled = Context.Reference<boolean>("ownmcp/actions/ActionJournaled", { defaultValue: () => false });

export const ActionMcp = Context.Reference<McpExposure>("ownmcp/actions/ActionMcp", { defaultValue: () => "none" });

export const CommandPath = Context.Reference<readonly string[]>("ownmcp/actions/CommandPath", { defaultValue: () => [] });

export const RevisionRead = Context.Reference<SettingsRead | undefined>("ownmcp/actions/RevisionRead", { defaultValue: () => undefined });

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

export type ActionOptions<Payload extends Schema.Top, Success extends Schema.Top, Error extends Schema.Top> = {
  readonly description: string;
  readonly effect: EffectClass;
  readonly mcp: McpExposure;
  readonly payload: Payload;
  readonly success: Success;
  readonly error: Error;
  readonly journaled?: true;
  readonly revisionRead?: SettingsRead;
};

const strict = { onExcessProperty: "error" } as const;

export const action = <const Name extends string, Payload extends Schema.Top, Success extends Schema.Top, Error extends Schema.Top & { readonly Type: CatalogError }>(
  name: Name & ActionNameForm<Name>,
  { description, effect, mcp, payload, success, error, journaled, revisionRead }: ActionOptions<Payload, Success, Error>,
) =>
  Rpc.make(name, { payload, success, error })
    .annotate(OpenRpc.Description, description)
    .annotate(ActionEffect, effect)
    .annotate(ActionJournaled, effect === "write" && journaled === true)
    .annotate(ActionMcp, mcp)
    .annotate(CommandPath, name.split(" "))
    .annotate(RevisionRead, revisionRead)
    .annotate(Rpc.ParseOptions, strict);

export const revisionReadOf = (rpc: Rpc.Any) => Context.get(rpc.annotations, RevisionRead);

export const mcpNameOf = (rpc: Rpc.Any) => `ownmcp_${Context.get(rpc.annotations, CommandPath).join("_").replaceAll("-", "_")}`;

export const effectOf = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionEffect);

export const isJournaledAction = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionJournaled);

export const mcpOf = (rpc: Rpc.Any) => Context.get(rpc.annotations, ActionMcp);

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

export const admittedWrite = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const running = yield* RunningWrites;
    return yield* Effect.uninterruptible(Effect.ensuring(Effect.andThen(SubscriptionRef.update(running, (count) => count + 1), request), SubscriptionRef.update(running, (count) => count - 1)));
  });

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

const Settings = Schema.Struct({ autostart: Schema.Boolean });

export const schema = action("schema", {
  description: "Lists the names of the actions, or describes one action with its effect class and its input and output schemas.",
  effect: "read",
  mcp: "desktopControl",
  payload: Schema.Struct({ action: Schema.optionalKey(Schema.String) }),
  success: Schema.Union([
    Schema.Struct({ names: Schema.Array(Schema.String) }),
    Schema.Struct({ name: Schema.String, effect: Schema.Literals(["read", "write"]), input: JsonSchemaDocument, output: JsonSchemaDocument }),
  ]),
  error: CatalogError,
});

export const statusShow = action("status show", {
  description: "Returns the version of the engine and, in an installed copy, the absolute path of its ownmcp command.",
  effect: "read",
  mcp: "desktopControl",
  payload: Schema.Struct({}),
  success: Schema.Struct({ version: Schema.String, command: Schema.optionalKey(Schema.String) }),
  error: CatalogError,
});

const EffectiveFor = Schema.Union([Schema.Struct({ _tag: Schema.Literal("group"), profile: Schema.optionalKey(ProfileId) })]);

const Effective = Schema.Union([Schema.Struct({ state: Schema.Literal("available") }), Schema.Struct({ state: Schema.Literal("blocked"), source: Schema.Literal("group_off") })]);

export const settingsShow = action("settings show", {
  description: "Returns the settings of the desktop app. With effectiveFor it also says whether a client's desktop-control group is available or blocked, and why.",
  effect: "read",
  mcp: "desktopControl",
  payload: Schema.Struct({ effectiveFor: Schema.optionalKey(EffectiveFor) }),
  success: Schema.Struct({ autostart: Schema.Boolean, effective: Schema.optionalKey(Effective) }),
  error: CatalogError,
});

export const settingsSet = action("settings set", { description: "Replaces the settings of the desktop app and returns them.", effect: "write", mcp: "desktopControl", payload: Settings, success: Settings, error: CatalogError });

export const ClientProfile = Schema.Struct({ id: ProfileId, label: Schema.optionalKey(Schema.String), usedAt: Schema.optionalKey(Schema.DateTimeUtcFromString), desktopControl: Schema.Boolean });

export type ClientProfile = typeof ClientProfile.Type;

export const clientList = action("client list", {
  description: "Lists the client profiles of this device, each with its label, its last use and its desktop-control switch.",
  effect: "read",
  mcp: "desktopControl",
  payload: Schema.Struct({}),
  success: Schema.Struct({ profiles: Schema.Array(ClientProfile) }),
  error: CatalogError,
});

export const clientGroup = action("client group", {
  description: "Turns the desktop-control tools on or off for one client profile and returns the profile.",
  effect: "write",
  mcp: "none",
  payload: Schema.Struct({ id: ProfileId, desktopControl: Schema.Boolean }),
  success: ClientProfile,
  error: CatalogError,
});

export const clientGrant = action("client grant", {
  description: "Replaces the grant of one client profile or of the desktop, which says which accounts, connections and tools that principal may read or write, and returns it.",
  effect: "write",
  mcp: "none",
  payload: Grant,
  success: Grant,
  error: CatalogError,
});

export const attemptShow = action("attempt show", {
  description: "Returns the state of an earlier write by its tool, account and intent id, or by its attempt id. The caller needs its current write grant for the tool and account of that write, and the read sends nothing to a platform.",
  effect: "read",
  mcp: "client",
  payload: AttemptRequest,
  success: AttemptState,
  error: CatalogError,
});

export const scheduleSet = action("schedule set", {
  description:
    "Changes the working times of one account in one of three forms: one rule with its revision, the ordered list of rules with the aggregate revision, or a restore of a rule's earlier value by the id of the change that replaced it.",
  effect: "write",
  mcp: "desktopControl",
  revisionRead: "schedule show",
  payload: ScheduleSet,
  success: ScheduleChange,
  error: CatalogError,
});

export const scheduleOff = action("schedule off", {
  description: "Turns the working times of one account off with the aggregate revision and keeps its rules and closed dates.",
  effect: "write",
  mcp: "desktopControl",
  revisionRead: "schedule show",
  payload: ScheduleOff,
  success: ScheduleChange,
  error: CatalogError,
});

export const limitSet = action("limit set", {
  description:
    "Sets the configured limit of an action class, a route or the day total of one account with its revision, up to the integration's maximum for that key, or restores an earlier value by the id of the change that replaced it.",
  effect: "write",
  mcp: "desktopControl",
  revisionRead: "limit show",
  payload: LimitSet,
  success: LimitChange,
  error: CatalogError,
});

export const storageShow = action("storage show", {
  description: "Returns the bytes of local storage per destination and category, and each temporary copy that storage reclaim can remove under an opaque selection id.",
  effect: "read",
  mcp: "desktopControl",
  payload: Schema.Struct({}),
  success: StorageShown,
  error: CatalogError,
});

export const storageReclaim = action("storage reclaim", {
  description: "Removes temporary copies that OwnMCP rebuilds or fetches again, by the selection ids of one destination that storage show returns.",
  effect: "write",
  mcp: "desktopControl",
  payload: StorageReclaim,
  success: ReclaimReceipt,
  error: CatalogError,
});

export const actions = group(schema, statusShow, settingsShow, settingsSet, clientList, clientGroup, clientGrant, attemptShow, scheduleSet, scheduleOff, limitSet, storageShow, storageReclaim);

export type Actions = RpcGroup.Rpcs<typeof actions>;

export type ActionName = Actions["_tag"];

export type ActionServices = Rpc.ToHandler<Actions>;

type Declaration<A extends ActionName> = Extract<Actions, { readonly _tag: A }>;

export type Input<A extends ActionName> = Rpc.Payload<Declaration<A>>;

export type Output<A extends ActionName> = Rpc.Success<Declaration<A>>;
