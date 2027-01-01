import { Schema } from "effect";
import { OpenRpc, Rpc, RpcGroup } from "effect/rpc";

export const SettingRefused = Schema.TaggedStruct("SettingRefused", { reason: Schema.String });

const Switch = Schema.Struct({ enabled: Schema.Boolean });

const NoParameters = Schema.Record(Schema.String, Schema.Never);

export const RegistryState = Schema.Struct({
  line: Schema.Int,
  running: Schema.Boolean,
  checkedAt: Schema.optionalKey(Schema.Int),
  failure: Schema.optionalKey(Schema.Literals(["offline", "gone", "expired", "refused", "clock", "storage"])),
  file: Schema.optionalKey(Schema.Struct({ path: Schema.String, sha256: Schema.String, length: Schema.Int })),
}).annotate({ identifier: "RegistryState" });

export type RegistryState = typeof RegistryState.Type;

export const AccountInNeed = Schema.Struct({
  account: Schema.String,
  link: Schema.String,
  name: Schema.String,
  title: Schema.String,
  text: Schema.String,
}).annotate({ identifier: "AccountInNeed" });

export type AccountInNeed = typeof AccountInNeed.Type;

const AccountNeeds = Schema.Struct({ accounts: Schema.Array(AccountInNeed), connected: Schema.Boolean });

export type AccountNeeds = typeof AccountNeeds.Type;

const AssistantArrival = Schema.Struct({ assistant: Schema.String, link: Schema.String, title: Schema.String, text: Schema.String });

export type AssistantArrival = typeof AssistantArrival.Type;

const FolderOpened = Schema.Struct({ result: Schema.Literals(["opened", "unreachable", "failed"]) });

export type FolderOpened = typeof FolderOpened.Type;

export const control = RpcGroup.make(
  Rpc.make("autostart.show", { payload: NoParameters, success: Switch, error: SettingRefused }).annotate(OpenRpc.Description, "Returns whether the desktop app starts at login."),
  Rpc.make("autostart.set", { payload: Switch, success: Switch, error: SettingRefused }).annotate(
    OpenRpc.Description,
    "Makes the desktop app start at login or not, and returns the setting that holds afterwards. A refusal leaves the setting unchanged.",
  ),
  Rpc.make("updates.show", { payload: NoParameters, success: Switch }).annotate(OpenRpc.Description, "Returns whether the desktop app installs a new version by itself, while it is idle or at its start, and whether the engine replaces an integration that works by a newer version by itself."),
  Rpc.make("updates.set", { payload: Switch, success: Switch, error: SettingRefused }).annotate(
    OpenRpc.Description,
    "Lets the desktop app install a new version by itself, while it is idle or at its start, and the engine replace an integration that works by a newer version, or stops both, and returns the setting that holds afterwards. A refusal leaves the setting unchanged.",
  ),
  Rpc.make("registry.show", { payload: NoParameters, success: RegistryState }).annotate(
    OpenRpc.Description,
    "Returns the last verified file of the registry, the time of the last check that passed in milliseconds since 1970, and why the last run failed.",
  ),
  Rpc.make("registry.refresh", { payload: NoParameters, success: RegistryState }).annotate(OpenRpc.Description, "Starts a run when none is running, and returns the same answer as registry.show at once."),
  Rpc.make("accounts.need", { payload: AccountNeeds, success: Schema.Struct({ held: Schema.Int }) }).annotate(
    OpenRpc.Description,
    "Replaces the list of accounts that need the person, each with its selector, the link to its page, its name on one line and the words to show, says whether any account is connected, and returns how many the shell holds.",
  ),
  Rpc.make("engine.busy", { payload: Schema.Struct({ busy: Schema.Boolean }), success: Schema.Struct({ held: Schema.Boolean }) }).annotate(
    OpenRpc.Description,
    "Says whether a call, a sign-in or a deletion runs or an assistant on this device is connected, once after the start of the engine and at each change, and returns the value that the shell holds.",
  ),
  Rpc.make("assistant.arrived", { payload: AssistantArrival, success: Schema.Struct({ taken: Schema.Boolean }) }).annotate(
    OpenRpc.Description,
    "Reports the first sign-in of an assistant once, with its identifier, the link to its page and the words to show, and returns whether the shell passed the words on to the notifications of the system.",
  ),
  Rpc.make("folder.open", { payload: Schema.Struct({ folder: Schema.String }), success: FolderOpened }).annotate(
    OpenRpc.Description,
    "Shows the folder at an absolute path in the file manager of the system, and returns opened, unreachable when no folder is at the path or it cannot be read, or failed when the path is a file, the system treats the folder as a program or a package, or the system did not open it in time.",
  ),
).annotateRpcs(Rpc.ParseOptions, { onExcessProperty: "error" });
