import { Schema } from "effect";

export const faceHeader = "ownmcp-face";

export const Face = Schema.Literals(["interface", "command"]);

export type Face = typeof Face.Type;

export const AttemptedBy = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("owner"), face: Schema.NullOr(Face) }),
  Schema.Struct({ kind: Schema.Literal("assistant"), profile: Schema.String }),
]);

export type AttemptedBy = typeof AttemptedBy.Type;

const attemptFields = { id: Schema.String, at: Schema.DateTimeUtcFromString, by: AttemptedBy };

export const AutostartOutcome = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("observed"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("refused") }),
  Schema.Struct({ kind: Schema.Literal("unknown") }),
]);

export type AutostartOutcome = typeof AutostartOutcome.Type;

export const AutostartAttempt = Schema.Struct({
  ...attemptFields,
  action: Schema.Literal("settings set"),
  target: Schema.Literal("autostart"),
  wanted: Schema.Boolean,
  outcome: AutostartOutcome,
});

export const DeviceAttempt = Schema.Union([AutostartAttempt]);

export type DeviceAttempt = typeof DeviceAttempt.Type;

export const DeviceAttempts = Schema.Struct({ attempts: Schema.Array(DeviceAttempt) });

export type DeviceAttempts = typeof DeviceAttempts.Type;
