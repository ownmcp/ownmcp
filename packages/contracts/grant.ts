import { Schema } from "effect";
import { ProfileId } from "./profile.ts";

export const Level = Schema.Literals(["none", "read", "readWrite"]);

export type Level = typeof Level.Type;

export const Principal = Schema.Struct({ entry: Schema.Literal("stdio"), profile: ProfileId });

export type Principal = typeof Principal.Type;

const Names = Schema.Array(Schema.String);

export const Grant = Schema.Struct({
  principal: Principal,
  selection: Schema.Union([Schema.Struct({ kind: Schema.Literal("allAccounts"), defaultLevel: Level }), Schema.Struct({ kind: Schema.Literal("namedAccounts") })]),
  tools: Schema.Union([Schema.Struct({ kind: Schema.Literal("all") }), Schema.Struct({ kind: Schema.Literals(["allExcept", "named"]), names: Names })]),
  entries: Schema.Array(Schema.Struct({ account: Schema.String, integration: Schema.String, level: Level, exceptions: Names })),
});

export type Grant = typeof Grant.Type;
