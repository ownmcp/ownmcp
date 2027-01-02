import { AccountConnectState, ConnectAttemptId, StepId } from "@ownmcp.dev/contracts/connect";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Schema } from "effect";
import type { Rpc, RpcGroup } from "effect/rpc";
import { action, group } from "./registry.ts";

const named = { attempt: ConnectAttemptId, step: StepId };

const absent = Schema.optionalKey(Schema.Never);

const Code = Schema.Union([Schema.Struct({ qr: Schema.NonEmptyString, text: Schema.optionalKey(Schema.NonEmptyString) }), Schema.Struct({ text: Schema.NonEmptyString })]);

export const stepValue = action("step value", {
  description: "Hands the values that the person typed to the step of a running sign-in, one for each field of the step, or way, the id of another way to sign in that the person picked. It returns the next state of the sign-in: the next step, the same fields with refused, or the end. After 25 seconds without one it returns checking. A sign-in that has ended takes no values and returns its end.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  cli: false,
  payload: Schema.Union([
    Schema.Struct({ ...named, values: Schema.Record(Schema.String, Schema.RedactedFromValue(Schema.String)), way: absent }),
    Schema.Struct({ ...named, way: StepId, values: absent }),
  ]),
  success: AccountConnectState,
  error: CatalogError,
});

export const stepShow = action("step show", {
  description: "Returns the code of the step of a running sign-in, to draw or to read, and the link that opens the app of the site with it. Only the connection of the OwnMCP app gets it.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  cli: false,
  payload: Schema.Struct(named),
  success: Schema.RedactedFromValue(Schema.Struct({ code: Code, open: Schema.optionalKey(Schema.String) })),
  error: CatalogError,
});

export const steps = group(stepValue, stepShow);

export type StepServices = Rpc.ToHandler<RpcGroup.Rpcs<typeof steps>>;
