import { Schema } from "effect";
import { OpenRpc, Rpc, RpcGroup } from "effect/rpc";

export const SettingRefused = Schema.TaggedStruct("SettingRefused", { reason: Schema.String });

const Autostart = Schema.Struct({ enabled: Schema.Boolean });

export const control = RpcGroup.make(
  Rpc.make("autostart.show", { payload: Schema.Record(Schema.String, Schema.Never), success: Autostart, error: SettingRefused }).annotate(OpenRpc.Description, "Returns whether the desktop app starts at login."),
  Rpc.make("autostart.set", { payload: Autostart, success: Autostart, error: SettingRefused }).annotate(
    OpenRpc.Description,
    "Makes the desktop app start at login or not, and returns the setting that holds afterwards. A refusal leaves the setting unchanged.",
  ),
).annotateRpcs(Rpc.ParseOptions, { onExcessProperty: "error" });
